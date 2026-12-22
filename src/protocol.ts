// The one contract shared by the worker (src/), the injected page script (page/) and the settings panel.

// ---------------------------------------------------------------- settings and model sources

/** `openai` covers every OpenAI-compatible endpoint: Magpie, relays, free APIs. */
export type SourceKind = 'openai' | 'anthropic' | 'gemini' | 'cli-claude' | 'cli-codex' | 'cli-agy'

export interface Source {
  /** `magpie`, `claude`, `codex` and `agy` are built in; the person's own sources get a random id. */
  id: string
  name: string
  kind: SourceKind
  /** HTTP kinds only, for example `https://api.example.com/v1`. */
  baseUrl?: string
  builtIn: boolean
  /** The key itself lives in `orca.secrets` under `key:<id>` and never leaves the worker. */
  hasKey: boolean
  /** Built-in sources: whether it was found on this computer. */
  available: boolean
  /** Adds more than ten thousand tokens of its own to every call (Codex, Antigravity). */
  costly: boolean
}

export interface ModelRef {
  sourceId: string
  model: string
}

export type Effort = '' | 'low' | 'medium' | 'high'

/** How much a rewrite may add: tidy the wording, fill the gaps, or write a full request. */
export type Level = 'light' | 'medium' | 'detailed'
export const LEVELS: readonly Level[] = ['light', 'medium', 'detailed']

/** Kept in `orca.storage` under `settings`; missing or invalid fields fall back to the defaults. */
export interface Settings {
  primary: ModelRef | null
  fallback: ModelRef | null
  effort: Effort
  /** `ask` shows the three levels in a popup before each rewrite. */
  level: 'ask' | Level
  projectContext: boolean
  history: 'off' | 'auto' | 'always'
  historyTurns: number // 1–20
  historyMaxChars: number // 1000–64000
  historyCode: boolean
  globalRules: boolean
  askQuestions: boolean
  instructions: string // at most 1000 characters
  hotkey: string // '' turns the shortcut off
}

export const DEFAULT_SETTINGS: Settings = {
  primary: { sourceId: 'claude', model: 'haiku' },
  fallback: null,
  effort: 'low',
  level: 'ask',
  projectContext: true,
  history: 'auto',
  historyTurns: 6,
  historyMaxChars: 8000,
  historyCode: true,
  globalRules: false,
  askQuestions: true,
  instructions: '',
  hotkey: 'Alt+Shift+E'
}

export const MAX_DRAFT_CHARS = 8000

// ---------------------------------------------------------------- one enhancement

export interface Turn {
  role: 'user' | 'assistant'
  text: string
}

export interface Question {
  question: string
  options: string[] // 2–4
}

export interface Answer {
  question: string
  answer: string // '' when the person skipped it
}

export interface EnhanceRequest {
  requestId: string
  level: Level
  /** The draft, with images and references replaced by ⟦1⟧, ⟦2⟧, … */
  draft: string
  placeholders: number
  /** Oldest first, text only; the worker trims it to the settings. */
  turns: Turn[]
  answers?: Answer[]
  /** The person pressed "skip": rewrite without asking. */
  skipQuestions?: boolean
}

export type ErrorCode =
  | 'no-model' | 'auth' | 'quota' | 'rate-limit' | 'network' | 'timeout'
  | 'empty' | 'refused' | 'truncated' | 'placeholders' | 'too-long' | 'cancelled' | 'unknown'

export type EnhanceResult =
  | { status: 'ok'; prompt: string; model: ModelRef; tokens: number | null; usedFallback: boolean }
  | { status: 'ask'; questions: Question[] }
  /** `message` is a finished sentence in the interface language that says what to do next. */
  | { status: 'error'; code: ErrorCode; message: string }

// ---------------------------------------------------------------- page <-> worker

/** `Runtime.addBinding` name: the page calls it with one JSON-encoded PageMessage. */
export const BINDING = '__promptBoosterSend'
/** Set before the script runs: the text of page/booster.css. */
export const CSS_GLOBAL = '__promptBoosterCss'
/** The page script's handle: `{ receive(message: WorkerMessage): void; dispose(): void }`. */
export const PAGE_GLOBAL = '__promptBooster'

export interface ModelOption extends ModelRef {
  label: string
  group: string // source name
  costly: boolean
}

export type PageMessage =
  /** `locale` is Orca's language, from the page's `lang`. */
  | { type: 'ready'; locale?: string }
  | ({ type: 'enhance' } & EnhanceRequest)
  | { type: 'cancel'; requestId: string }
  /** From the small menu beside the button. */
  | { type: 'set'; settings: Partial<Pick<Settings, 'primary' | 'level' | 'history' | 'historyTurns'>> }

export type WorkerMessage =
  | { type: 'config'; settings: Settings; models: ModelOption[] }
  | { type: 'result'; requestId: string; result: EnhanceResult }

// ---------------------------------------------------------------- panel <-> worker

export interface PanelState {
  settings: Settings
  sources: Source[]
  /** `no-port`: Orca was not started with --remote-debugging-port. */
  connection: 'connected' | 'connecting' | 'no-port'
}

declare module 'orca' {
  interface PluginRequests {
    /** `locale` is Orca's language; the worker has no other way to learn it. */
    'state.get': { input: { locale?: string }; output: PanelState }
    'settings.set': { input: Partial<Settings>; output: Settings }
    /** Without `id` a new source is created. `apiKey: ''` removes the key; leaving it out keeps it. */
    'source.save': { input: { id?: string; name: string; kind: SourceKind; baseUrl: string; apiKey?: string }; output: Source }
    'source.remove': { input: { id: string }; output: { ok: true } }
    /** `error` is a finished sentence; the person can still type a model name. */
    'source.models': { input: { id: string }; output: { models: string[]; error?: string } }
    'source.test': { input: ModelRef; output: { ok: boolean; ms: number; message: string } }
  }
  interface PluginPanelEvents {
    'state.changed': PanelState
  }
}
