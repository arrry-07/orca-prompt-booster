// Manages Orca DevTools connections, page script injection, refresh/new-window re-injection, and backoff reconnect.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { connect, findPort, listTargets, type CdpClient, type Target } from './cdp.ts'
import { BINDING, CSS_GLOBAL, PAGE_GLOBAL, type PageMessage, type WorkerMessage } from './protocol.ts'
import { parsePageMessage } from './settings.ts'

export type ConnectionState = 'connected' | 'connecting' | 'no-port'

export interface BridgeAssets {
  css: string
  js: string
}

export interface BridgeOptions {
  userDataDir: string
  pageDir: string
  onMessage(targetId: string, message: PageMessage): void
  onStatus(state: ConnectionState): void
  log(message: string): void
  findPortFn?: (userDataDir: string) => Promise<number | null>
  listTargetsFn?: (port: number) => Promise<Target[]>
  connectFn?: (url: string) => Promise<CdpClient>
  readAssetsFn?: () => Promise<BridgeAssets>
  backoffBaseMs?: number
  backoffMaxMs?: number
  scanIntervalMs?: number
}

export interface BridgeHandle {
  start(): void
  stop(): Promise<void>
  broadcast(message: WorkerMessage): void
  sendTo(targetId: string, message: WorkerMessage): void
}

interface AttachedPage {
  id: string
  client: CdpClient
  scriptIdentifier?: string
}

const RENDERER_URL_RE = /^file:\/\/\/.*\/renderer\/index\.html(?:[?#]|$)/i
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

export function isValidDebuggerUrl(rawUrl: string | undefined, expectedPort: number): boolean {
  if (!rawUrl || !Number.isInteger(expectedPort) || expectedPort <= 0) return false
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'ws:') return false
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false
    const urlPort = parsed.port ? Number(parsed.port) : 80
    return urlPort === expectedPort
  } catch {
    return false
  }
}

export function isRendererTarget(target: Target): boolean {
  return target.type === 'page' && Boolean(target.webSocketDebuggerUrl) && RENDERER_URL_RE.test(target.url)
}

export function buildInjectScript(assets: BridgeAssets): string {
  const cssLiteral = JSON.stringify(assets.css)
  const cssKey = JSON.stringify(CSS_GLOBAL)
  const pageKey = JSON.stringify(PAGE_GLOBAL)
  return `(function(){
  var __pbRun = function(){
    globalThis[${cssKey}] = ${cssLiteral};
    try { globalThis[${pageKey}] && typeof globalThis[${pageKey}].dispose === 'function' && globalThis[${pageKey}].dispose(); } catch (_) {}
    ${assets.js}
  };
  if (typeof document !== 'undefined' && document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', __pbRun, { once: true });
  } else {
    __pbRun();
  }
})();`
}

async function defaultReadAssets(pageDir: string): Promise<BridgeAssets> {
  const [css, js] = await Promise.all([
    readFile(join(pageDir, 'booster.css'), 'utf8').catch(() => ''),
    readFile(join(pageDir, 'booster.js'), 'utf8').catch(() => '')
  ])
  return { css, js }
}

export function createBridge(options: BridgeOptions): BridgeHandle {
  const findPortFn = options.findPortFn ?? ((dir) => findPort(dir))
  const listTargetsFn = options.listTargetsFn ?? listTargets
  const connectFn = options.connectFn ?? connect
  const readAssetsFn = options.readAssetsFn ?? (() => defaultReadAssets(options.pageDir))
  const backoffBaseMs = options.backoffBaseMs ?? 1000
  const backoffMaxMs = options.backoffMaxMs ?? 30_000
  const scanIntervalMs = options.scanIntervalMs ?? 4000

  const pages = new Map<string, AttachedPage>()
  let stopped = false
  let port: number | null = null
  let status: ConnectionState = 'connecting'
  let failures = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let scanning = false

  function setStatus(next: ConnectionState) {
    if (status === next) return
    status = next
    options.onStatus(next)
  }

  function schedule(delayMs: number) {
    if (stopped) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void tick()
    }, delayMs)
  }

  function nextBackoffDelay(): number {
    const exp = Math.min(backoffMaxMs, backoffBaseMs * (2 ** Math.min(failures, 6)))
    failures += 1
    return exp
  }

  async function evaluateMessage(page: AttachedPage, message: WorkerMessage): Promise<void> {
    const payload = JSON.stringify(message)
    const pageKey = JSON.stringify(PAGE_GLOBAL)
    await page.client.send('Runtime.evaluate', {
      expression: `globalThis[${pageKey}]?.receive?.(${payload})`,
      returnByValue: false
    }, 5000).catch(() => {})
  }

  async function attachTarget(target: Target, assets: BridgeAssets, expectedPort: number): Promise<boolean> {
    if (stopped || !isValidDebuggerUrl(target.webSocketDebuggerUrl, expectedPort) || pages.has(target.id)) return false
    let client: CdpClient
    try {
      client = await connectFn(target.webSocketDebuggerUrl!)
    } catch {
      return false
    }
    if (stopped) {
      client.close()
      return false
    }
    const page: AttachedPage = { id: target.id, client }
    pages.set(target.id, page)

    client.on('Runtime.bindingCalled', (event: { name?: string; payload?: unknown }) => {
      if (stopped || event?.name !== BINDING) return
      const msg = parsePageMessage(event.payload)
      if (!msg) {
        options.log('Ignored invalid page message')
        return
      }
      options.onMessage(target.id, msg)
    })

    client.onClose(() => {
      const removed = pages.get(target.id) === page
      if (removed) pages.delete(target.id)
      if (!stopped && removed && pages.size === 0) {
        setStatus('connecting')
        schedule(nextBackoffDelay())
      }
    })

    try {
      await client.send('Runtime.enable')
      await client.send('Page.enable').catch(() => {})
      await client.send('Runtime.addBinding', { name: BINDING })
      const script = buildInjectScript(assets)
      const added = await client.send<{ identifier?: string }>('Page.addScriptToEvaluateOnNewDocument', {
        source: script
      }).catch(() => null)
      if (added?.identifier) page.scriptIdentifier = added.identifier
      if (assets.js.trim()) {
        await client.send('Runtime.evaluate', { expression: script, returnByValue: false }, 10_000)
      }
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      options.log(`Failed to inject target ${target.id}: ${msg.slice(0, 120)}`)
      pages.delete(target.id)
      client.close()
      return false
    }
  }

  async function detachPage(page: AttachedPage): Promise<void> {
    pages.delete(page.id)
    const pageKey = JSON.stringify(PAGE_GLOBAL)
    try {
      await page.client.send('Runtime.evaluate', {
        expression: `try { globalThis[${pageKey}]?.dispose?.(); } catch (_) {}`,
        returnByValue: false
      }, 1500)
    } catch {
      // Page may already be closing
    }
    if (page.scriptIdentifier) {
      await page.client.send('Page.removeScriptToEvaluateOnNewDocument', {
        identifier: page.scriptIdentifier
      }, 1500).catch(() => {})
    }
    page.client.close()
  }

  async function tick(): Promise<void> {
    if (stopped || scanning) return
    scanning = true
    try {
      if (!port) {
        setStatus('connecting')
        const found = await findPortFn(options.userDataDir)
        if (stopped) return
        if (!found) {
          setStatus('no-port')
          schedule(nextBackoffDelay())
          return
        }
        port = found
        options.log(`Connected to DevTools port ${port}`)
      }

      let targets: Target[]
      try {
        targets = await listTargetsFn(port)
      } catch {
        port = null
        for (const page of [...pages.values()]) {
          pages.delete(page.id)
          page.client.close()
        }
        setStatus('connecting')
        schedule(nextBackoffDelay())
        return
      }
      if (stopped) return

      const rendererTargets = targets.filter(isRendererTarget)
      const liveIds = new Set(rendererTargets.map((t) => t.id))

      for (const [id, page] of [...pages.entries()]) {
        if (!liveIds.has(id)) {
          pages.delete(id)
          page.client.close()
        }
      }

      const missing = rendererTargets.filter((t) => !pages.has(t.id))
      if (missing.length > 0) {
        const assets = await readAssetsFn()
        if (!assets.js.trim()) {
          options.log('page/booster.js is missing or empty; skipping injection')
        }
        for (const target of missing) {
          await attachTarget(target, assets, port)
        }
      }

      if (pages.size > 0) {
        failures = 0
        setStatus('connected')
        schedule(scanIntervalMs)
      } else {
        setStatus('connecting')
        schedule(nextBackoffDelay())
      }
    } finally {
      scanning = false
    }
  }

  return {
    start() {
      stopped = false
      failures = 0
      options.onStatus('connecting')
      void tick()
    },
    async stop() {
      stopped = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      const active = [...pages.values()]
      await Promise.all(active.map((page) => detachPage(page)))
      port = null
    },
    broadcast(message) {
      for (const page of pages.values()) {
        void evaluateMessage(page, message)
      }
    },
    sendTo(targetId, message) {
      const page = pages.get(targetId)
      if (page) void evaluateMessage(page, message)
    }
  }
}
