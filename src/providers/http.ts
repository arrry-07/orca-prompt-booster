// HTTP providers: OpenAI-compatible, Anthropic Messages, and Gemini GenerateContent.
// Adapted in part from agy-powertools (MIT, Copyright (c) 2026 WhiteBr1ck and contributors).
import type { Effort, SourceKind } from '../protocol.ts'
import { t } from '../i18n.ts'
import {
  HTTP_TIMEOUT_MS,
  LIST_MODELS_TIMEOUT_MS,
  ProviderError,
  classifyHttpStatus,
  createTimeoutSignal,
  sanitizeProviderText,
  type CompletionInput,
  type CompletionOutput,
  type ListModelsOutput
} from './types.ts'

export const DEFAULT_BASE_URLS: Record<'openai' | 'anthropic' | 'gemini', string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta'
}

const ANTHROPIC_VERSION = '2023-06-01'
const CONTROL_OR_SPACE_RE = /[\x00-\x1f\x7f\s]/
const HEADER_UNSAFE_RE = /[\r\n\x00-\x1f\x7f]/
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const REDIRECT_SECRET_HEADERS = ['authorization', 'x-api-key', 'x-goog-api-key']
const GEMINI_THINKING_LEVEL_RE = /(?:^|\/)gemini-(?:[3-9]|\d{2,}|neon|carbon|hydrogen|argon)(?:$|[._-])/i
const DEFAULT_MAX_TOKENS = 8192

export function validateBaseUrl(kind: SourceKind, rawUrl: string): { ok: true; baseUrl: string } | { ok: false; error: string } {
  if (kind !== 'openai' && kind !== 'anthropic' && kind !== 'gemini') {
    return { ok: false, error: t('不支持的 HTTP 协议类型。', 'This API type is not supported.') }
  }
  const value = rawUrl.trim() || DEFAULT_BASE_URLS[kind]
  if (value.length > 512 || CONTROL_OR_SPACE_RE.test(value)) {
    return { ok: false, error: t('接口地址包含非法字符或过长。', 'The base URL is too long or has invalid characters.') }
  }
  if (value.includes('?') || value.includes('#')) {
    return { ok: false, error: t('接口地址不能包含查询参数或 # 片段。', 'The base URL can’t have a query or a # fragment.') }
  }
  const schemeIdx = value.indexOf('://')
  if (schemeIdx === -1) return { ok: false, error: t('接口地址需以 http:// 或 https:// 开头。', 'The base URL must start with http:// or https://.') }
  const rest = value.slice(schemeIdx + 3)
  const slashIdx = rest.indexOf('/')
  const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx)
  if (authority.includes('@')) {
    return { ok: false, error: t('接口地址不能内嵌账号或密码。', 'The base URL can’t contain a user name or password.') }
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return { ok: false, error: t('接口地址格式不正确。', 'The base URL is not valid.') }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: t('接口地址仅支持 http 或 https。', 'The base URL must use http or https.') }
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, error: t('接口地址格式不正确。', 'The base URL is not valid.') }
  }
  return { ok: true, baseUrl: `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}` }
}

function anthropicRoot(baseUrl: string): string {
  return /\/v\d+(?:alpha|beta)?$/i.test(baseUrl) ? baseUrl : `${baseUrl}/v1`
}

function geminiRoot(baseUrl: string): string {
  return /\/v\d+(?:alpha|beta)?$/i.test(baseUrl) ? baseUrl : `${baseUrl}/v1beta`
}

function cleanGeminiModel(model: string): string {
  return model.trim().replace(/^models\//i, '')
}

async function fetchWithSafeRedirects(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit
): Promise<Response> {
  let currentUrl = new URL(url)
  let currentInit: RequestInit = { ...init, redirect: 'manual' }
  for (let hops = 0; ; hops++) {
    currentInit.signal?.throwIfAborted()
    const response = await fetchFn(currentUrl.href, currentInit)
    const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get('location') : null
    if (!location) return response
    void response.body?.cancel?.().catch(() => {})
    if (hops >= 5) throw new ProviderError('network', t('接口重定向次数过多。', 'The server redirected too many times.'))
    const nextUrl = new URL(location, currentUrl)
    if (currentUrl.protocol === 'https:' && nextUrl.protocol === 'http:') {
      throw new ProviderError('network', t('拒绝从 HTTPS 降级重定向到 HTTP。', 'Refused a redirect from HTTPS to HTTP.'))
    }
    const headers = new Headers(currentInit.headers)
    if (nextUrl.origin !== currentUrl.origin) {
      for (const name of REDIRECT_SECRET_HEADERS) headers.delete(name)
    }
    const switchToGet = response.status === 303 || ((response.status === 301 || response.status === 302) && currentInit.method === 'POST')
    if (switchToGet) {
      headers.delete('content-length')
      headers.delete('content-type')
      currentInit = { ...currentInit, method: 'GET', body: undefined, headers }
    } else {
      currentInit = { ...currentInit, headers }
    }
    currentUrl = nextUrl
  }
}

function extractErrorMessage(bodyText: string, apiKey: string): string {
  if (!bodyText.trim()) return ''
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>
    const err = parsed.error
    if (typeof err === 'string') return sanitizeProviderText(err, apiKey)
    if (err && typeof err === 'object' && 'message' in err && typeof (err as { message: unknown }).message === 'string') {
      return sanitizeProviderText((err as { message: string }).message, apiKey)
    }
    if (typeof parsed.message === 'string') return sanitizeProviderText(parsed.message, apiKey)
  } catch {
    // Plain text error body
  }
  return sanitizeProviderText(bodyText, apiKey)
}

function extractUsageTokens(kind: 'openai' | 'anthropic' | 'gemini', data: Record<string, unknown>): number | null {
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null)
  if (kind === 'openai') {
    const usage = data.usage as Record<string, unknown> | undefined
    if (!usage) return null
    const total = num(usage.total_tokens)
    if (total !== null) return total
    const inp = num(usage.prompt_tokens) ?? 0
    const out = num(usage.completion_tokens) ?? 0
    return inp + out > 0 ? inp + out : null
  }
  if (kind === 'anthropic') {
    const usage = data.usage as Record<string, unknown> | undefined
    if (!usage) return null
    const inp = num(usage.input_tokens) ?? 0
    const out = num(usage.output_tokens) ?? 0
    return inp + out > 0 ? inp + out : null
  }
  const usage = data.usageMetadata as Record<string, unknown> | undefined
  if (!usage) return null
  const total = num(usage.totalTokenCount)
  if (total !== null) return total
  const inp = num(usage.promptTokenCount) ?? 0
  const out = num(usage.candidatesTokenCount) ?? 0
  return inp + out > 0 ? inp + out : null
}

function extractOpenAiText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const part of content) {
    if (typeof part === 'string') out += part
    else if (part && typeof part === 'object') {
      const rec = part as Record<string, unknown>
      if (rec.type === 'reasoning' || rec.type === 'thinking' || rec.thought === true) continue
      if (typeof rec.text === 'string') out += rec.text
    }
  }
  return out
}

function extractAnthropicText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (block && typeof block === 'object') {
      const rec = block as Record<string, unknown>
      if (rec.type === 'text' && typeof rec.text === 'string') out += rec.text
    }
  }
  return out
}

function extractGeminiText(data: Record<string, unknown>): string {
  const candidates = data.candidates as Array<Record<string, unknown>> | undefined
  const parts = (candidates?.[0]?.content as Record<string, unknown> | undefined)?.parts
  if (!Array.isArray(parts)) return ''
  let out = ''
  for (const part of parts) {
    if (part && typeof part === 'object') {
      const rec = part as Record<string, unknown>
      if (rec.thought === true) continue
      if (typeof rec.text === 'string') out += rec.text
    }
  }
  return out
}

function buildRequest(
  kind: 'openai' | 'anthropic' | 'gemini',
  baseUrl: string,
  apiKey: string,
  input: CompletionInput,
  options: { includeEffort: boolean; includeTemperature: boolean }
): { url: string; init: RequestInit } {
  const effort: Effort = options.includeEffort ? input.effort : ''
  const temperature = options.includeTemperature && typeof input.temperature === 'number' && Number.isFinite(input.temperature)
    ? input.temperature
    : undefined
  const key = apiKey.trim()
  if (key && HEADER_UNSAFE_RE.test(key)) {
    throw new ProviderError('auth', t('API 密钥包含非法字符，请重新填写。', 'The API key has invalid characters. Enter it again.'))
  }

  if (kind === 'openai') {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json'
    }
    if (key) headers.Authorization = `Bearer ${key}`
    const body: Record<string, unknown> = {
      model: input.model.trim(),
      messages: [
        { role: 'system', content: input.system },
        { role: 'user', content: input.prompt }
      ],
      max_tokens: DEFAULT_MAX_TOKENS,
      stream: false
    }
    if (temperature !== undefined) body.temperature = temperature
    if (effort) body.reasoning_effort = effort
    return {
      url: `${baseUrl}/chat/completions`,
      init: { method: 'POST', headers, body: JSON.stringify(body) }
    }
  }

  if (kind === 'anthropic') {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'anthropic-version': ANTHROPIC_VERSION
    }
    if (key) headers['x-api-key'] = key
    const budgets: Record<Exclude<Effort, ''>, number> = { low: 4096, medium: 8192, high: 16384 }
    const body: Record<string, unknown> = {
      model: input.model.trim(),
      system: input.system,
      messages: [{ role: 'user', content: input.prompt }],
      max_tokens: effort ? Math.max(DEFAULT_MAX_TOKENS, budgets[effort] + 4096) : DEFAULT_MAX_TOKENS,
      stream: false
    }
    if (effort) body.thinking = { type: 'enabled', budget_tokens: budgets[effort] }
    else if (temperature !== undefined) body.temperature = temperature
    return {
      url: `${anthropicRoot(baseUrl)}/messages`,
      init: { method: 'POST', headers, body: JSON.stringify(body) }
    }
  }

  const modelId = cleanGeminiModel(input.model)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json'
  }
  if (key) headers['x-goog-api-key'] = key
  const generationConfig: Record<string, unknown> = { maxOutputTokens: DEFAULT_MAX_TOKENS }
  if (temperature !== undefined) generationConfig.temperature = temperature
  if (effort) {
    if (GEMINI_THINKING_LEVEL_RE.test(modelId)) {
      generationConfig.thinkingConfig = { thinkingLevel: effort.toUpperCase() }
    } else {
      const budgets: Record<Exclude<Effort, ''>, number> = { low: 2048, medium: 8192, high: 16384 }
      generationConfig.thinkingConfig = { thinkingBudget: budgets[effort] }
    }
  }
  return {
    url: `${geminiRoot(baseUrl)}/models/${encodeURIComponent(modelId)}:generateContent`,
    init: {
      method: 'POST',
      headers,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: input.system }] },
        contents: [{ role: 'user', parts: [{ text: input.prompt }] }],
        generationConfig
      })
    }
  }
}

export async function callHttpCompletion(options: {
  kind: 'openai' | 'anthropic' | 'gemini'
  baseUrl: string
  apiKey: string
  input: CompletionInput
  fetcher?: typeof fetch
}): Promise<CompletionOutput> {
  const checked = validateBaseUrl(options.kind, options.baseUrl)
  if (!checked.ok) throw new ProviderError('unknown', checked.error)

  const fetchFn = options.fetcher ?? fetch
  const timeoutMs = options.input.timeoutMs ?? HTTP_TIMEOUT_MS
  const scoped = createTimeoutSignal(options.input.signal, timeoutMs)

  let includeEffort = Boolean(options.input.effort)
  let includeTemperature = typeof options.input.temperature === 'number' && Number.isFinite(options.input.temperature)

  const attempt = async (): Promise<Response> => {
    const req = buildRequest(options.kind, checked.baseUrl, options.apiKey, options.input, {
      includeEffort,
      includeTemperature
    })
    return fetchWithSafeRedirects(fetchFn, req.url, { ...req.init, signal: scoped.signal })
  }

  try {
    let response = await attempt()
    for (let retries = 0; retries < 2 && !response.ok && (response.status === 400 || response.status === 422); retries++) {
      const rawErr = await response.text().catch(() => '')
      const mentionsTemp = /temperature/i.test(rawErr)
      const mentionsEffortParam = /reasoning_effort|thinkingConfig|thinking_level|thinking_budget|\beffort\b/i.test(rawErr)
      if (includeTemperature && mentionsTemp && !mentionsEffortParam) {
        includeTemperature = false
        response = await attempt()
        continue
      }
      if (includeEffort && /reasoning|thinking|effort|unsupported|unknown.*param/i.test(rawErr)) {
        includeEffort = false
        response = await attempt()
        continue
      }
      if (includeTemperature && mentionsTemp) {
        includeTemperature = false
        response = await attempt()
        continue
      }
      const msg = extractErrorMessage(rawErr, options.apiKey)
      const info = classifyHttpStatus(response.status, msg)
      throw new ProviderError(info.code, info.message, response.status)
    }

    if (!response.ok) {
      const rawErr = await response.text().catch(() => '')
      const msg = extractErrorMessage(rawErr, options.apiKey)
      const info = classifyHttpStatus(response.status, msg)
      throw new ProviderError(info.code, info.message, response.status)
    }

    const textBody = await response.text()
    let data: Record<string, unknown>
    try {
      data = JSON.parse(textBody) as Record<string, unknown>
    } catch {
      throw new ProviderError('network', t('模型接口返回了无法解析的数据。', 'The server’s answer could not be read.'))
    }

    if (data.error) {
      const msg = extractErrorMessage(textBody, options.apiKey)
      const info = classifyHttpStatus(response.status, msg)
      throw new ProviderError(info.code, info.message)
    }

    let text = ''
    let finishReason = ''
    if (options.kind === 'openai') {
      const choice = (data.choices as Array<Record<string, unknown>> | undefined)?.[0]
      text = extractOpenAiText((choice?.message as Record<string, unknown> | undefined)?.content)
      finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : ''
    } else if (options.kind === 'anthropic') {
      text = extractAnthropicText(data.content)
      finishReason = typeof data.stop_reason === 'string' ? data.stop_reason : ''
    } else {
      const candidate = (data.candidates as Array<Record<string, unknown>> | undefined)?.[0]
      text = extractGeminiText(data)
      const block = (data.promptFeedback as Record<string, unknown> | undefined)?.blockReason
      finishReason = typeof candidate?.finishReason === 'string'
        ? candidate.finishReason
        : (typeof block === 'string' ? block : '')
    }

    if (!text.trim()) {
      throw new ProviderError('empty', t('模型返回了空内容，请重试或换一个模型。', 'The model returned nothing. Try again or pick another model.'))
    }
    return {
      text,
      finishReason,
      tokens: extractUsageTokens(options.kind, data)
    }
  } catch (err) {
    if (err instanceof ProviderError) throw err
    if (options.input.signal?.aborted) {
      throw new ProviderError('cancelled', t('已取消增强。', 'Cancelled.'))
    }
    if (scoped.isTimeout()) {
      throw new ProviderError('timeout', t('请求超时，请稍后重试或换一个更快的模型。', 'The request timed out. Try again later or pick a faster model.'))
    }
    const raw = err instanceof Error ? err.message : String(err)
    throw new ProviderError('network', t(`无法连接模型服务：${sanitizeProviderText(raw, options.apiKey)}`, `The model service could not be reached: ${sanitizeProviderText(raw, options.apiKey)}`))
  } finally {
    scoped.cleanup()
  }
}

export async function listHttpModels(options: {
  kind: 'openai' | 'anthropic' | 'gemini'
  baseUrl: string
  apiKey: string
  timeoutMs?: number
  signal?: AbortSignal
  fetcher?: typeof fetch
}): Promise<ListModelsOutput> {
  const checked = validateBaseUrl(options.kind, options.baseUrl)
  if (!checked.ok) return { models: [], error: checked.error }

  const key = options.apiKey.trim()
  if (key && HEADER_UNSAFE_RE.test(key)) {
    return { models: [], error: t('API 密钥包含非法字符，请重新填写。', 'The API key has invalid characters. Enter it again.') }
  }

  let url = ''
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (options.kind === 'openai') {
    url = `${checked.baseUrl}/models`
    if (key) headers.Authorization = `Bearer ${key}`
  } else if (options.kind === 'anthropic') {
    url = `${anthropicRoot(checked.baseUrl)}/models`
    headers['anthropic-version'] = ANTHROPIC_VERSION
    if (key) headers['x-api-key'] = key
  } else {
    url = `${geminiRoot(checked.baseUrl)}/models`
    if (key) headers['x-goog-api-key'] = key
  }

  const fetchFn = options.fetcher ?? fetch
  const scoped = createTimeoutSignal(options.signal, options.timeoutMs ?? LIST_MODELS_TIMEOUT_MS)
  try {
    const response = await fetchWithSafeRedirects(fetchFn, url, { method: 'GET', headers, signal: scoped.signal })
    if (!response.ok) {
      const rawErr = await response.text().catch(() => '')
      const msg = extractErrorMessage(rawErr, options.apiKey)
      return { models: [], error: classifyHttpStatus(response.status, msg).message }
    }
    const data = (await response.json()) as Record<string, unknown>
    const isGemini = options.kind === 'gemini'
    const items = isGemini
      ? (Array.isArray(data.models) ? data.models : [])
      : (Array.isArray(data.data) ? data.data : (Array.isArray(data.models) ? data.models : []))

    const ids = new Set<string>()
    for (const item of items) {
      if (isGemini && item && typeof item === 'object') {
        const methods = (item as Record<string, unknown>).supportedGenerationMethods
        if (Array.isArray(methods) && !methods.includes('generateContent')) continue
      }
      const rawId = typeof item === 'string'
        ? item
        : (item && typeof item === 'object'
          ? (isGemini ? ((item as Record<string, unknown>).name ?? (item as Record<string, unknown>).id) : (item as Record<string, unknown>).id)
          : '')
      const id = isGemini ? cleanGeminiModel(String(rawId ?? '')) : String(rawId ?? '').trim()
      if (id) ids.add(id)
    }
    return { models: [...ids].sort((a, b) => a.localeCompare(b)) }
  } catch (err) {
    if (options.signal?.aborted) return { models: [], error: t('已取消读取模型列表。', 'Loading the model list was cancelled.') }
    if (scoped.isTimeout()) return { models: [], error: t('读取模型列表超时。', 'Loading the model list timed out.') }
    const raw = err instanceof Error ? err.message : String(err)
    return { models: [], error: t(`无法读取模型列表：${sanitizeProviderText(raw, options.apiKey)}`, `The model list could not be read: ${sanitizeProviderText(raw, options.apiKey)}`) }
  } finally {
    scoped.cleanup()
  }
}
