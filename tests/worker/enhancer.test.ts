import { resolve } from 'node:path'
import { assert, test } from 'orca/testing'
import {
  buildEnhancementPayload,
  computeMayAsk,
  enhanceDraft,
  maxChars,
  parseEnhancementResponse,
  validatePlaceholders
} from '../../src/enhancer.ts'
import { DEFAULT_SETTINGS, LEVELS, type EnhanceRequest, type Level, type ModelRef } from '../../src/protocol.ts'
import { ProviderError } from '../../src/providers/types.ts'

const PRIMARY: ModelRef = { sourceId: 'magpie', model: 'group/minimax-m4' }
const FALLBACK: ModelRef = { sourceId: 'magpie', model: 'auto/deepseek-v4.1-flash' }

function makeReq(overrides: Partial<EnhanceRequest> = {}): EnhanceRequest {
  return {
    requestId: 'req-1',
    level: 'detailed',
    draft: '帮我修一下登录报错',
    placeholders: 0,
    turns: [],
    ...overrides
  }
}

test('may_ask is false when askQuestions is off, answers present, or skipQuestions is true', () => {
  assert.equal(computeMayAsk({ ...DEFAULT_SETTINGS, askQuestions: true }, makeReq()), true)
  assert.equal(computeMayAsk({ ...DEFAULT_SETTINGS, askQuestions: false }, makeReq()), false)
  assert.equal(computeMayAsk(DEFAULT_SETTINGS, makeReq({ skipQuestions: true })), false)
  assert.equal(
    computeMayAsk(DEFAULT_SETTINGS, makeReq({ answers: [{ question: '要改哪里？', answer: '登录页' }] })),
    false
  )
})

test('buildEnhancementPayload uses prompt.ts field names and merges global rules into project_context', () => {
  const payload = buildEnhancementPayload({
    req: makeReq({
      draft: '就按刚才说的继续改',
      turns: [{ role: 'user', text: '把按钮改成圆角' }, { role: 'assistant', text: '好的，已规划圆角方案' }]
    }),
    settings: { ...DEFAULT_SETTINGS, history: 'auto', instructions: '简洁一点' },
    projectContext: 'Project: demo\n\n[Global ~/.claude/CLAUDE.md]\n用中文回答'
  })
  assert.equal(payload.draft, '就按刚才说的继续改')
  assert.equal(payload.may_ask, true)
  assert.equal(payload.project_context, 'Project: demo\n\n[Global ~/.claude/CLAUDE.md]\n用中文回答')
  assert.equal(payload.custom_instructions, '简洁一点')
  assert.ok(payload.recent_conversation?.includes('把按钮改成圆角'))
})

test('each level gets its own instructions, room to write and material', async () => {
  const seen = async (level: Level, draft: string) => {
    let input = { system: '', prompt: '' }
    await enhanceDraft({
      req: makeReq({ level, draft }),
      settings: { ...DEFAULT_SETTINGS, primary: PRIMARY },
      workspacePath: resolve(import.meta.dirname, '../..'),
      callModel: async (_ref, sent) => {
        input = sent
        return { text: JSON.stringify({ status: 'ok', prompt: draft }), finishReason: 'stop', tokens: 1 }
      }
    })
    return { system: input.system, payload: JSON.parse(input.prompt) }
  }
  const [light, medium, detailed] = await Promise.all(LEVELS.map((level) => seen(level, '导出太慢了优化一下')))
  assert.match(light.system, /轻度润色/)
  assert.match(medium.system, /适度增强/)
  assert.match(detailed.system, /详细扩写/)
  assert.equal(new Set([light.system, medium.system, detailed.system]).size, 3)
  assert.deepEqual([light, medium, detailed].map((s) => s.payload.may_ask), [false, true, true])
  assert.deepEqual([light, medium, detailed].map((s) => s.payload.max_chars), [29, 89, undefined])
  assert.deepEqual([light, medium, detailed].map((s) => 'project_context' in s.payload), [false, true, true])
  // Long drafts keep their conditions; answers to the questions widen the limit.
  assert.equal(maxChars(makeReq({ level: 'light', draft: 'x'.repeat(1000) })), 1200)
  assert.equal(maxChars(makeReq({ level: 'medium', draft: 'x'.repeat(1000), answers: [{ question: '?', answer: 'y'.repeat(50) }] })), 2050)
})

test('parses ok and ask JSON including code fences and thinking tags', () => {
  const ok = parseEnhancementResponse({
    rawText: '<think>分析一下</think>\n```json\n{"status":"ok","prompt":"请修复登录报错并补充回归测试。"}\n```',
    originalDraft: '修登录报错',
    placeholders: 0,
    mayAsk: true,
    model: PRIMARY,
    tokens: 123,
    usedFallback: false
  })
  assert.deepEqual(ok, {
    status: 'ok',
    prompt: '请修复登录报错并补充回归测试。',
    model: PRIMARY,
    tokens: 123,
    usedFallback: false
  })

  const ask = parseEnhancementResponse({
    rawText: '先判断一下：\n{"status":"ask","questions":[{"question":"改哪个端？","options":["桌面端","移动端","桌面端"]}]}',
    originalDraft: '改一下主题',
    placeholders: 0,
    mayAsk: true,
    model: PRIMARY,
    tokens: 90,
    usedFallback: false
  })
  assert.deepEqual(ask, {
    status: 'ask',
    questions: [{ question: '改哪个端？', options: ['桌面端', '移动端'] }]
  })

  const askBlocked = parseEnhancementResponse({
    rawText: '{"status":"ask","questions":[{"question":"改哪个端？","options":["桌面端","移动端"]}]}',
    originalDraft: '改一下主题',
    placeholders: 0,
    mayAsk: false,
    model: PRIMARY,
    tokens: 90,
    usedFallback: false
  })
  assert.equal(askBlocked.status, 'error')
})

test('falls back cleanly on non-JSON plain text and strips preamble and outer fence', () => {
  const plain = parseEnhancementResponse({
    rawText: '<thought>ok</thought>\n改写后的提示词：\n```\n请修复 src/login.ts 中的空指针异常。\n```',
    originalDraft: '修登录空指针',
    placeholders: 0,
    mayAsk: true,
    model: PRIMARY,
    tokens: 45,
    usedFallback: false
  })
  assert.equal(plain.status, 'ok')
  if (plain.status === 'ok') {
    assert.equal(plain.prompt, '请修复 src/login.ts 中的空指针异常。')
  }
})

test('detects refusal, truncation, and incomplete JSON', () => {
  const truncated = parseEnhancementResponse({
    rawText: '{"status":"ok","prompt":"说到一半',
    finishReason: 'length',
    originalDraft: '帮我写需求',
    placeholders: 0,
    mayAsk: true,
    model: PRIMARY,
    tokens: 4096,
    usedFallback: false
  })
  assert.equal(truncated.status, 'error')
  if (truncated.status === 'error') assert.equal(truncated.code, 'truncated')

  const partialJson = parseEnhancementResponse({
    rawText: '{"status":"ok","prompt":"没有闭合',
    originalDraft: '帮我写需求',
    placeholders: 0,
    mayAsk: true,
    model: PRIMARY,
    tokens: 100,
    usedFallback: false
  })
  assert.equal(partialJson.status, 'error')
  if (partialJson.status === 'error') assert.equal(partialJson.code, 'truncated')

  const refused = parseEnhancementResponse({
    rawText: '抱歉，我无法完成这个请求。',
    originalDraft: '帮我改下文案',
    placeholders: 0,
    mayAsk: true,
    model: PRIMARY,
    tokens: 20,
    usedFallback: false
  })
  assert.equal(refused.status, 'error')
  if (refused.status === 'error') assert.equal(refused.code, 'refused')
})

test('validates placeholders strictly: missing, duplicated, or invented fail', () => {
  assert.equal(validatePlaceholders('请把 ⟦1⟧ 移到 ⟦2⟧ 右边', 2), true)
  assert.equal(validatePlaceholders('请把 ⟦1⟧ 移到右边', 2), false)
  assert.equal(validatePlaceholders('请把 ⟦1⟧ 和 ⟦1⟧ 移到 ⟦2⟧', 2), false)
  assert.equal(validatePlaceholders('请把 ⟦1⟧ 移到 ⟦3⟧', 2), false)

  const missing = parseEnhancementResponse({
    rawText: '{"status":"ok","prompt":"请看一下 ⟦1⟧"}',
    originalDraft: '看 ⟦1⟧ 和 ⟦2⟧',
    placeholders: 2,
    mayAsk: true,
    model: PRIMARY,
    tokens: 50,
    usedFallback: false
  })
  assert.equal(missing.status, 'error')
  if (missing.status === 'error') assert.equal(missing.code, 'placeholders')
})

test('enhanceDraft falls back on primary 429 rate-limit, does not fall back on 401 auth', async () => {
  const calls: ModelRef[] = []
  const okResult = await enhanceDraft({
    req: makeReq(),
    settings: { ...DEFAULT_SETTINGS, projectContext: false, primary: PRIMARY, fallback: FALLBACK },
    workspacePath: '',
    callModel: async (ref) => {
      calls.push(ref)
      if (ref.model === PRIMARY.model) {
        throw new ProviderError('rate-limit', '请求过于频繁被限流，请稍后再试。', 429)
      }
      return { text: '{"status":"ok","prompt":"请修复登录报错。"}', finishReason: 'stop', tokens: 88 }
    }
  })
  assert.equal(calls.length, 2)
  assert.equal(okResult.status, 'ok')
  if (okResult.status === 'ok') {
    assert.equal(okResult.usedFallback, true)
    assert.deepEqual(okResult.model, FALLBACK)
  }

  const authCalls: ModelRef[] = []
  const authResult = await enhanceDraft({
    req: makeReq(),
    settings: { ...DEFAULT_SETTINGS, projectContext: false, primary: PRIMARY, fallback: FALLBACK },
    workspacePath: '',
    callModel: async (ref) => {
      authCalls.push(ref)
      throw new ProviderError('auth', 'API 密钥无效或没有权限，请检查模型来源设置。', 401)
    }
  })
  assert.equal(authCalls.length, 1)
  assert.equal(authResult.status, 'error')
  if (authResult.status === 'error') assert.equal(authResult.code, 'auth')
})

test('enhanceDraft honors AbortSignal cancellation', async () => {
  const controller = new AbortController()
  controller.abort()
  const result = await enhanceDraft({
    req: makeReq(),
    settings: { ...DEFAULT_SETTINGS, projectContext: false },
    workspacePath: '',
    signal: controller.signal,
    callModel: async () => {
      throw new Error('should not be called')
    }
  })
  assert.equal(result.status, 'error')
  if (result.status === 'error') assert.equal(result.code, 'cancelled')
})

test('a lost marker is retried once with a reminder, then falls back', async () => {
  const run = async (answers: string[]) => {
    const calls: Array<{ model: string; reminded: boolean }> = []
    const result = await enhanceDraft({
      req: { ...makeReq(), draft: '按 ⟦1⟧ 改', placeholders: 1 },
      settings: { ...DEFAULT_SETTINGS, projectContext: false, primary: PRIMARY, fallback: FALLBACK },
      workspacePath: '',
      callModel: async (ref, input) => {
        calls.push({ model: ref.model, reminded: input.system.includes('⟦1⟧ 必须各出现且只出现一次') })
        return { text: JSON.stringify({ status: 'ok', prompt: answers.shift() }), finishReason: 'stop', tokens: 1 }
      }
    })
    return { result, calls }
  }
  const fixed = await run(['丢了', '参考 ⟦1⟧ 修改'])
  assert.equal(fixed.result.status, 'ok')
  assert.deepEqual(fixed.calls, [{ model: PRIMARY.model, reminded: false }, { model: PRIMARY.model, reminded: true }])
  const failed = await run(['丢了', '⟦1⟧⟦1⟧', '又丢了'])
  assert.equal(failed.result.status === 'error' && failed.result.code, 'placeholders')
  assert.deepEqual(failed.calls.map((call) => call.model), [PRIMARY.model, PRIMARY.model, FALLBACK.model])
})
