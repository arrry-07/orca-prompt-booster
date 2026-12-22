// Context collection, conversation trimming, and secret redaction.
// Adapted in part from agy-powertools (MIT, Copyright (c) 2026 WhiteBr1ck and contributors).
import { execFile } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Settings, Turn } from './protocol.ts'

export const MAX_PROJECT_RULES_CHARS = 2200
export const MAX_GLOBAL_RULES_CHARS = 1800
export const MAX_WORKSPACE_CONTEXT_CHARS = 1700
export const DEFAULT_MAX_CODE_BLOCK_CHARS = 1600

const MIN_OLDER_TURN_BUDGET = 160
const MAX_TOP_ENTRIES = 30
const MAX_GIT_FILES = 20
const MAX_CONTEXT_FILE_BYTES = 32 * 1024
const MAX_LABEL_CHARS = 240
const GIT_TIMEOUT_MS = 1200
const GIT_MAX_BUFFER = 64 * 1024

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const ENV_PATH_RE = /(?:^|[\\/])\.env/i
const FENCED_BLOCK_RE = /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g
const TOOL_XML_BLOCK_RE = /<(?:tool_call|tool_use|tool_result|tool_output|function_call|function_response|antml:invoke|antml:function_calls)[^>]*>[\s\S]*?<\/(?:tool_call|tool_use|tool_result|tool_output|function_call|function_response|antml:invoke|antml:function_calls)>/gi
const TOOL_LOG_LINE_RE = /^[ \t]*(?:\[(?:tool|stdout|stderr|command|exec|debug|trace)[^\]]*\]|Command exited with code \d+|Command output:|Exit code:\s*\d+|\$\s+\S+.*|at\s+\S+\s+\([^)]+:\d+:\d+\))[^\n]*$/gim

const AUTO_HISTORY_REF_RE = /(?:刚才|刚刚|上面|上边|上一条|上一步|前面|之前|上述|以上|照这个|按这个|按刚才|按上面|沿用|继续|接着|再改|再调|同样|第[一二三四五六七八九十\d]+[个种项条步]|\b(?:above|earlier|previous|continue|keep\s+going|as\s+discussed|same\s+as|that\s+approach|first\s+option|second\s+option|third\s+option)\b)/i
const AUTO_HISTORY_MIN_CHARS = 160

const IGNORED_TOP_ENTRIES = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  'coverage',
  '.cache',
  '.DS_Store',
  'Thumbs.db'
])

const PROJECT_RULE_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  '.cursorrules',
  '.github/copilot-instructions.md'
]

const GLOBAL_RULE_RELATIVE_FILES = [
  join('.gemini', 'GEMINI.md'),
  join('.gemini', 'AGENTS.md'),
  join('.claude', 'CLAUDE.md'),
  join('.agents', 'AGENTS.md'),
  join('.codex', 'AGENTS.md')
]

export function redactSensitiveText(raw: string, extraSecrets: readonly string[] = []): string {
  if (typeof raw !== 'string' || !raw) return ''
  const PRIVATE_KEY_RE = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|$)/gi
  const BEARER_RE = /\bBearer[ \t]+[A-Za-z0-9._~+/=-]+/gi
  const BASIC_AUTH_RE = /(\bAuthorization["']?[ \t]*[:=][ \t]*["']?Basic[ \t]+)[A-Za-z0-9+/=]+/gi
  const JWT_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g
  const TOKEN_RE = /(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{30,}|xox[baprs]-[A-Za-z0-9-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16})/g
  const CREDENTIAL_URL_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi
  const CREDENTIAL_VALUE_RE = /((?:\b|(?<=_))(?:[A-Za-z0-9_]*(?:password|passwd)|mysql_pwd|api[_-]?key|(?:access|refresh|auth|id)[_-]?token|client[_-]?secret|secret[_-]?(?:access[_-]?)?key|private[_-]?key|token|secret)["']?[ \t]*[:=][ \t]*)(?:Bearer[ \t]+)?("(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[^\s"'`,;\[\]{}<>]+)/gi
  const CURL_USER_RE = /(\bcurl\b[^\r\n;|&]*?[ \t](?:-u|--user)(?:[ \t]+|=))(?:"[^"\r\n]*:[^"\r\n]*"|'[^'\r\n]*:[^'\r\n]*'|[^\s"'`;|&]+:[^\s"'`;|&]+)/gi
  const MYSQL_PASS_RE = /(\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\r\n;|&]*?[ \t]-p)(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[^\s"'`;|&]+)/gi
  const SSHPASS_RE = /(\bsshpass\b[^\r\n;|&]*?[ \t]-p[ \t]*)(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[^\s"'`;|&]+)/gi

  let out = raw
    .replace(PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]')
    .replace(CREDENTIAL_VALUE_RE, '$1[REDACTED]')
    .replace(CURL_USER_RE, '$1[REDACTED]')
    .replace(MYSQL_PASS_RE, '$1[REDACTED]')
    .replace(SSHPASS_RE, '$1[REDACTED]')
    .replace(CREDENTIAL_URL_RE, '$1[REDACTED]@')
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(BASIC_AUTH_RE, '$1[REDACTED]')
    .replace(JWT_RE, '[REDACTED_JWT]')
    .replace(TOKEN_RE, '[REDACTED_SECRET]')

  for (const secret of extraSecrets) {
    const clean = secret.trim()
    if (clean.length >= 4) out = out.replaceAll(clean, '[REDACTED]')
  }
  return out
}

function truncateClean(text: string, maxChars: number): string {
  const str = text.trim()
  if (!str || maxChars <= 0) return ''
  if (str.length <= maxChars) return str
  if (maxChars <= 3) return str.slice(0, maxChars)
  const cut = str.slice(0, maxChars - 3)
  const lastNl = cut.lastIndexOf('\n')
  if (lastNl >= Math.floor((maxChars - 3) * 0.65)) {
    return `${cut.slice(0, lastNl).trimEnd()}\n...`
  }
  return `${cut.trimEnd()}...`
}

function cleanField(text: string, maxChars: number, extraSecrets: readonly string[] = []): string {
  return truncateClean(redactSensitiveText(text, extraSecrets), maxChars)
}

export function shouldIncludeHistory(mode: Settings['history'], draft: string, turns: readonly Turn[]): boolean {
  if (!turns.length || mode === 'off') return false
  if (mode === 'always') return true
  const trimmed = draft.trim()
  return trimmed.length >= AUTO_HISTORY_MIN_CHARS || AUTO_HISTORY_REF_RE.test(trimmed)
}

function foldFencedCodeBlock(block: string, maxCodeBlockChars: number): string {
  const limit = Math.max(80, Math.floor(maxCodeBlockChars || DEFAULT_MAX_CODE_BLOCK_CHARS))
  const clean = block.replace(/^\n/, '')
  if (clean.length <= limit) return clean
  const lines = clean.split('\n')
  const openLine = lines[0] ?? '```'
  const fence = /^[ \t]*(`{3,}|~{3,})/.exec(openLine)?.[1] ?? '```'
  const lastLine = lines.at(-1) ?? ''
  const hasClose = lines.length > 1 && new RegExp(`^[ \\t]*${fence[0]}{${fence.length},}[ \\t]*$`).test(lastLine)
  const closeLine = (hasClose ? lastLine : fence).trim().slice(0, 16)
  const body = (hasClose ? lines.slice(1, -1) : lines.slice(1)).join('\n')
  const marker = '\n... (code truncated) ...\n'
  const maxOpenLen = Math.max(3, limit - marker.length - closeLine.length)
  const safeOpen = openLine.length > maxOpenLen ? openLine.slice(0, maxOpenLen).trimEnd() : openLine
  const available = limit - safeOpen.length - marker.length - closeLine.length
  if (available <= 0) return `${safeOpen}${marker}${closeLine}`.slice(0, limit)
  const headBudget = Math.floor(available * 0.45)
  const tailBudget = Math.max(0, available - headBudget)
  const head = headBudget > 0 ? body.slice(0, headBudget).trimEnd() : ''
  const tail = tailBudget > 0 ? body.slice(-tailBudget).trimStart() : ''
  return `${safeOpen}\n${head}${marker}${tail}\n${closeLine}`
}

function cleanTurnText(raw: string, includeCode: boolean, extraSecrets: readonly string[]): string {
  let text = redactSensitiveText(raw, extraSecrets).replace(/\r\n/g, '\n')
  const saved: string[] = []
  let prefix = '__PB_CODE_'
  if (includeCode) {
    while (text.includes(prefix)) prefix += '_'
    text = text.replace(FENCED_BLOCK_RE, (match, lead: string) => {
      const idx = saved.length
      saved.push(foldFencedCodeBlock(match.slice(lead.length), DEFAULT_MAX_CODE_BLOCK_CHARS))
      return `${lead}${prefix}${idx}__`
    })
  } else {
    text = text.replace(FENCED_BLOCK_RE, '$1[code block]')
  }
  text = text.replace(TOOL_XML_BLOCK_RE, ' ').replace(TOOL_LOG_LINE_RE, ' ')
  if (!includeCode) text = text.replace(/(?:\[code block\]\s*){2,}/g, '[code block]\n')
  text = text.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n')
  if (saved.length) {
    text = text.replace(new RegExp(`${prefix}(\\d+)__`, 'g'), (_, i: string) => saved[Number(i)] ?? '')
  }
  return text.trim()
}

function takeHead(text: string, limit: number): string {
  if (limit <= 0 || !text) return ''
  if (text.length <= limit) return text
  return limit <= 3 ? text.slice(0, limit) : `${text.slice(0, limit - 3).trimEnd()}...`
}

function takeTail(text: string, limit: number): string {
  if (limit <= 0 || !text) return ''
  if (text.length <= limit) return text
  return limit <= 3 ? text.slice(-limit) : `...${text.slice(-(limit - 3)).trimStart()}`
}

function takeHeadAndTail(text: string, limit: number): string {
  if (limit <= 0 || !text) return ''
  if (text.length <= limit) return text
  if (limit < 400) return takeTail(text, limit)
  const sepText = '\n...\n'
  const available = limit - sepText.length
  const headBudget = Math.min(1200, Math.floor(available * 0.25))
  const tailBudget = Math.max(0, available - headBudget)
  return `${text.slice(0, headBudget).trimEnd()}${sepText}${text.slice(-tailBudget).trimStart()}`
}

interface TurnPair {
  user: string
  assistant: string
}

function formatPair(pair: TurnPair, budget: number, isLatest: boolean): string {
  const fullParts: string[] = []
  if (pair.user) fullParts.push(`User: ${pair.user}`)
  if (pair.assistant) fullParts.push(`Assistant: ${pair.assistant}`)
  const full = fullParts.join('\n')
  if (full.length <= budget) return full

  const overhead = (pair.user ? 6 : 0) + (pair.assistant ? 11 : 0) + (pair.user && pair.assistant ? 1 : 0)
  const contentBudget = Math.max(0, budget - overhead)
  if (contentBudget === 0) return takeTail(full, budget)

  let userBudget = 0
  let assistantBudget = 0
  if (pair.user && pair.assistant) {
    const targetUser = Math.min(Math.floor(contentBudget * 0.5), Math.max(40, Math.floor(contentBudget * 0.3)))
    const targetAssistant = contentBudget - targetUser
    if (pair.user.length <= targetUser) {
      userBudget = pair.user.length
      assistantBudget = contentBudget - userBudget
    } else if (pair.assistant.length <= targetAssistant) {
      assistantBudget = pair.assistant.length
      userBudget = contentBudget - assistantBudget
    } else {
      userBudget = targetUser
      assistantBudget = targetAssistant
    }
  } else if (pair.user) {
    userBudget = contentBudget
  } else {
    assistantBudget = contentBudget
  }

  const parts: string[] = []
  if (pair.user && userBudget > 0) {
    parts.push(`User: ${userBudget >= 500 ? takeHeadAndTail(pair.user, userBudget) : takeHead(pair.user, userBudget)}`)
  }
  if (pair.assistant && assistantBudget > 0) {
    parts.push(`Assistant: ${takeHeadAndTail(pair.assistant, assistantBudget)}`)
  }
  const combined = parts.join('\n')
  if (combined.length <= budget) return combined
  return isLatest ? takeTail(combined, budget) : takeHead(combined, budget)
}

export function trimConversationTurns(
  turns: readonly Turn[],
  options: { maxTurns: number; maxChars: number; includeCode: boolean; extraSecrets?: readonly string[] }
): string {
  const budget = Math.max(0, Math.floor(options.maxChars))
  const turnLimit = Math.max(1, Math.min(20, Math.floor(options.maxTurns)))
  if (!budget || !turns.length) return ''

  const pairs: TurnPair[] = []
  let current: TurnPair | null = null
  for (const msg of turns) {
    const text = cleanTurnText(msg.text, options.includeCode, options.extraSecrets ?? [])
    if (!text) continue
    if (msg.role === 'user') {
      if (current && (current.user || current.assistant)) pairs.push(current)
      current = { user: text, assistant: '' }
    } else {
      if (!current) current = { user: '', assistant: text }
      else current.assistant = current.assistant ? `${current.assistant}\n${text}` : text
    }
  }
  if (current && (current.user || current.assistant)) pairs.push(current)

  const recent = pairs.slice(-turnLimit)
  if (!recent.length) return ''

  const selected: string[] = []
  let remaining = budget
  for (let i = recent.length - 1; i >= 0; i--) {
    const isLatest = i === recent.length - 1
    const sepCost = selected.length ? 2 : 0
    const available = remaining - sepCost
    if (available <= 0) break
    if (!isLatest && available < MIN_OLDER_TURN_BUDGET) break
    const block = formatPair(recent[i], available, isLatest)
    if (!block) continue
    selected.unshift(block)
    remaining -= sepCost + block.length
  }
  const combined = selected.join('\n\n')
  return combined.length <= budget ? combined : takeTail(combined, budget)
}

// ---------------------------------------------------------------- workspace path & safe fs

export function isInsideRoot(rootReal: string, targetPath: string): boolean {
  const rel = relative(rootReal, targetPath)
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** Rejects `.env*` files and any symlink that escapes `rootReal`. */
export function safeContextPath(rootReal: string, candidatePath: string): string {
  if (ENV_PATH_RE.test(candidatePath) || !isInsideRoot(rootReal, candidatePath)) return ''
  try {
    const real = realpathSync(candidatePath)
    return !ENV_PATH_RE.test(real) && isInsideRoot(rootReal, real) ? real : ''
  } catch {
    return ''
  }
}

function readBoundedContextFile(
  rootReal: string,
  candidatePath: string,
  options: { allowPartial?: boolean; seen?: Set<string> } = {}
): string {
  let fd: number | undefined
  try {
    const real = safeContextPath(rootReal, candidatePath)
    if (!real || options.seen?.has(real) || !lstatSync(real).isFile()) return ''
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    fd = openSync(real, flags)
    const opened = fstatSync(fd)
    if (!opened.isFile() || safeContextPath(rootReal, candidatePath) !== real || realpathSync(real) !== real) {
      return ''
    }
    const named = lstatSync(real)
    if (!named.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) return ''
    if (!options.allowPartial && opened.size > MAX_CONTEXT_FILE_BYTES) return ''

    const buffer = Buffer.alloc(MAX_CONTEXT_FILE_BYTES)
    let length = 0
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null)
      if (!count) break
      length += count
    }
    if (length === buffer.length && fstatSync(fd).size > length) {
      if (!options.allowPartial) return ''
      length = buffer.lastIndexOf(0x0a) + 1
    }
    if (length === 0) return ''
    options.seen?.add(real)
    return buffer.toString('utf8', 0, length)
  } catch {
    return ''
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function listTopEntries(rootReal: string, extraSecrets: readonly string[]): string[] {
  try {
    return readdirSync(rootReal, { withFileTypes: true })
      .filter((ent) => {
        if (IGNORED_TOP_ENTRIES.has(ent.name) || ENV_PATH_RE.test(ent.name)) return false
        if (!ent.isSymbolicLink()) return true
        return Boolean(safeContextPath(rootReal, join(rootReal, ent.name)))
      })
      .map((ent) => `${cleanField(ent.name, MAX_LABEL_CHARS, extraSecrets)}${ent.isDirectory() ? '/' : ''}`)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, MAX_TOP_ENTRIES)
  } catch {
    return []
  }
}

function detectTechStack(rootReal: string, extraSecrets: readonly string[]): string[] {
  const hints: string[] = []
  try {
    const raw = readBoundedContextFile(rootReal, join(rootReal, 'package.json'))
    if (raw) {
      const pkg = JSON.parse(raw) as Record<string, unknown>
      const parts = ['Node.js']
      if (pkg.type === 'module') parts.push('ESM')
      const deps = (pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}) as Record<string, unknown>
      const devDeps = (pkg.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {}) as Record<string, unknown>
      const notable = ['typescript', 'react', 'next', 'vue', 'nuxt', 'svelte', 'astro', 'vite', 'tailwindcss', 'express', 'fastify', 'hono', 'vitest', 'jest', 'playwright', 'electron']
        .filter((d) => Object.hasOwn(deps, d) || Object.hasOwn(devDeps, d))
      if (notable.length) parts.push(notable.slice(0, 8).join(', '))
      const scriptsObj = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts as Record<string, unknown> : null
      if (scriptsObj) {
        const scripts = Object.keys(scriptsObj)
          .filter((k) => k && !CONTROL_CHARS_RE.test(k))
          .slice(0, 10)
          .map((k) => cleanField(k, MAX_LABEL_CHARS, extraSecrets))
        if (scripts.length) parts.push(`scripts: ${scripts.join(', ')}`)
      }
      hints.push(parts.join(' | '))
    }
  } catch {
    // Ignore malformed package.json
  }

  const markers: ReadonlyArray<[string, string]> = [
    ['tsconfig.json', 'TypeScript'],
    ['pyproject.toml', 'Python (pyproject.toml)'],
    ['requirements.txt', 'Python (requirements.txt)'],
    ['Cargo.toml', 'Rust (Cargo.toml)'],
    ['go.mod', 'Go (go.mod)'],
    ['pom.xml', 'Java (Maven)'],
    ['build.gradle', 'Java/Kotlin (Gradle)'],
    ['build.gradle.kts', 'Kotlin (Gradle)'],
    ['Gemfile', 'Ruby'],
    ['composer.json', 'PHP'],
    ['Dockerfile', 'Docker']
  ]
  for (const [file, label] of markers) {
    if (safeContextPath(rootReal, join(rootReal, file))) {
      if (label === 'TypeScript' && hints.some((h) => h.includes('typescript'))) continue
      hints.push(label)
    }
  }
  return hints
}

function isSafeGitPath(rootReal: string, name: string): boolean {
  if (!name || isAbsolute(name) || ENV_PATH_RE.test(name)) return false
  const fullPath = resolve(rootReal, name)
  if (!isInsideRoot(rootReal, fullPath)) return false
  for (let current = fullPath; current !== rootReal; current = dirname(current)) {
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (stat) return Boolean(safeContextPath(rootReal, current))
  }
  return true
}

function readGitSummary(
  rootReal: string,
  options: { extraSecrets: readonly string[]; execFileFn?: typeof execFile; signal?: AbortSignal }
): Promise<{ branch: string; changedFiles: string[] }> {
  const execFn = options.execFileFn ?? execFile
  return new Promise((resolvePromise) => {
    if (options.signal?.aborted) {
      resolvePromise({ branch: '', changedFiles: [] })
      return
    }
    try {
      execFn(
        'git',
        ['-C', rootReal, '--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z', '-b'],
        {
          timeout: GIT_TIMEOUT_MS,
          maxBuffer: GIT_MAX_BUFFER,
          windowsHide: true,
          encoding: 'utf8',
          signal: options.signal
        },
        (err, stdout) => {
          if (err || typeof stdout !== 'string') {
            resolvePromise({ branch: '', changedFiles: [] })
            return
          }
          const records = stdout.split('\0')
          let branch = ''
          const changedFiles: string[] = []
          for (let i = 0; i < records.length; i++) {
            const record = records[i]
            if (!record) continue
            if (record.startsWith('## ')) {
              const raw = record.slice(3).split('...')[0].replace(/^No commits yet on\s+/i, '')
              branch = cleanField(raw, 80, options.extraSecrets)
              continue
            }
            const status = record.slice(0, 2)
            if (!/^[ MADRCUT?!]{2}$/.test(status) || record[2] !== ' ') continue
            const paths = [record.slice(3)]
            if (/[RC]/.test(status)) {
              const prev = records[++i]
              if (prev) paths.unshift(prev)
            }
            if (!paths.every((p) => isSafeGitPath(rootReal, p))) continue
            const labels = paths.map((p) => cleanField(p, MAX_LABEL_CHARS, options.extraSecrets))
            changedFiles.push(`${status.trim()} ${labels.join(' -> ')}`)
            if (changedFiles.length >= MAX_GIT_FILES) break
          }
          resolvePromise({ branch, changedFiles })
        }
      )
    } catch {
      resolvePromise({ branch: '', changedFiles: [] })
    }
  })
}

export async function resolveWorkspaceRoot(orca: OrcaWorkerApi): Promise<string> {
  try {
    const focused = await orca.host.call('workspace.readContext')
    if (!focused?.workspaceId) return ''
    const list = await orca.host.call('workspace.list')
    const match = list.workspaces.find((ws) => ws.id === focused.workspaceId)
    if (!match?.path) return ''
    if (match.hostId && match.hostId !== 'local') return ''
    return match.path
  } catch {
    return ''
  }
}

export interface ProjectContextBundle {
  os: string
  projectName: string
  gitBranch: string
  techStack: string[]
  topEntries: string[]
  changedFiles: string[]
  projectRules: Array<{ name: string; content: string }>
  globalRules: Array<{ name: string; content: string }>
}

function osLabel(platform: NodeJS.Platform): string {
  if (platform === 'win32') return 'Windows'
  if (platform === 'darwin') return 'macOS'
  if (platform === 'linux') return 'Linux'
  return platform
}

export async function collectProjectContext(options: {
  workspacePath: string
  includeProject: boolean
  includeGlobalRules: boolean
  extraSecrets?: readonly string[]
  home?: string
  platform?: NodeJS.Platform
  execFileFn?: typeof execFile
  signal?: AbortSignal
}): Promise<ProjectContextBundle> {
  const extraSecrets = options.extraSecrets ?? []
  const seen = new Set<string>()
  let realRoot = ''

  if (options.includeProject && options.workspacePath) {
    const candidate = options.workspacePath.trim()
    if (isAbsolute(candidate) && !CONTROL_CHARS_RE.test(candidate) && !ENV_PATH_RE.test(candidate)) {
      try {
        const real = realpathSync(resolve(candidate))
        if (!ENV_PATH_RE.test(real) && statSync(real).isDirectory()) realRoot = real
      } catch {
        // Ignore missing/unreadable workspace path
      }
    }
  }

  let projectName = ''
  let topEntries: string[] = []
  let techStack: string[] = []
  let gitBranch = ''
  let changedFiles: string[] = []
  const projectRules: Array<{ name: string; content: string }> = []

  if (realRoot) {
    projectName = cleanField(basename(realRoot), MAX_LABEL_CHARS, extraSecrets)
    topEntries = listTopEntries(realRoot, extraSecrets)
    techStack = detectTechStack(realRoot, extraSecrets)
    let remaining = MAX_PROJECT_RULES_CHARS
    for (const relName of PROJECT_RULE_FILES) {
      if (remaining < 160) break
      const raw = readBoundedContextFile(realRoot, join(realRoot, relName), { allowPartial: true, seen })
      const content = cleanField(raw, Math.min(remaining, 1400), extraSecrets)
      if (content) {
        projectRules.push({ name: relName, content })
        remaining -= content.length
      }
    }
    const git = await readGitSummary(realRoot, { extraSecrets, execFileFn: options.execFileFn, signal: options.signal })
    gitBranch = git.branch
    changedFiles = git.changedFiles
  }

  const globalRules: Array<{ name: string; content: string }> = []
  if (options.includeGlobalRules) {
    let homeRoot = ''
    try {
      const h = options.home ?? homedir()
      if (h) homeRoot = realpathSync(h)
    } catch {
      homeRoot = ''
    }
    if (homeRoot) {
      let remaining = MAX_GLOBAL_RULES_CHARS
      for (const relName of GLOBAL_RULE_RELATIVE_FILES) {
        if (remaining < 160) break
        const ruleDir = join(homeRoot, dirname(relName))
        let ruleRoot = ''
        try {
          if (!lstatSync(ruleDir).isDirectory()) continue
          ruleRoot = safeContextPath(homeRoot, ruleDir)
        } catch {
          continue
        }
        if (!ruleRoot) continue
        const raw = readBoundedContextFile(ruleRoot, join(ruleRoot, basename(relName)), { allowPartial: true, seen })
        const content = cleanField(raw, Math.min(remaining, 1200), extraSecrets)
        if (content) {
          globalRules.push({ name: `~/${relName.replaceAll('\\', '/')}`, content })
          remaining -= content.length
        }
      }
    }
  }

  return {
    os: osLabel(options.platform ?? process.platform),
    projectName,
    gitBranch,
    techStack,
    topEntries,
    changedFiles,
    projectRules,
    globalRules
  }
}

/** Formats workspace facts and global rules into a single `project_context` string. */
export function formatProjectContext(bundle: ProjectContextBundle, extraSecrets: readonly string[] = []): string {
  const sections: string[] = []
  const metaLines: string[] = []
  for (const [label, value] of [
    ['OS', bundle.os],
    ['Project', bundle.projectName],
    ['Git branch', bundle.gitBranch],
    ['Tech stack', bundle.techStack],
    ['Top-level entries', bundle.topEntries],
    ['Modified files', bundle.changedFiles]
  ] as const) {
    const safe = Array.isArray(value)
      ? value.map((item) => cleanField(item, MAX_LABEL_CHARS, extraSecrets)).filter(Boolean).join(', ')
      : cleanField(value, MAX_LABEL_CHARS, extraSecrets)
    if (safe) metaLines.push(`${label}: ${safe}`)
  }
  const hasProjectFacts = Boolean(bundle.projectName || bundle.gitBranch || bundle.techStack.length || bundle.topEntries.length || bundle.changedFiles.length)
  if (hasProjectFacts && metaLines.length) {
    sections.push(truncateClean(metaLines.join('\n'), MAX_WORKSPACE_CONTEXT_CHARS))
  }
  if (bundle.projectRules.length) {
    const blocks = bundle.projectRules.map((r) => `[${r.name}]\n${r.content}`)
    sections.push(truncateClean(blocks.join('\n\n'), MAX_PROJECT_RULES_CHARS))
  }
  if (bundle.globalRules.length) {
    const blocks = bundle.globalRules.map((r) => `[Global ${r.name}]\n${r.content}`)
    sections.push(truncateClean(blocks.join('\n\n'), MAX_GLOBAL_RULES_CHARS))
  }
  return sections.join('\n\n')
}
