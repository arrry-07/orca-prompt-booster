import { t } from '../i18n.ts'
import type { Effort, ErrorCode, SourceKind } from '../protocol.ts'

export const HTTP_TIMEOUT_MS = 45_000
export const CLI_TIMEOUT_MS = 90_000
export const LIST_MODELS_TIMEOUT_MS = 15_000
export const TEST_TIMEOUT_MS = 20_000
export const MAGPIE_DEFAULT_URL = 'http://127.0.0.1:3425/v1'
export const MAGPIE_PROBE_TIMEOUT_MS = 1500

export class ProviderError extends Error {
  readonly code: ErrorCode
  readonly status?: number

  constructor(code: ErrorCode, message: string, status?: number) {
    super(message)
    this.name = 'ProviderError'
    this.code = code
    if (status !== undefined) this.status = status
  }
}

export interface CompletionInput {
  system: string
  prompt: string
  model: string
  effort: Effort
  temperature?: number
  signal?: AbortSignal
  timeoutMs?: number
}

export interface CompletionOutput {
  text: string
  finishReason: string
  tokens: number | null
}

export interface ResolvedSource {
  id: string
  name: string
  kind: SourceKind
  baseUrl?: string
  apiKey?: string
  builtIn: boolean
  costly: boolean
}

export interface ListModelsOutput {
  models: string[]
  error?: string
}

export function sanitizeProviderText(raw: string, apiKey = ''): string {
  let msg = raw.replace(/[\r\n]+/g, ' ').trim()
  const key = apiKey.trim()
  if (key.length >= 4) msg = msg.replaceAll(key, '[REDACTED]')
  msg = msg.replace(/sk-[A-Za-z0-9_-]{16,}/g, '[REDACTED_SECRET]')
  return msg.slice(0, 260)
}

/** A gateway answers 403 or 404 for a model that is merely switched off; that is not a login problem. */
export function modelUnavailable(text: string): boolean {
  return /\bmodel\b.{0,80}\b(is not|not (found|supported|available|exist)|does not exist|unsupported)/i.test(text)
}

export const modelUnavailableMessage = () =>
  t('这个模型现在用不了，请换一个；如果它走 Magpie，先在 Magpie 里勾选它。', 'This model is not available now. Pick another one; if it comes from Magpie, turn it on in Magpie first.')

export function classifyHttpStatus(status: number, rawMessage: string): { code: ErrorCode; message: string } {
  if (modelUnavailable(rawMessage)) return { code: 'unknown', message: modelUnavailableMessage() }
  const lower = rawMessage.toLowerCase()
  if (status === 401 || status === 403 || /invalid[_ ]?api[_ ]?key|unauthorized|forbidden|authentication/i.test(lower)) {
    return { code: 'auth', message: t('API 密钥无效或没有权限，请检查模型来源设置。', 'The API key is wrong or lacks permission. Check the model source.') }
  }
  if (status === 402 || /insufficient[_ ]?(?:quota|balance|credit|funds)|billing|quota exceeded|额度不足|余额不足/i.test(lower)) {
    return { code: 'quota', message: t('当前模型额度或余额不足，请检查账户或切换模型。', 'This model is out of quota or credit. Check the account or switch models.') }
  }
  if (status === 429 || /rate[_ ]?limit|too many requests|限流/i.test(lower)) {
    return { code: 'rate-limit', message: t('请求过于频繁被限流，请稍后再试或切换备用模型。', 'Too many requests. Try again later or switch to the fallback model.') }
  }
  if (status === 404) {
    return { code: 'unknown', message: t('接口地址或模型名不存在（HTTP 404），请核对设置。', 'The base URL or model name was not found (HTTP 404). Check the settings.') }
  }
  if (status >= 500) {
    return { code: 'network', message: t(`服务端暂时不可用（HTTP ${status}），请稍后重试。`, `The server is unavailable for now (HTTP ${status}). Try again later.`) }
  }
  return {
    code: 'unknown',
    message: rawMessage ? t(`请求失败（HTTP ${status}）：${rawMessage}`, `The request failed (HTTP ${status}): ${rawMessage}`) : t(`请求失败（HTTP ${status}）。`, `The request failed (HTTP ${status}).`)
  }
}

export function createTimeoutSignal(parentSignal: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal
  isTimeout: () => boolean
  cleanup: () => void
} {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new ProviderError('timeout', t('请求超时，请稍后重试或换一个更快的模型。', 'The request timed out. Try again later or pick a faster model.')))
  }, timeoutMs)

  const onParentAbort = () => {
    controller.abort(parentSignal?.reason ?? new ProviderError('cancelled', t('已取消增强。', 'Cancelled.')))
  }
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort()
    else parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }

  return {
    signal: controller.signal,
    isTimeout: () => timedOut,
    cleanup() {
      clearTimeout(timer)
      parentSignal?.removeEventListener('abort', onParentAbort)
    }
  }
}
