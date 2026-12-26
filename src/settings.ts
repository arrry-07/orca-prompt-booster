import {
  DEFAULT_SETTINGS,
  MAX_DRAFT_CHARS,
  type Effort,
  type ModelRef,
  type OutputDetail,
  type PageMessage,
  type RewriteIntensity,
  type Settings,
  type SourceKind,
  type Turn
} from './protocol.ts'

export const SETTINGS_STORAGE_KEY = 'settings'
export const SOURCES_STORAGE_KEY = 'sources'
export const SECRET_KEY_PREFIX = 'key:'

export const MAX_INSTRUCTIONS_CHARS = 1000
export const MIN_HISTORY_TURNS = 1
export const MAX_HISTORY_TURNS = 20
export const MIN_HISTORY_MAX_CHARS = 1000
export const MAX_HISTORY_MAX_CHARS = 64000
export const MAX_TURN_COUNT = 200
export const MAX_TURN_CHARS = 32000

export const VALID_SOURCE_KINDS: readonly SourceKind[] = [
  'openai',
  'anthropic',
  'gemini',
  'cli-claude',
  'cli-codex',
  'cli-agy'
]

export const HTTP_SOURCE_KINDS: readonly SourceKind[] = ['openai', 'anthropic', 'gemini']
export const CLI_SOURCE_KINDS: readonly SourceKind[] = ['cli-claude', 'cli-codex', 'cli-agy']

export interface StoredSource {
  id: string
  name: string
  kind: SourceKind
  baseUrl?: string
}

export function secretKeyForSource(id: string): string {
  return `${SECRET_KEY_PREFIX}${id}`
}

export function isHttpKind(kind: SourceKind): boolean {
  return kind === 'openai' || kind === 'anthropic' || kind === 'gemini'
}

export function isCliKind(kind: SourceKind): boolean {
  return kind === 'cli-claude' || kind === 'cli-codex' || kind === 'cli-agy'
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

export function parseModelRef(value: unknown): ModelRef | null {
  if (value === null) return null
  if (!isPlainObject(value)) return null
  const sourceId = typeof value.sourceId === 'string' ? value.sourceId.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (!sourceId || !model || sourceId.length > 100 || model.length > 200) return null
  return { sourceId, model }
}

function parseEffort(value: unknown, fallback: Effort): Effort {
  return value === '' || value === 'low' || value === 'medium' || value === 'high' ? value : fallback
}

function parseRewriteIntensity(value: unknown, fallback: RewriteIntensity): RewriteIntensity {
  return value === 'light' || value === 'balanced' || value === 'structured' ? value : fallback
}

function parseOutputDetail(value: unknown, fallback: OutputDetail): OutputDetail {
  return value === 'concise' || value === 'balanced' || value === 'detailed' ? value : fallback
}

function parseProfileSelection(value: unknown, fallback: string, allowedSpecial: readonly string[]): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (!trimmed) return fallback
  if (allowedSpecial.includes(trimmed)) return trimmed
  return /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(trimmed) ? trimmed : fallback
}

const UNC_PATH_RE = /^(\\\\|\/\/)/

function parseProfilesPath(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim().slice(0, 512)
  if (/[\x00-\x1f\x7f]/.test(trimmed) || UNC_PATH_RE.test(trimmed)) return fallback
  return trimmed
}

function parseHistory(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value
  if (value === 'always') return true
  if (value === 'off' || value === 'auto') return false
  return fallback
}

export function sanitizeSettings(raw: unknown, base: Settings = DEFAULT_SETTINGS): Settings {
  const input = isPlainObject(raw) ? raw : {}
  const primary = Object.hasOwn(input, 'primary')
    ? (input.primary === null ? null : parseModelRef(input.primary) ?? base.primary)
    : base.primary
  const fallback = Object.hasOwn(input, 'fallback')
    ? (input.fallback === null ? null : parseModelRef(input.fallback) ?? base.fallback)
    : base.fallback
  const instructions = typeof input.instructions === 'string'
    ? input.instructions.slice(0, MAX_INSTRUCTIONS_CHARS)
    : base.instructions
  const hotkey = typeof input.hotkey === 'string'
    ? input.hotkey.trim().slice(0, 64)
    : base.hotkey

  return {
    primary,
    fallback,
    effort: Object.hasOwn(input, 'effort') ? parseEffort(input.effort, base.effort) : base.effort,
    projectContext: typeof input.projectContext === 'boolean' ? input.projectContext : base.projectContext,
    history: Object.hasOwn(input, 'history') ? parseHistory(input.history, base.history) : base.history,
    historyTurns: Object.hasOwn(input, 'historyTurns')
      ? clampInt(input.historyTurns, MIN_HISTORY_TURNS, MAX_HISTORY_TURNS, base.historyTurns)
      : base.historyTurns,
    historyMaxChars: Object.hasOwn(input, 'historyMaxChars')
      ? clampInt(input.historyMaxChars, MIN_HISTORY_MAX_CHARS, MAX_HISTORY_MAX_CHARS, base.historyMaxChars)
      : base.historyMaxChars,
    historyCode: typeof input.historyCode === 'boolean' ? input.historyCode : base.historyCode,
    globalRules: typeof input.globalRules === 'boolean' ? input.globalRules : base.globalRules,
    instructions,
    hotkey,
    targetAdaptation: Object.hasOwn(input, 'targetAdaptation')
      ? parseProfileSelection(input.targetAdaptation, base.targetAdaptation, ['auto', 'off'])
      : base.targetAdaptation,
    unmatchedFallback: Object.hasOwn(input, 'unmatchedFallback')
      ? parseProfileSelection(input.unmatchedFallback, base.unmatchedFallback, ['generic'])
      : base.unmatchedFallback,
    rewriteIntensity: Object.hasOwn(input, 'rewriteIntensity')
      ? parseRewriteIntensity(input.rewriteIntensity, base.rewriteIntensity)
      : base.rewriteIntensity,
    outputDetail: Object.hasOwn(input, 'outputDetail')
      ? parseOutputDetail(input.outputDetail, base.outputDetail)
      : base.outputDetail,
    preserveFormat: typeof input.preserveFormat === 'boolean' ? input.preserveFormat : base.preserveFormat,
    appendModelConstraints: typeof input.appendModelConstraints === 'boolean'
      ? input.appendModelConstraints
      : base.appendModelConstraints,
    profilesPath: Object.hasOwn(input, 'profilesPath')
      ? parseProfilesPath(input.profilesPath, base.profilesPath)
      : base.profilesPath
  }
}

export function sanitizeStoredSources(raw: unknown): StoredSource[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: StoredSource[] = []
  for (const item of raw) {
    if (!isPlainObject(item)) continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 80) : ''
    const kind = typeof item.kind === 'string' && VALID_SOURCE_KINDS.includes(item.kind as SourceKind)
      ? (item.kind as SourceKind)
      : null
    if (!id || !name || !kind || seen.has(id)) continue
    if (id === 'magpie' || id === 'claude' || id === 'codex' || id === 'agy') continue
    const baseUrl = typeof item.baseUrl === 'string' ? item.baseUrl.trim().slice(0, 512) : undefined
    seen.add(id)
    out.push(isHttpKind(kind) && baseUrl ? { id, name, kind, baseUrl } : { id, name, kind })
  }
  return out
}

function parseTurns(raw: unknown): Turn[] {
  if (!Array.isArray(raw)) return []
  const out: Turn[] = []
  for (const item of raw.slice(-MAX_TURN_COUNT)) {
    if (!isPlainObject(item)) continue
    if (item.role !== 'user' && item.role !== 'assistant') continue
    if (typeof item.text !== 'string') continue
    const text = item.text.slice(0, MAX_TURN_CHARS)
    if (!text.trim()) continue
    out.push({ role: item.role, text })
  }
  return out
}

/** Validates an untrusted message received from the injected page script. */
export function parsePageMessage(raw: unknown): PageMessage | null {
  let parsed: unknown = raw
  if (typeof raw === 'string') {
    if (raw.length > 2_000_000) return null
    try {
      parsed = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (!isPlainObject(parsed) || typeof parsed.type !== 'string') return null

  if (parsed.type === 'ready') {
    const { locale } = parsed
    return typeof locale === 'string' && /^[\w-]{2,35}$/.test(locale) ? { type: 'ready', locale } : { type: 'ready' }
  }

  if (parsed.type === 'cancel') {
    const requestId = typeof parsed.requestId === 'string' ? parsed.requestId.trim() : ''
    if (!requestId || requestId.length > 128) return null
    return { type: 'cancel', requestId }
  }

  if (parsed.type === 'set') {
    if (!isPlainObject(parsed.settings)) return null
    const patch: Partial<Pick<Settings, 'primary' | 'history' | 'historyTurns'>> = {}
    for (const key of Object.keys(parsed.settings)) {
      if (key !== 'primary' && key !== 'history' && key !== 'historyTurns') return null
    }
    if (Object.hasOwn(parsed.settings, 'primary')) {
      if (parsed.settings.primary === null) patch.primary = null
      else {
        const ref = parseModelRef(parsed.settings.primary)
        if (!ref) return null
        patch.primary = ref
      }
    }
    if (Object.hasOwn(parsed.settings, 'history')) {
      if (typeof parsed.settings.history !== 'boolean') return null
      patch.history = parsed.settings.history
    }
    if (Object.hasOwn(parsed.settings, 'historyTurns')) {
      const t = parsed.settings.historyTurns
      if (typeof t !== 'number' || !Number.isFinite(t)) return null
      patch.historyTurns = clampInt(t, MIN_HISTORY_TURNS, MAX_HISTORY_TURNS, DEFAULT_SETTINGS.historyTurns)
    }
    if (Object.keys(patch).length === 0) return null
    return { type: 'set', settings: patch }
  }

  if (parsed.type === 'enhance') {
    const requestId = typeof parsed.requestId === 'string' ? parsed.requestId.trim() : ''
    if (!requestId || requestId.length > 128) return null
    if (typeof parsed.draft !== 'string') return null
    const placeholders = parsed.placeholders
    if (typeof placeholders !== 'number' || !Number.isInteger(placeholders) || placeholders < 0 || placeholders > 200) {
      return null
    }
    // Allow slightly over MAX_DRAFT_CHARS here so enhancer can return `too-long` cleanly.
    const draft = parsed.draft.length > MAX_DRAFT_CHARS * 4 ? parsed.draft.slice(0, MAX_DRAFT_CHARS * 4 + 1) : parsed.draft
    const targetModel = typeof parsed.targetModel === 'string' ? parsed.targetModel.trim().slice(0, 200) : ''
    return {
      type: 'enhance',
      requestId,
      draft,
      placeholders,
      turns: parseTurns(parsed.turns),
      ...(targetModel ? { targetModel } : {})
    }
  }

  return null
}

/** Validates a `source.save` request from the settings panel. */
export function parseSourceSaveInput(raw: unknown): {
  id?: string
  name: string
  kind: SourceKind
  baseUrl: string
  apiKey?: string
} | null {
  if (!isPlainObject(raw)) return null
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 100) : undefined
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 80) : ''
  const kind = typeof raw.kind === 'string' && VALID_SOURCE_KINDS.includes(raw.kind as SourceKind)
    ? (raw.kind as SourceKind)
    : null
  const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim().slice(0, 512) : ''
  if (!name || !kind) return null
  if (Object.hasOwn(raw, 'apiKey') && raw.apiKey !== undefined && typeof raw.apiKey !== 'string') return null
  const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : undefined
  return {
    ...(id ? { id } : {}),
    name,
    kind,
    baseUrl,
    ...(apiKey !== undefined ? { apiKey } : {})
  }
}

export function sanitizeSecretFromText(raw: string, secrets: readonly string[] = []): string {
  let out = raw
  for (const secret of secrets) {
    const clean = secret.trim()
    if (clean.length >= 4) out = out.replaceAll(clean, '[REDACTED]')
  }
  return out
}
