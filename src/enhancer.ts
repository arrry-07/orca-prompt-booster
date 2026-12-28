// Prompt assembly, response parsing, placeholder verification, and fallback orchestration.
// Aligned with agy-powertools (MIT, Copyright (c) 2026 WhiteBr1ck and contributors).
import {
  MAX_DRAFT_CHARS,
  type EnhanceRequest,
  type EnhanceResult,
  type ErrorCode,
  type ModelMatchInfo,
  type ModelRef,
  type Settings
} from './protocol.ts'
import { t } from './i18n.ts'
import { resolveTargetModelProfile, selectProfileRulesForDraft } from './model-profiles.ts'
import { systemPrompt } from './prompt.ts'
import {
  MAX_GLOBAL_RULES_CHARS,
  MAX_PROJECT_RULES_CHARS,
  MAX_WORKSPACE_CONTEXT_CHARS,
  cleanField,
  collectProjectContext,
  formatRules,
  formatWorkspaceContext,
  trimConversationTurns,
  type ProjectContextBundle
} from './context.ts'
import { MAX_INSTRUCTIONS_CHARS } from './settings.ts'
import { createTimeoutSignal, ProviderError, type CompletionOutput } from './providers/types.ts'

export const MAX_ENHANCE_INPUT_BYTES = 320_000
export const MAX_ENHANCE_TIMEOUT_MS = 120_000
export const ENHANCE_TEMPERATURE = 0.25

const REASONING_BLOCK_RE = /<(think|thought)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi
const UNCLOSED_LEADING_REASONING_RE = /^\s*<(?:think|thought)(?:\s[^>]*)?>[\s\S]*$/i
const OUTER_FENCE_RE = /^```[a-zA-Z0-9_-]*[ \t]*\n([\s\S]*?)\n```$/
const LEADING_PREAMBLE_RE = /^(?:(?:here\s+is|below\s+is)\s+(?:the\s+)?(?:enhanced|improved|rewritten|optimized|refined)\s+prompt|(?:enhanced|improved|rewritten|optimized|refined)\s+prompt|以下是?(?:优化|增强|改写)后的(?:提示词|描述|指令)|(?:优化|增强|改写)后的(?:提示词|描述|指令))\s*[:：]?\s*\n+/i
const REFUSAL_ONLY_RE = /^(?:i\s+(?:cannot|can't|am\s+unable)\s+.*|sorry,?\s+i\s+(?:cannot|can't)\b.*|as\s+an\s+ai\b.*|抱歉[，,]?\s*我(?:无法|不能).*|对不起[，,]?\s*我(?:无法|不能).*|作为\s*AI.*)$/i
const TRUNCATED_REASONS = new Set(['length', 'max_tokens', 'max_output_tokens', 'incomplete'])
const PLACEHOLDER_RE = /⟦(\d+)⟧/g
const FALLBACK_CODES = new Set<ErrorCode>(['network', 'rate-limit', 'quota', 'timeout', 'empty', 'placeholders', 'unknown'])
const STRUCTURED_HEADING_RE = /^\s*#{1,3}\s*(?:\d+\.\s*)?(?:目标|范围|入口|约束|完成标准|验收|背景|输出要求|任务|禁止事项|(?:Goal|Context|Constraints|Done When|Verification|Scope|Task)\b)/gim
const STRUCTURED_XML_RE = /<(?:提示词|task|constraints|goal)\b[^>]*>/i
const REVISION_WORD_RE = /等等[，,。！\s]|等一下[，,]|(?:^|[，,。！ ])(?:不对|改口|换成|算了)|改成.{1,28}改成|\b(?:actually|on second thought|scratch that)\b/i
const WRITE_PROMPT_REQ_RE = /(?:写|生成|拟|出|改|优化|润色)(?:[^，。！？\n]{0,16})(?:提示词|prompt)|\b(?:write|draft|create|optimize)\b.{0,24}\bprompt\b/i
const REFERENTIAL_DRAFT_RE = /(?:继续|接着|刚才|上面|上述|前面|之前|上次|原样|照旧|这个|那个|这处|那处|该问题|该报错|当前改动|\b(?:continue|previous|above|earlier|as discussed|that bug|this error|this issue)\b)/i
const CODEX_HOST_RUNTIME_GUARDRAIL_RE = /,\s*Codex\s*$/i

export interface DraftClassification {
  shortClear: boolean
  referentialShort: boolean
  alreadyStructured: boolean
  explicitPromptRequest: boolean
}

export function classifyDraftForBooster(draft: string): DraftClassification {
  const trimmed = draft.trim()
  const explicitPromptRequest = WRITE_PROMPT_REQ_RE.test(trimmed)
  const headingMatches = trimmed.match(STRUCTURED_HEADING_RE) ?? []
  const alreadyStructured = headingMatches.length >= 2 || STRUCTURED_XML_RE.test(trimmed)
  const clauses = trimmed.split(/[,，；;。\n！？!?]+/).map((s) => s.trim()).filter(Boolean)
  const isShortSimple = !alreadyStructured
    && !explicitPromptRequest
    && trimmed.length > 0
    && trimmed.length < 80
    && clauses.length <= 2
    && !REVISION_WORD_RE.test(trimmed)
  const referentialShort = isShortSimple && REFERENTIAL_DRAFT_RE.test(trimmed)
  const shortClear = isShortSimple && !referentialShort
  return { shortClear, referentialShort, alreadyStructured, explicitPromptRequest }
}

export interface EnhancementPayload {
  user_draft: string
  custom_rewrite_instructions?: string
  workspace_context?: string
  project_rules?: string
  user_global_rules?: string
  recent_conversation?: string
}

export function encodePayload(payload: EnhancementPayload | string): string {
  return JSON.stringify(payload).replace(/[<>&]/g, (char) => `\\u00${char.charCodeAt(0).toString(16)}`)
}

export function buildEnhancementMessages(options: {
  req: EnhanceRequest
  settings: Settings
  contextBundle?: ProjectContextBundle | null
  extraSecrets?: readonly string[]
  fallbackLanguage?: string
}): { system: string; payload: EnhancementPayload; prompt: string; match: ModelMatchInfo } {
  const extraSecrets = options.extraSecrets ?? []
  const { profile: targetModelProfile, info: match } = resolveTargetModelProfile({
    targetModel: options.req.targetModel,
    draft: options.req.draft,
    targetAdaptation: options.settings.targetAdaptation,
    unmatchedFallback: options.settings.unmatchedFallback,
    profilesPath: options.settings.profilesPath
  })
  const draftClass = classifyDraftForBooster(options.req.draft)
  // Deduplicate runtime guardrail ONLY on Codex (where model_profile_hook.py injects it);
  // Antigravity and forced profiles honor the user's appendModelConstraints setting.
  const hasHostRuntimeGuardrail = match.reason === 'detected-model'
    && !draftClass.explicitPromptRequest
    && CODEX_HOST_RUNTIME_GUARDRAIL_RE.test(options.req.targetModel ?? '')
  const effectiveIntensity = (draftClass.shortClear || draftClass.alreadyStructured)
    ? 'light'
    : options.settings.rewriteIntensity
  const effectiveDetail = draftClass.shortClear ? 'concise' : options.settings.outputDetail
  const effectivePreserveFormat = (draftClass.shortClear || draftClass.alreadyStructured)
    ? true
    : options.settings.preserveFormat
  const effectiveAppendConstraints = (
    draftClass.shortClear
    || draftClass.alreadyStructured
    || hasHostRuntimeGuardrail
  )
    ? false
    : options.settings.appendModelConstraints

  const system = systemPrompt({
    placeholders: options.req.placeholders,
    fallbackLanguage: options.fallbackLanguage,
    targetModelProfile: targetModelProfile ? selectProfileRulesForDraft(targetModelProfile, options.req.draft) : null,
    rewriteIntensity: effectiveIntensity,
    outputDetail: effectiveDetail,
    preserveFormat: effectivePreserveFormat,
    appendModelConstraints: effectiveAppendConstraints,
    alreadyStructured: draftClass.alreadyStructured,
    shortClear: draftClass.shortClear
  })
  const fields: Record<string, string> = {}
  const budget = MAX_ENHANCE_INPUT_BYTES - Buffer.byteLength(system)

  function addField(name: keyof EnhancementPayload, text: string, { maxFieldBytes = budget, keepTail = false } = {}): void {
    if (!text && name !== 'user_draft') return
    const fits = (value: string): boolean =>
      Buffer.byteLength(encodePayload({ ...fields, [name]: value } as unknown as EnhancementPayload)) <= budget
      && Buffer.byteLength(encodePayload(value)) - 2 <= maxFieldBytes
    if (fits(text)) {
      fields[name] = text
      return
    }
    const chars = Array.from(text)
    let low = 0
    let high = chars.length
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      const probe = keepTail
        ? `...${chars.slice(-middle).join('').trimStart()}`
        : `${chars.slice(0, middle).join('').trimEnd()}...`
      if (fits(probe)) low = middle
      else high = middle - 1
    }
    if (low) {
      const value = keepTail
        ? `...${chars.slice(-low).join('').trimStart()}`
        : `${chars.slice(0, low).join('').trimEnd()}...`
      if (fits(value)) fields[name] = value
    }
  }

  addField('user_draft', cleanField(options.req.draft, MAX_DRAFT_CHARS, extraSecrets), { maxFieldBytes: MAX_DRAFT_CHARS * 4 })
  addField('custom_rewrite_instructions', cleanField(options.settings.instructions, MAX_INSTRUCTIONS_CHARS, extraSecrets), { maxFieldBytes: MAX_INSTRUCTIONS_CHARS * 4 })
  const skipAmbientContext = draftClass.shortClear || draftClass.alreadyStructured
  if (!skipAmbientContext && options.settings.projectContext && options.contextBundle) {
    addField('workspace_context', formatWorkspaceContext(options.contextBundle, extraSecrets), { maxFieldBytes: MAX_WORKSPACE_CONTEXT_CHARS * 4 })
    addField('project_rules', formatRules(options.contextBundle.projectRules, MAX_PROJECT_RULES_CHARS, extraSecrets), { maxFieldBytes: MAX_PROJECT_RULES_CHARS * 4 })
  }
  if (!skipAmbientContext && options.settings.globalRules && options.contextBundle) {
    addField('user_global_rules', formatRules(options.contextBundle.globalRules, MAX_GLOBAL_RULES_CHARS, extraSecrets), { maxFieldBytes: MAX_GLOBAL_RULES_CHARS * 4 })
  }
  const keepRecentConversation = !draftClass.alreadyStructured
    && options.settings.projectContext
    && options.settings.history
    && (draftClass.referentialShort || !draftClass.shortClear || options.req.turns.length > 0)
  if (keepRecentConversation) {
    const summary = trimConversationTurns(options.req.turns, {
      maxTurns: options.settings.historyTurns,
      maxChars: options.settings.historyMaxChars,
      includeCode: options.settings.historyCode,
      extraSecrets
    })
    // Preserve the tail (newest conversation turns) if serialized UTF-8 escaping hits the total budget.
    addField('recent_conversation', summary, { keepTail: true })
  }

  const payload = fields as unknown as EnhancementPayload
  return { system, payload, prompt: encodePayload(payload), match }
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
  if (!text) return false
  if (!text.includes('\n')) return REFUSAL_ONLY_RE.test(text)
  const firstLine = text.split('\n')[0]?.trim() ?? ''
  return text.length <= 400 && Boolean(firstLine) && REFUSAL_ONLY_RE.test(firstLine)
}

export function isTruncatedFinishReason(reason: string): boolean {
  return TRUNCATED_REASONS.has(reason.trim().toLowerCase())
}

export function parseEnhancementResponse(options: {
  rawText: string
  finishReason?: string
  originalDraft: string
  placeholders: number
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

  const prompt = cleanPlainPrompt(stripped, options.originalDraft)
  if (!prompt) {
    return { status: 'error', code: 'empty', message: t('模型返回了空内容，请重试或换一个模型。', 'The model returned nothing. Try again or pick another model.') }
  }
  if (isRefusal(prompt)) {
    return { status: 'error', code: 'refused', message: t('模型拒绝了这次改写，请换一个说法或模型。', 'The model refused this rewrite. Rephrase the draft or pick another model.') }
  }
  if (!validatePlaceholders(prompt, options.placeholders)) {
    return { status: 'error', code: 'placeholders', message: t('改写结果丢失或重复了图片/引用占位符，原草稿未改动。', 'The rewrite lost or repeated an image or reference. Your draft is unchanged.') }
  }
  return {
    status: 'ok',
    prompt,
    model: options.model,
    tokens: options.tokens,
    usedFallback: options.usedFallback
  }
}

export type CallModelFn = (
  ref: ModelRef,
  input: { system: string; prompt: string; effort: Settings['effort']; temperature?: number; signal?: AbortSignal }
) => Promise<CompletionOutput>

export async function enhanceDraft(options: {
  req: EnhanceRequest
  settings: Settings
  workspacePath: string
  extraSecrets?: readonly string[]
  fallbackLanguage?: string
  callModel: CallModelFn
  signal?: AbortSignal
  timeoutMs?: number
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

  const deadline = createTimeoutSignal(options.signal, options.timeoutMs ?? MAX_ENHANCE_TIMEOUT_MS)
  const timeoutResult = (): EnhanceResult => ({
    status: 'error',
    code: 'timeout',
    message: t('请求超时，请稍后重试或换一个更快的模型。', 'The request timed out. Try again later or pick a faster model.')
  })

  try {
    const preClass = classifyDraftForBooster(req.draft)
    let contextBundle: ProjectContextBundle | null = null
    if (!(preClass.shortClear || preClass.alreadyStructured) && (settings.projectContext || settings.globalRules)) {
      contextBundle = await collectProjectContext({
        workspacePath: options.workspacePath,
        includeProject: settings.projectContext,
        includeGlobalRules: settings.globalRules,
        extraSecrets: options.extraSecrets,
        signal: deadline.signal
      })
    }

    if (options.signal?.aborted) {
      return { status: 'error', code: 'cancelled', message: t('已取消增强。', 'Cancelled.') }
    }
    if (deadline.isTimeout()) return timeoutResult()

    const { system, prompt, match } = buildEnhancementMessages({
      req,
      settings,
      contextBundle,
      extraSecrets: options.extraSecrets,
      fallbackLanguage: options.fallbackLanguage
    })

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
      if (options.signal?.aborted) {
        return { status: 'error', code: 'cancelled', message: t('已取消增强。', 'Cancelled.') }
      }
      if (deadline.isTimeout()) return timeoutResult()

      const { ref, usedFallback } = candidates[i]
      const hasNext = i + 1 < candidates.length
      try {
        const output = await options.callModel(ref, {
          system: system + reminder,
          prompt,
          effort: settings.effort,
          temperature: ENHANCE_TEMPERATURE,
          signal: deadline.signal
        })
        if (options.signal?.aborted) {
          return { status: 'error', code: 'cancelled', message: t('已取消增强。', 'Cancelled.') }
        }
        if (deadline.isTimeout()) return timeoutResult()

        const parsed = parseEnhancementResponse({
          rawText: output.text,
          finishReason: output.finishReason,
          originalDraft: req.draft,
          placeholders: req.placeholders,
          model: ref,
          tokens: output.tokens,
          usedFallback
        })
        if (parsed.status === 'error' && parsed.code === 'placeholders' && !reminder) {
          const markers = Array.from({ length: req.placeholders }, (_, n) => `⟦${n + 1}⟧`).join(', ')
          reminder = `\n\n[Previous attempt error] Placeholder tokens were missing or duplicated. Every placeholder (${markers}) must appear verbatim and exactly once.`
          i--
          continue
        }
        if (parsed.status === 'error' && hasNext && FALLBACK_CODES.has(parsed.code)) {
          lastError = parsed
          reminder = ''
          continue
        }
        return parsed.status === 'ok' ? { ...parsed, match } : parsed
      } catch (err) {
        if (options.signal?.aborted) {
          return { status: 'error', code: 'cancelled', message: t('已取消增强。', 'Cancelled.') }
        }
        if (deadline.isTimeout()) return timeoutResult()

        const pe = err instanceof ProviderError
          ? err
          : new ProviderError('unknown', t('调用模型失败，请稍后重试。', 'The model call failed. Try again later.'))
        const result: EnhanceResult = { status: 'error', code: pe.code, message: pe.message }
        if (hasNext && FALLBACK_CODES.has(pe.code)) {
          lastError = result
          reminder = ''
          continue
        }
        return result
      }
    }

    return lastError ?? { status: 'error', code: 'unknown', message: t('调用模型失败，请稍后重试。', 'The model call failed. Try again later.') }
  } finally {
    deadline.cleanup()
  }
}
