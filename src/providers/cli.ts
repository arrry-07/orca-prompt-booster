// Local agent CLI providers: claude, codex, agy.
// Drafts are always sent via stdin; commands run in an empty temp dir with read-only flags.
import { execFile, spawn } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { t } from '../i18n.ts'
import {
  CLI_TIMEOUT_MS,
  LIST_MODELS_TIMEOUT_MS,
  modelUnavailable,
  modelUnavailableMessage,
  ProviderError,
  sanitizeProviderText,
  type CompletionInput,
  type CompletionOutput,
  type ListModelsOutput
} from './types.ts'

const execFileAsync = promisify(execFile)

export type CliKind = 'cli-claude' | 'cli-codex' | 'cli-agy'

const CLAUDE_MODELS = ['haiku', 'sonnet', 'opus']

function binaryName(kind: CliKind): string {
  if (kind === 'cli-claude') return 'claude'
  if (kind === 'cli-codex') return 'codex'
  return 'agy'
}

function resolveWindowsCmdWrapper(cmdPath: string): { command: string; prefixArgs: string[] } | null {
  try {
    const content = readFileSync(cmdPath, 'utf8')
    const exeMatch = /"%(?:~)?dp0%\\([^"]+\.exe)"/i.exec(content)
    if (exeMatch) {
      const candidate = resolve(dirname(cmdPath), exeMatch[1])
      if (existsSync(candidate)) return { command: candidate, prefixArgs: [] }
    }
    const jsMatch = /"%(?:~)?dp0%\\([^"]+\.(?:cjs|mjs|js))"/i.exec(content)
    if (jsMatch) {
      const candidate = resolve(dirname(cmdPath), jsMatch[1])
      if (existsSync(candidate)) return { command: process.execPath, prefixArgs: [candidate] }
    }
    return null
  } catch {
    return null
  }
}

function prepareSpawn(binary: string, args: string[]): { command: string; args: string[]; shell: boolean } {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(binary)) {
    const resolved = resolveWindowsCmdWrapper(binary)
    if (resolved) {
      return { command: resolved.command, args: [...resolved.prefixArgs, ...args], shell: false }
    }
    return { command: binary, args, shell: true }
  }
  return { command: binary, args, shell: false }
}

const POSIX_COMMON_BIN_DIRS = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  join(homedir(), '.local', 'bin'),
  join(homedir(), '.npm-global', 'bin')
]

export async function findCliBinary(kind: CliKind): Promise<string | null> {
  const name = binaryName(kind)
  if (process.platform === 'win32') {
    const lookup = await execFileAsync('where.exe', [name], { windowsHide: true, timeout: 4000 }).catch(() => null)
    if (!lookup?.stdout) return null
    const lines = lookup.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    const exe = lines.find((l) => l.toLowerCase().endsWith('.exe'))
    if (exe) return exe
    const cmd = lines.find((l) => l.toLowerCase().endsWith('.cmd'))
    if (cmd) {
      const resolved = resolveWindowsCmdWrapper(cmd)
      if (resolved && resolved.prefixArgs.length === 0) return resolved.command
      return cmd
    }
    return lines[0] ?? null
  }
  const lookup = await execFileAsync('which', [name], { timeout: 4000 }).catch(() => null)
  const found = lookup?.stdout.trim().split('\n')[0]?.trim()
  if (found) return found
  for (const dir of POSIX_COMMON_BIN_DIRS) {
    const candidate = join(dir, name)
    try {
      accessSync(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      // Continue searching common bin directories
    }
  }
  return null
}

function runProcess(options: {
  binary: string
  args: string[]
  cwd: string
  stdinText: string
  timeoutMs: number
  signal?: AbortSignal
}): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolvePromise, reject) => {
    if (options.signal?.aborted) {
      reject(new ProviderError('cancelled', t('已取消增强。', 'Cancelled.')))
      return
    }
    let settled = false
    let timedOut = false
    let stdout = ''
    let stderr = ''
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      fn()
    }

    const prepared = prepareSpawn(options.binary, options.args)
    const child = spawn(prepared.command, prepared.args, {
      cwd: options.cwd,
      windowsHide: true,
      shell: prepared.shell,
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const killChild = () => {
      try {
        if (process.platform === 'win32' && child.pid) {
          void execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }).catch(() => {})
        } else {
          child.kill('SIGTERM')
        }
      } catch {
        // Ignore already-exited process
      }
    }

    const onAbort = () => {
      killChild()
      finish(() => reject(new ProviderError('cancelled', t('已取消增强。', 'Cancelled.'))))
    }

    const timer = setTimeout(() => {
      timedOut = true
      killChild()
      finish(() => reject(new ProviderError('timeout', t('本机 CLI 执行超时，请稍后重试或改用 HTTP 模型。', 'The local CLI took too long. Try again later or use an HTTP model.'))))
    }, options.timeoutMs)

    options.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 2_000_000) stdout += chunk
    })
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 100_000) stderr += chunk
    })
    child.on('error', (err) => {
      finish(() => reject(new ProviderError('network', t(`无法启动本机 CLI：${sanitizeProviderText(err.message)}`, `The local CLI could not start: ${sanitizeProviderText(err.message)}`))))
    })
    child.on('close', (exitCode) => {
      if (timedOut) return
      finish(() => resolvePromise({ stdout, stderr, exitCode }))
    })

    child.stdin?.on('error', () => {
      // Child may exit before consuming all stdin.
    })
    child.stdin?.end(options.stdinText, 'utf8')
  })
}

export function classifyCliFailure(text: string): ProviderError {
  const clean = sanitizeProviderText(text)
  if (modelUnavailable(clean)) return new ProviderError('unknown', modelUnavailableMessage())
  if (/not logged in|unauthorized|authentication|invalid.*key|401|403|login required/i.test(clean)) {
    return new ProviderError('auth', t('本机 CLI 未登录或鉴权失败，请先在终端完成登录。', 'The local CLI is not signed in. Sign in from a terminal first.'))
  }
  if (/quota|balance|limit exceeded|insufficient|credit/i.test(clean)) {
    return new ProviderError('quota', t('本机 CLI 额度不足，请切换模型或稍后再试。', 'The local CLI is out of quota. Switch models or try again later.'))
  }
  if (/rate[_ ]?limit|429|too many requests/i.test(clean)) {
    return new ProviderError('rate-limit', t('本机 CLI 请求过于频繁被限流，请稍后再试。', 'The local CLI is rate-limited. Try again later.'))
  }
  return new ProviderError('unknown', clean ? t(`本机 CLI 执行失败：${clean}`, `The local CLI failed: ${clean}`) : t('本机 CLI 执行失败。', 'The local CLI failed.'))
}

function sumTokens(obj: unknown): number | null {
  if (!obj || typeof obj !== 'object') return null
  const u = obj as Record<string, unknown>
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0)
  const total = num(u.total_tokens) || num(u.totalTokens)
  if (total > 0) return total
  const sum = num(u.input_tokens) + num(u.output_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens)
    + num(u.inputTokens) + num(u.outputTokens)
  return sum > 0 ? sum : null
}

function parseClaudeJson(stdout: string, stderr: string, exitCode: number | null): CompletionOutput {
  const trimmed = stdout.trim()
  let parsed: Record<string, unknown> | null = null
  try {
    const value = JSON.parse(trimmed)
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>
  } catch {
    // Fallback below
  }
  if (!parsed) {
    if (exitCode !== 0) throw classifyCliFailure(stderr || trimmed)
    if (!trimmed) throw new ProviderError('empty', t('Claude CLI 返回了空内容。', 'The Claude CLI returned nothing.'))
    return { text: trimmed, finishReason: '', tokens: null }
  }
  if (parsed.is_error === true || (exitCode !== 0 && typeof parsed.result !== 'string')) {
    const msg = typeof parsed.result === 'string' ? parsed.result : (typeof parsed.error === 'string' ? parsed.error : stderr)
    throw classifyCliFailure(msg)
  }
  const text = typeof parsed.result === 'string' ? parsed.result : ''
  if (!text.trim()) throw new ProviderError('empty', t('Claude CLI 返回了空内容。', 'The Claude CLI returned nothing.'))
  return {
    text,
    finishReason: typeof parsed.stop_reason === 'string' ? parsed.stop_reason : '',
    tokens: sumTokens(parsed.usage)
  }
}

function parseCodexOutput(lastMessage: string, stdout: string, stderr: string, exitCode: number | null): CompletionOutput {
  let tokens: number | null = null
  let eventText = ''
  let eventError = ''
  for (const line of stdout.split(/\r?\n/)) {
    const json = line.trim()
    if (!json.startsWith('{')) continue
    try {
      const evt = JSON.parse(json) as Record<string, unknown>
      if (evt.type === 'turn.completed' && evt.usage) {
        const parsedTokens = sumTokens(evt.usage)
        if (parsedTokens !== null) tokens = (tokens ?? 0) + parsedTokens
      } else if (evt.type === 'error' || evt.type === 'turn.failed') {
        const err = evt.error
        eventError = typeof evt.message === 'string'
          ? evt.message
          : (err && typeof err === 'object' && 'message' in err ? String((err as { message: unknown }).message) : '')
      } else if (evt.type === 'item.completed' && evt.item && typeof evt.item === 'object') {
        const item = evt.item as Record<string, unknown>
        if (item.type === 'agent_message' && typeof item.text === 'string') eventText = item.text
      }
    } catch {
      // Ignore non-JSON lines
    }
  }
  const text = lastMessage.trim() || eventText.trim()
  if (exitCode !== 0 && !text) throw classifyCliFailure(eventError || stderr || stdout)
  if (!text) throw new ProviderError('empty', t('Codex CLI 返回了空内容。', 'The Codex CLI returned nothing.'))
  return { text, finishReason: '', tokens }
}

function parseAgyOutput(stdout: string, stderr: string, exitCode: number | null): CompletionOutput {
  const trimmed = stdout.trim()
  let parsed: Record<string, unknown> | null = null

  // Prefer the final `{"event":"result","result":{...}}` line from stream-json output.
  const lines = trimmed.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line.startsWith('{')) continue
    try {
      const evt = JSON.parse(line) as Record<string, unknown>
      if (evt.event === 'result' && evt.result && typeof evt.result === 'object' && !Array.isArray(evt.result)) {
        parsed = evt.result as Record<string, unknown>
        break
      }
    } catch {
      // Continue scanning other lines
    }
  }

  if (!parsed) {
    try {
      const value = JSON.parse(trimmed)
      if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>
    } catch {
      const start = trimmed.indexOf('{')
      const end = trimmed.lastIndexOf('}')
      if (start >= 0 && end > start) {
        try {
          const value = JSON.parse(trimmed.slice(start, end + 1))
          if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>
        } catch {
          // Fallback below
        }
      }
    }
  }
  if (!parsed) {
    if (exitCode !== 0) throw classifyCliFailure(stderr || trimmed)
    if (!trimmed) throw new ProviderError('empty', t('Antigravity CLI 返回了空内容。', 'The Antigravity CLI returned nothing.'))
    return { text: trimmed, finishReason: '', tokens: null }
  }
  if (parsed.is_error === true || parsed.status === 'ERROR' || parsed.error) {
    const msg = typeof parsed.error === 'string'
      ? parsed.error
      : (typeof parsed.result === 'string' ? parsed.result : stderr)
    throw classifyCliFailure(msg)
  }
  const text = [parsed.response, parsed.result, parsed.text, parsed.output]
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0) ?? ''
  if (!text.trim()) {
    if (exitCode !== 0) throw classifyCliFailure(stderr || trimmed)
    throw new ProviderError('empty', t('Antigravity CLI 返回了空内容。', 'The Antigravity CLI returned nothing.'))
  }
  const finishReason = typeof parsed.stop_reason === 'string'
    ? parsed.stop_reason
    : (typeof parsed.finish_reason === 'string' ? parsed.finish_reason
      : (typeof parsed.finished_reason === 'string' ? parsed.finished_reason : ''))
  return {
    text,
    finishReason,
    tokens: sumTokens(parsed.usage)
  }
}

export async function callCliCompletion(options: {
  kind: CliKind
  input: CompletionInput
  binaryPath?: string
}): Promise<CompletionOutput> {
  const binary = options.binaryPath ?? (await findCliBinary(options.kind))
  if (!binary) {
    throw new ProviderError('network', t(`这台电脑上没找到 ${binaryName(options.kind)} 命令。装好它，或点按钮旁的小箭头换一个模型。`, `The ${binaryName(options.kind)} command was not found on this computer. Install it, or pick another model with the arrow beside the button.`))
  }
  const tempDir = await mkdtemp(join(tmpdir(), 'pb-cli-'))
  try {
    const timeoutMs = options.input.timeoutMs ?? CLI_TIMEOUT_MS
    const model = options.input.model.trim()

    if (options.kind === 'cli-claude') {
      const args = [
        '-p',
        '--model', model || 'haiku',
        '--tools', '',
        '--system-prompt', options.input.system,
        '--strict-mcp-config',
        '--no-session-persistence',
        '--output-format', 'json'
      ]
      const res = await runProcess({
        binary,
        args,
        cwd: tempDir,
        stdinText: options.input.prompt,
        timeoutMs,
        signal: options.input.signal
      })
      return parseClaudeJson(res.stdout, res.stderr, res.exitCode)
    }

    if (options.kind === 'cli-codex') {
      const outFile = join(tempDir, 'last-message.txt')
      const args = [
        'exec',
        '--ephemeral',
        '--skip-git-repo-check',
        '-s', 'read-only',
        '--json',
        '-o', outFile
      ]
      if (model && model !== 'default') args.push('-m', model)
      const combined = `${options.input.system}\n\nInput JSON:\n${options.input.prompt}`
      const res = await runProcess({
        binary,
        args,
        cwd: tempDir,
        stdinText: combined,
        timeoutMs,
        signal: options.input.signal
      })
      const lastMessage = await readFile(outFile, 'utf8').catch(() => '')
      return parseCodexOutput(lastMessage, res.stdout, res.stderr, res.exitCode)
    }

    // cli-agy: stream-json keeps draft/context off the command line while preserving --mode plan.
    const args: string[] = []
    if (model) args.push('--model', model)
    args.push('--mode', 'plan', '--input-format', 'stream-json', '--output-format', 'stream-json')
    if (options.input.effort && !/(?:^|-)(?:none|minimal|low|medium|high|xhigh|max)$/i.test(model)) {
      args.push('--effort', options.input.effort)
    }
    const combined = `${options.input.system}\n\nInput JSON:\n${options.input.prompt}`
    const stdinText = `${JSON.stringify({ event: 'user', message: { role: 'user', content: combined } })}\n`
    const res = await runProcess({
      binary,
      args,
      cwd: tempDir,
      stdinText,
      timeoutMs,
      signal: options.input.signal
    })
    return parseAgyOutput(res.stdout, res.stderr, res.exitCode)
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

/** The models Codex last saw for this account; `default` follows the person's own Codex settings. */
async function codexModels(): Promise<string[]> {
  try {
    const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')
    const cache = JSON.parse(await readFile(join(codexHome, 'models_cache.json'), 'utf8'))
    return cache.models.map((model: { slug: string }) => model.slug).filter((slug: string) => !slug.startsWith('codex-auto'))
  } catch {
    return []
  }
}

export async function listCliModels(kind: CliKind, signal?: AbortSignal): Promise<ListModelsOutput> {
  if (kind === 'cli-claude') return { models: [...CLAUDE_MODELS] }
  if (kind === 'cli-codex') return { models: ['default', ...(await codexModels())] }

  const binary = await findCliBinary('cli-agy')
  if (!binary) return { models: [], error: t('未在本机找到 agy 命令。', 'The agy command was not found on this computer.') }
  try {
    const prepared = prepareSpawn(binary, ['models'])
    const res = await execFileAsync(prepared.command, prepared.args, {
      windowsHide: true,
      shell: prepared.shell,
      timeout: LIST_MODELS_TIMEOUT_MS,
      maxBuffer: 1 << 20,
      signal
    })
    const models = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !/^fetching\b/i.test(line))
      .map((line) => line.split(/\s+/)[0] ?? '')
      .filter((id) => /^[a-z0-9][a-z0-9._:/-]*$/i.test(id))
    return { models: [...new Set(models)] }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { models: [], error: t(`读取 agy 模型列表失败：${sanitizeProviderText(msg)}`, `The agy model list could not be read: ${sanitizeProviderText(msg)}`) }
  }
}
