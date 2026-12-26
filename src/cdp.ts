// Finds Orca's DevTools port and talks to its pages. No dependencies: Node's own fetch and WebSocket.
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export interface Target {
  id: string
  type: string
  title: string
  url: string
  webSocketDebuggerUrl?: string
}

export interface CdpClient {
  send<T = any>(method: string, params?: object, timeoutMs?: number): Promise<T>
  on(event: string, handler: (params: any) => void): void
  onClose(handler: () => void): void
  close(): void
}

async function alive(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) })
    return response.ok && 'webSocketDebuggerUrl' in ((await response.json()) as object)
  } catch {
    return false
  }
}

async function listeningPorts(pid: number): Promise<number[]> {
  if (process.platform === 'win32') {
    const { stdout } = await run('netstat', ['-ano', '-p', 'TCP'], { windowsHide: true, maxBuffer: 8 << 20 })
    return stdout
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter((f) => f[1]?.startsWith('127.0.0.1:') && f[2]?.endsWith(':0') && f.at(-1) === String(pid))
      .map((f) => Number(f[1].slice('127.0.0.1:'.length)))
      .filter((port) => Number.isInteger(port) && port > 0 && port <= 65535)
  }
  const { stdout } = await run('lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN'], {
    timeout: 3000,
    maxBuffer: 2 << 20
  })
  const ports = new Set<number>()
  for (const line of stdout.split(/\r?\n/)) {
    const match = /(?:127\.0\.0\.1|\[::1\]|localhost):(\d+)\s+\(LISTEN\)/i.exec(line)
    if (!match) continue
    const port = Number(match[1])
    if (Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port)
  }
  return [...ports]
}

export async function findOrcaPids(): Promise<number[]> {
  if (process.platform === 'win32') {
    try {
      const { stdout } = await run('tasklist', ['/FI', 'IMAGENAME eq Orca.exe', '/FO', 'CSV', '/NH'], {
        windowsHide: true,
        timeout: 3000
      })
      const pids: number[] = []
      for (const line of stdout.split(/\r?\n/)) {
        const match = /^"[^"]+","(\d+)"/.exec(line.trim())
        if (match) {
          const pid = Number(match[1])
          if (Number.isInteger(pid) && pid > 0) pids.push(pid)
        }
      }
      return pids
    } catch {
      return []
    }
  }
  try {
    const { stdout } = await run('pgrep', ['-i', 'orca'], { timeout: 3000 })
    const pids: number[] = []
    for (const line of stdout.split(/\r?\n/)) {
      const pid = Number(line.trim())
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) pids.push(pid)
    }
    return pids
  } catch {
    return []
  }
}

/**
 * The live DevTools port, or null when Orca was started without one. Starting Orca a second time can
 * leave a dead port in the file, so fall back to the ports process `pid` (or discovered Orca PIDs) listens on.
 */
export async function findPort(userDataDir: string, pid?: number): Promise<number | null> {
  const recorded = await readFile(join(userDataDir, 'DevToolsActivePort'), 'utf8').catch(() => '')
  const port = Number(recorded.split('\n')[0]?.trim())
  if (Number.isInteger(port) && port > 0 && port <= 65535 && (await alive(port))) return port
  const candidatePids = pid ? [pid] : await findOrcaPids()
  const triedPorts = new Set<number>()
  for (const targetPid of candidatePids) {
    for (const candidate of await listeningPorts(targetPid).catch(() => [])) {
      if (triedPorts.has(candidate)) continue
      triedPorts.add(candidate)
      if (await alive(candidate)) return candidate
    }
  }
  return null
}

export async function listTargets(port: number): Promise<Target[]> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return (await response.json()) as Target[]
}

export function connect(url: string): Promise<CdpClient> {
  const socket = new WebSocket(url)
  const waiting = new Map<number, { resolve(value: any): void; reject(error: Error): void }>()
  const handlers = new Map<string, Array<(params: any) => void>>()
  const closers: Array<() => void> = []
  let nextId = 0
  let closed = false

  socket.onmessage = (event) => {
    let message: any
    try {
      message = JSON.parse(String(event.data))
    } catch {
      return
    }
    if (message.id === undefined) {
      for (const handler of handlers.get(message.method) ?? []) {
        try {
          handler(message.params)
        } catch {
          // Listener errors must not break the CDP loop.
        }
      }
      return
    }
    const entry = waiting.get(message.id)
    waiting.delete(message.id)
    if (message.error) entry?.reject(new Error(message.error.message))
    else entry?.resolve(message.result)
  }

  socket.onclose = () => {
    if (closed) return
    closed = true
    for (const entry of waiting.values()) entry.reject(new Error('DevTools connection closed'))
    waiting.clear()
    for (const handler of closers) {
      try {
        handler()
      } catch {
        // Ignore close listener errors.
      }
    }
  }

  const client: CdpClient = {
    send(method, params = {}, timeoutMs = 10_000) {
      if (closed || socket.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error('DevTools connection is not open'))
      }
      return new Promise((resolve, reject) => {
        const id = ++nextId
        const timer = setTimeout(() => {
          waiting.delete(id)
          reject(new Error(`${method} timed out`))
        }, timeoutMs)
        const settle = (done: (value: any) => void) => (value: any) => {
          clearTimeout(timer)
          done(value)
        }
        waiting.set(id, { resolve: settle(resolve), reject: settle(reject) })
        try {
          socket.send(JSON.stringify({ id, method, params }))
        } catch (err) {
          clearTimeout(timer)
          waiting.delete(id)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    },
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
    },
    onClose(handler) {
      closers.push(handler)
    },
    close() {
      if (!closed) socket.close()
    }
  }

  return new Promise((resolve, reject) => {
    socket.onopen = () => resolve(client)
    socket.onerror = () => reject(new Error('Cannot open the DevTools connection'))
  })
}
