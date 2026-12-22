// Prompt assembly, response parsing, placeholder verification, and fallback orchestration.
// Adapted in part from agy-powertools (MIT, Copyright (c) 2026 WhiteBr1ck and contributors).
import {
  MAX_DRAFT_CHARS,
  type EnhanceRequest,
  type EnhanceResult,
  type ErrorCode,
  type ModelRef,
  type Question,
  type Settings
} from './protocol.ts'
import { t } from './i18n.ts'
import { systemPrompt } from './prompt.ts'
import {
  collectProjectContext,
  formatProjectContext,
  redactSensitiveText,
  shouldIncludeHistory,
  trimConversationTurns
} from './context.ts'
import { ProviderError, type CompletionOutput } from './providers/types.ts'

const REASONING_BLOCK_RE = /<(think|thought)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi
const UNCLOSED_LEADING_REASONING_RE = /^\s*<(?:think|thought)(?:\s[^>]*)?>[\s\S]*$/i
const OUTER_FENCE_RE = /^```[a-zA-Z0-9_-]*[ \t]*\n([\s\S]*?)\n```$/
const LEADING_PREAMBLE_RE = /^(?:(?:here\s+is|below\s+is)\s+(?:the\s+)?(?:enhanced|improved|rewritten|optimized|refined)\s+prompt|(?:enhanced|improved|rewritten|optimized|refined)\s+prompt|以下是?(?:优化|增强|改写)后的(?:提示词|描述|指令)|(?:优化|增强|改写)后的(?:提示词|描述|指令))\s*[:：]?\s*\n+/i
const REFUSAL_RE = /^(?:i\s+(?:cannot|can't|am\s+unable\s+to)\s+(?:help|assist|fulfill|complete|rewrite|enhance|comply|process)|sorry,?\s+i\s+(?:cannot|can't)\b|as\s+an\s+ai\b|抱歉[，,]?\s*我(?:无法|不能)|对不起[，,]?\s*我(?:无法|不能)|作为\s*AI\b)/i
const TRUNCATED_REASONS = new Set(['length', 'max_tokens', 'max_output_tokens', 'incomplete'])
const PLACEHOLDER_RE = /⟦(\d+)⟧/g
const FALLBACK_CODES = new Set<ErrorCode>(['network', 'rate-limit', 'quota', 'timeout', 'empty', 'placeholders', 'unknown'])

export interface EnhancementPayload {
  draft: string
  may_ask: boolean
  max_chars?: number
  answers?: Array<{ question: string; answer: string }>
  project_context?: string
  recent_conversation?: string
  custom_instructions?: string
}

export function encodePayload(payload: EnhancementPayload): string {
  return JSON.stringify(payload).replace(/[<>&]/g, (char) => `\\u00${char.charCodeAt(0).toString(16)}`)
}

export function computeMayAsk(settings: Settings, req: EnhanceRequest): boolean {
  if (!settings.askQuestions || req.level === 'light') return false
  if (req.skipQuestions) return false
  if (req.answers && req.answers.length > 0) return false
  return true
}

/** Keeps short drafts short; a detailed rewrite may take the room it needs. */
export function maxChars({ level, draft, answers = [] }: EnhanceRequest): number | undefined {
  if (level === 'light') return Math.max(draft.length + 20, Math.round(draft.length * 1.2))
  if (level === 'medium') return Math.max(draft.length + 80, draft.length * 2) + answers.reduce((sum, { answer }) => sum + answer.length, 0)
}

export function buildEnhancementPayload(options: {
  req: EnhanceRequest
  settings: Settings
  projectContext: string
  extraSecrets?: readonly string[]
}): EnhancementPayload {
  const extraSecrets = options.extraSecrets ?? []
  const payload: EnhancementPayload = {
    draft: redactSensitiveText(options.req.draft, extraSecrets),
    may_ask: computeMayAsk(options.settings, options.req),
    max_chars: maxChars(options.req)
  }
  if (options.req.answers && options.req.answers.length > 0) {
    payload.answers = options.req.answers.map((item) => ({
      question: redactSensitiveText(item.question, extraSecrets),
      answer: redactSensitiveText(item.answer, extraSecrets)
    }))
  }
  if (options.projectContext.trim()) {
    payload.project_context = options.projectContext.trim()
  }
  if (shouldIncludeHistory(options.settings.history, options.req.draft, options.req.turns)) {
    const summary = trimConversationTurns(options.req.turns, {
      maxTurns: options.settings.historyTurns,
      maxChars: options.settings.historyMaxChars,
      includeCode: options.settings.historyCode,
      extraSecrets
    })
    if (summary) payload.recent_conversation = summary
  }
  const instructions = options.settings.instructions.trim()
  if (instructions) {
    payload.custom_instructions = redactSensitiveText(instructions.slice(0, 1000), extraSecrets)
  }
  return payload
}

/** Verifies that placeholders ⟦1⟧..⟦N⟧ each appear exactly once and no unknown placeholder was invented. */
export function validatePlaceholders(text: string, expectedCount: number): boolean {
  if (expectedCount <= 0) return true
  const counts = new Map<number, number>()
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    const index = Number(match[1])
    if (!Number.isInteger(index) || index < 1 || index > expectedCount) return false
    counts.set(index, (counts.get(index) ?? 0) + 1)
  }
  for (let i = 1; i <= expectedCount; i++) {
    if (counts.get(i) !== 1) return false
  }
  return true
}

function stripReasoning(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(REASONING_BLOCK_RE, '')
    .replace(UNCLOSED_LEADING_REASONING_RE, '')
    .trim()
}

function cleanPlainPrompt(raw: string, originalDraft: string): string {
  let out = raw.replace(LEADING_PREAMBLE_RE, '').trim()
  const draftWasFenced = /^```[\s\S]*```$/.test(originalDraft.trim())
  if (!draftWasFenced) {
    const match = OUTER_FENCE_RE.exec(out)
    if (match && !match[1].includes('```')) out = match[1].trim()
  }
  return out
}

function isRefusal(text: string): boolean {
  const firstLine = text.split('\n')[0]?.trim() ?? ''
  if (!firstLine) return false
  return text.length <= 400 && REFUSAL_RE.test(firstLine)
}

function extractJsonObject(stripped: string): Record<string, unknown> | null {
  const unfenced = OUTER_FENCE_RE.exec(stripped)?.[1]?.trim() ?? stripped
  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const value = JSON.parse(candidate)
      return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }
  if (unfenced.startsWith('{')) {
    const direct = tryParse(unfenced)
    if (direct) return direct
  }
  const start = unfenced.indexOf('{')
  const end = unfenced.lastIndexOf('}')
  if (start >= 0 && end > start) {
    const slice = unfenced.slice(start, end + 1)
    if (/"status"\s*:/.test(slice)) return tryParse(slice)
  }
  return null
}

function parseQuestions(raw: unknown): Question[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null
  const out: Question[] = []
  for (const item of raw.slice(0, 3)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const question = typeof rec.question === 'string' ? rec.question.trim() : ''
    if (!question || !Array.isArray(rec.options)) continue
    const seen = new Set<string>()
    const options: string[] = []
    for (const opt of rec.options) {
      if (typeof opt !== 'string') continue
      const clean = opt.trim()
      if (!clean || seen.has(clean)) continue
      seen.add(clean)
      options.push(clean)
      if (options.length >= 4) break
    }
    if (options.length >= 2) out.push({ question, options })
  }
  return out.length > 0 ? out : null
}

export function isTruncatedFinishReason(reason: string): boolean {
  return TRUNCATED_REASONS.has(reason.trim().toLowerCase())
}

export function parseEnhancementResponse(options: {
  rawText: string
  finishReason?: string
  originalDraft: string
  placeholders: number
  mayAsk: boolean
  model: ModelRef
  tokens: number | null
  usedFallback: boolean
}): EnhanceResult {
  if (options.finishReason && isTruncatedFinishReason(options.finishReason)) {
    return {
      status: 'error',
      code: 'truncated',
      message: t('模型输出被截断了，请缩短草稿或调低思考强度后重试。', 'The answer was cut off. Shorten the draft or lower the reasoning effort, then try again.')
    }
  }

  const stripped = stripReasoning(options.rawText)
  if (!stripped) {
    return { status: 'error', code: 'empty', message: t('模型返回了空内容，请重试或换一个模型。', 'The model returned nothing. Try again or pick another model.') }
  }

  const parsed = extractJsonObject(stripped)
  if (parsed && (parsed.status === 'ok' || parsed.status === 'ask')) {
    if (parsed.status === 'ask') {
      if (!options.mayAsk) {
        return { status: 'error', code: 'empty', message: t('模型没有按要求直接改写，请重试。', 'The model asked again instead of rewriting. Try again.') }
      }
      const questions = parseQuestions(parsed.questions)
      if (!questions) {
        return { status: 'error', code: 'empty', message: t('模型返回了无效的追问格式，请重试。', 'The model’s questions could not be read. Try again.') }
      }
      return { status: 'ask', questions }
    }
    const prompt = typeof parsed.prompt === 'string' ? cleanPlainPrompt(parsed.prompt, options.originalDraft) : ''
    if (!prompt) {
      return { status: 'error', code: 'empty', message: t('模型返回了空提示词，请重试。', 'The model returned an empty prompt. Try again.') }
    }
    if (isRefusal(prompt)) {
      return { status: 'error', code: 'refused', message: t('模型拒绝了这次改写，请换一个说法或模型。', 'The model refused this rewrite. Rephrase the draft or pick another model.') }
    }
    if (!validatePlaceholders(prompt, options.placeholders)) {
      return { status: 'error', code: 'placeholders', message: t('改写结果丢失或重复了图片/引用占位符，原草稿未改动。', 'The rewrite lost or repeated an image or reference. Your draft is unchanged.') }
    }
    return { status: 'ok', prompt, model: options.model, tokens: options.tokens, usedFallback: options.usedFallback }
  }

  // Fallback for models that answered with plain text instead of JSON.
  const trimmedPlain = cleanPlainPrompt(stripped, options.originalDraft)
  if (!trimmedPlain) {
    return { status: 'error', code: 'empty', message: t('模型返回了空内容，请重试。', 'The model returned nothing. Try again.') }
  }
  if (isRefusal(trimmedPlain)) {
    return { status: 'error', code: 'refused', message: t('模型拒绝了这次改写，请换一个说法或模型。', 'The model refused this rewrite. Rephrase the draft or pick another model.') }
  }
  if (trimmedPlain.startsWith('{') && /"status"\s*:/.test(trimmedPlain)) {
    return { status: 'error', code: 'truncated', message: t('模型回复格式不完整（可能被截断），请重试。', 'The answer looks incomplete, probably cut off. Try again.') }
  }
  if (!validatePlaceholders(trimmedPlain, options.placeholders)) {
    return { status: 'error', code: 'placeholders', message: t('改写结果丢失或重复了图片/引用占位符，原草稿未改动。', 'The rewrite lost or repeated an image or reference. Your draft is unchanged.') }
  }
  return {
    status: 'ok',
    prompt: trimmedPlain,
    model: options.model,
    tokens: options.tokens,
    usedFallback: options.usedFallback
  }
}

export type CallModelFn = (
  ref: ModelRef,
  input: { system: string; prompt: string; effort: Settings['effort']; signal?: AbortSignal }
) => Promise<CompletionOutput>

export async function enhanceDraft(options: {
  req: EnhanceRequest
  settings: Settings
  workspacePath: string
  extraSecrets?: readonly string[]
  callModel: CallModelFn
  signal?: AbortSignal
}): Promise<EnhanceResult> {
  const { req, settings } = options
  if (options.signal?.aborted) {
    return { status: 'error', code: 'cancelled', message: t('已取消增强。', 'Cancelled.') }
  }
  if (!req.draft.trim()) {
    return { status: 'error', code: 'empty', message: t('草稿是空的，先输入一些内容吧。', 'The draft is empty. Write something first.') }
  }
  if (req.draft.length > MAX_DRAFT_CHARS) {
    return {
      status: 'error',
      code: 'too-long',
      message: t(`草稿超过 ${MAX_DRAFT_CHARS} 字上限，请缩短后再增强。`, `The draft is over ${MAX_DRAFT_CHARS} characters. Shorten it and try again.`)
    }
  }
  if (!settings.primary) {
    return { status: 'error', code: 'no-model', message: t('还没有选择模型，请先在设置面板中配置。', 'No model is selected. Pick one in the settings panel.') }
  }

  let projectContext = ''
  // Tidying the wording needs no project facts.
  if (req.level !== 'light' && (settings.projectContext || settings.globalRules)) {
    const bundle = await collectProjectContext({
      workspacePath: options.workspacePath,
      includeProject: settings.projectContext,
      includeGlobalRules: settings.globalRules,
      extraSecrets: options.extraSecrets,
      signal: options.signal
    })
    projectContext = formatProjectContext(bundle, options.extraSecrets)
  }

  if (options.signal?.aborted) {
    return { status: 'error', code: 'cancelled', message: t('已取消增强。', 'Cancelled.') }
  }

  const mayAsk = computeMayAsk(settings, req)
  const payload = buildEnhancementPayload({
    req,
    settings,
    projectContext,
    extraSecrets: options.extraSecrets
  })
  const prompt = encodePayload(payload)

  const candidates: Array<{ ref: ModelRef; usedFallback: boolean }> = [{ ref: settings.primary, usedFallback: false }]
  if (
    settings.fallback
    && (settings.fallback.sourceId !== settings.primary.sourceId || settings.fallback.model !== settings.primary.model)
  ) {
    candidates.push({ ref: settings.fallback, usedFallback: true })
  }

  let lastError: EnhanceResult | null = null
  // Set after the first answer that lost or repeated a ⟦n⟧ marker: that model gets one more try.
  let reminder = ''
  for (let i = 0; i < candidates.length; i++) {
    const { ref, usedFallback } = candidates[i]
    const hasNext = i + 1 < candidates.length
    try {
      const output = await options.callModel(ref, {
        system: systemPrompt(req.level) + reminder,
        prompt,
        effort: settings.effort,
        signal: options.signal
      })
      if (options.signal?.aborted) {
        return { status: 'error', code: 'cancelled', message: t('已取消增强。', 'Cancelled.') }
      }
      const parsed = parseEnhancementResponse({
        rawText: output.text,
        finishReason: output.finishReason,
        originalDraft: req.draft,
        placeholders: req.placeholders,
        mayAsk,
        model: ref,
        tokens: output.tokens,
        usedFallback
      })
      if (parsed.status === 'error' && parsed.code === 'placeholders' && !reminder) {
        const markers = Array.from({ length: req.placeholders }, (_, n) => `⟦${n + 1}⟧`).join('、')
        reminder = `\n\n【上一次的错误】改写结果里的标记不对。${markers ? `${markers} 必须各出现且只出现一次` : '不要使用 ⟦ ⟧ 标记'}，不要多也不要少。`
        i--
        continue
      }
      if (parsed.status === 'error' && hasNext && FALLBACK_CODES.has(parsed.code)) {
        lastError = parsed
        continue
      }
      return parsed
    } catch (err) {
      if (options.signal?.aborted) {
        return { status: 'error', code: 'cancelled', message: t('已取消增强。', 'Cancelled.') }
      }
      const pe = err instanceof ProviderError
        ? err
        : new ProviderError('unknown', t('调用模型失败，请稍后重试。', 'The model call failed. Try again later.'))
      const result: EnhanceResult = { status: 'error', code: pe.code, message: pe.message }
      if (hasNext && FALLBACK_CODES.has(pe.code)) {
        lastError = result
        continue
      }
      return result
    }
  }

  return lastError ?? { status: 'error', code: 'unknown', message: t('调用模型失败，请稍后重试。', 'The model call failed. Try again later.') }
}
