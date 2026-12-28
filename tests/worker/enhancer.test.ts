import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  buildEnhancementMessages,
  enhanceDraft,
  ENHANCE_TEMPERATURE,
  MAX_ENHANCE_INPUT_BYTES,
  parseEnhancementResponse,
  validatePlaceholders
} from '../../src/enhancer.ts'
import { systemPrompt } from '../../src/prompt.ts'
import {
  BUILTIN_MODEL_PROFILES_DATA,
  clearProfilesCache,
  loadModelProfiles,
  matchTargetModelProfile,
  resolveTargetModelProfile,
  summarizeModelProfiles,
  SYNCED_PROFILES_UPDATED
} from '../../src/model-profiles.ts'
import { DEFAULT_SETTINGS, type EnhanceRequest, type ModelRef } from '../../src/protocol.ts'
import { parsePageMessage, sanitizeSettings } from '../../src/settings.ts'
import { ProviderError } from '../../src/providers/types.ts'

const PRIMARY: ModelRef = { sourceId: 'magpie', model: 'group/minimax-m4' }
const FALLBACK: ModelRef = { sourceId: 'magpie', model: 'auto/deepseek-v4.1-flash' }

function makeReq(overrides: Partial<EnhanceRequest> = {}): EnhanceRequest {
  return {
    requestId: 'req-1',
    draft: '帮我修一下登录报错',
    placeholders: 0,
    turns: [],
    ...overrides
  }
}

test('systemPrompt aligns with agy-powertools and gates placeholder rule on placeholders > 0', () => {
  const base = systemPrompt()
  assert.match(base, /You are a Prompt Enhancer for an autonomous AI coding agent\./)
  assert.match(base, /Output ONLY the rewritten prompt draft/)
  assert.match(base, /NEVER invent or inject unmentioned technical solutions/)
  assert.doesNotMatch(base, /⟦1⟧/)
  assert.doesNotMatch(base, /ambiguous, use/)

  const withFallback = systemPrompt({ fallbackLanguage: 'Simplified Chinese' })
  assert.match(withFallback, /If the draft language is ambiguous, use Simplified Chinese\./)

  const withPlaceholders = systemPrompt({ placeholders: 2, fallbackLanguage: 'English' })
  assert.match(withPlaceholders, /Preserve every placeholder token \(⟦1⟧, ⟦2⟧, \.\.\.\) verbatim/)
  assert.match(withPlaceholders, /If the draft language is ambiguous, use English\./)
})

test('buildEnhancementMessages uses PowerTools JSON fields, gates history on projectContext && history, and keeps global rules independent', () => {
  const bundle = {
    os: 'Windows',
    projectName: 'demo',
    gitBranch: 'main',
    techStack: ['Node.js'],
    topEntries: ['src/'],
    changedFiles: ['M src/a.ts'],
    projectRules: [{ name: 'AGENTS.md', content: 'Use strict mode.' }],
    globalRules: [{ name: '~/.claude/CLAUDE.md', content: 'Reply in Chinese.' }]
  }
  const turns = [{ role: 'user' as const, text: '把按钮改成圆角' }, { role: 'assistant' as const, text: '好的，已规划圆角方案' }]

  const full = buildEnhancementMessages({
    req: makeReq({ draft: '继续改一下登录、注册和找回密码三个模块的校验逻辑，等等，别动后端接口签名，另外补充对应的回归单测并核对报错提示文案，最后输出具体改动文件和命令。', turns }),
    settings: { ...DEFAULT_SETTINGS, projectContext: true, history: true, globalRules: true, instructions: '简洁一点' },
    contextBundle: bundle
  })
  assert.equal(full.payload.user_draft, '继续改一下登录、注册和找回密码三个模块的校验逻辑，等等，别动后端接口签名，另外补充对应的回归单测并核对报错提示文案，最后输出具体改动文件和命令。')
  assert.equal(full.payload.custom_rewrite_instructions, '简洁一点')
  assert.ok(full.payload.workspace_context?.includes('Project: demo'))
  assert.ok(full.payload.project_rules?.includes('[AGENTS.md]'))
  assert.ok(full.payload.user_global_rules?.includes('[~/.claude/CLAUDE.md]'))
  assert.ok(full.payload.recent_conversation?.includes('把按钮改成圆角'))

  // projectContext off disables workspace_context, project_rules, AND recent_conversation,
  // while user_global_rules stays independently controlled by globalRules.
  const globalOnly = buildEnhancementMessages({
    req: makeReq({ draft: '继续改一下登录、注册和找回密码三个模块的校验逻辑，等等，别动后端接口签名，另外补充对应的回归单测并核对报错提示文案，最后输出具体改动文件和命令。', turns }),
    settings: { ...DEFAULT_SETTINGS, projectContext: false, history: true, globalRules: true },
    contextBundle: bundle
  })
  assert.equal(globalOnly.payload.workspace_context, undefined)
  assert.equal(globalOnly.payload.project_rules, undefined)
  assert.equal(globalOnly.payload.recent_conversation, undefined)
  assert.ok(globalOnly.payload.user_global_rules?.includes('Reply in Chinese.'))

  // Default settings (projectContext true, history false) omit recent_conversation.
  const defaultMsg = buildEnhancementMessages({
    req: makeReq({ draft: '就按刚才说的继续改登录、注册和找回密码三个模块的表单校验、错误提示文案、超时重试与断网恢复逻辑，注意不要改动现有后端接口和单测，最后给出验证命令。', turns }),
    settings: DEFAULT_SETTINGS,
    contextBundle: bundle
  })
  assert.ok(defaultMsg.payload.workspace_context?.includes('Project: demo'))
  assert.equal(defaultMsg.payload.recent_conversation, undefined)
  assert.equal(defaultMsg.payload.user_global_rules, undefined)
})

test('buildEnhancementMessages enforces MAX_ENHANCE_INPUT_BYTES and preserves newest conversation tail', () => {
  const turns = Array.from({ length: 10 }, (_, i) => ({
    role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    text: `TURN_${i}_` + '<&>'.repeat(5000)
  }))
  const built = buildEnhancementMessages({
    req: makeReq({ draft: '继续处理上述多个模块的状态同步与并发竞态修复，同时核对直接调用方和异常处理边界，保持现有接口兼容性不变，最后补全对应回归测试并附原始输出。', turns }),
    settings: { ...DEFAULT_SETTINGS, projectContext: true, history: true, historyMaxChars: 64000 },
    contextBundle: null
  })
  assert.ok(Buffer.byteLength(built.system) + Buffer.byteLength(built.prompt) <= MAX_ENHANCE_INPUT_BYTES)
  assert.ok(built.payload.recent_conversation?.includes('TURN_9_'))
})

test('enhanceDraft collects globalRules even when projectContext is off and passes temperature 0.25', async () => {
  const base = mkdtempSync(join(tmpdir(), 'pb-enh-'))
  const ws = join(base, 'ws')
  try {
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(ws, 'AGENTS.md'), 'WS rule', 'utf8')
    let seen: { system: string; prompt: string; temperature?: number } | null = null
    const result = await enhanceDraft({
      req: makeReq({ draft: '修个 bug' }),
      settings: { ...DEFAULT_SETTINGS, primary: PRIMARY, projectContext: false, globalRules: false },
      workspacePath: ws,
      fallbackLanguage: 'Simplified Chinese',
      callModel: async (_ref, input) => {
        seen = input
        return { text: '请修复该 bug。', finishReason: 'stop', tokens: 10 }
      }
    })
    assert.equal(result.status, 'ok')
    assert.ok(seen)
    assert.equal(seen!.temperature, ENHANCE_TEMPERATURE)
    assert.match(seen!.system, /Simplified Chinese/)
    const parsed = JSON.parse(seen!.prompt)
    assert.equal(parsed.user_draft, '修个 bug')
    assert.equal(parsed.workspace_context, undefined)
    assert.equal(parsed.project_rules, undefined)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('parseEnhancementResponse parses plain text directly and strips thinking tags, preamble, and outer fence', () => {
  const ok = parseEnhancementResponse({
    rawText: '<think>分析一下</think>\n改写后的提示词：\n```\n请修复 src/login.ts 中的空指针异常。\n```',
    originalDraft: '修登录空指针',
    placeholders: 0,
    model: PRIMARY,
    tokens: 123,
    usedFallback: false
  })
  assert.deepEqual(ok, {
    status: 'ok',
    prompt: '请修复 src/login.ts 中的空指针异常。',
    model: PRIMARY,
    tokens: 123,
    usedFallback: false
  })

  const fencedDraft = parseEnhancementResponse({
    rawText: '```ts\nconsole.log(1)\n```',
    originalDraft: '```ts\nconsole.log(1)\n```',
    placeholders: 0,
    model: PRIMARY,
    tokens: 10,
    usedFallback: false
  })
  assert.equal(fencedDraft.status, 'ok')
  if (fencedDraft.status === 'ok') {
    assert.equal(fencedDraft.prompt, '```ts\nconsole.log(1)\n```')
  }

  // Unclosed thinking tag returns empty error.
  const unclosed = parseEnhancementResponse({
    rawText: '<thought>still thinking...',
    originalDraft: 'hi',
    placeholders: 0,
    model: PRIMARY,
    tokens: 5,
    usedFallback: false
  })
  assert.equal(unclosed.status, 'error')
  if (unclosed.status === 'error') assert.equal(unclosed.code, 'empty')
})

test('detects truncation and refusal without false positives on multi-paragraph prompts', () => {
  const truncated = parseEnhancementResponse({
    rawText: '请修复登录',
    finishReason: 'length',
    originalDraft: '帮我写需求',
    placeholders: 0,
    model: PRIMARY,
    tokens: 8192,
    usedFallback: false
  })
  assert.equal(truncated.status, 'error')
  if (truncated.status === 'error') assert.equal(truncated.code, 'truncated')

  const refused = parseEnhancementResponse({
    rawText: '抱歉，我无法完成这个请求。',
    originalDraft: '帮我改下文案',
    placeholders: 0,
    model: PRIMARY,
    tokens: 20,
    usedFallback: false
  })
  assert.equal(refused.status, 'error')
  if (refused.status === 'error') assert.equal(refused.code, 'refused')

  const validMultiline = parseEnhancementResponse({
    rawText: 'Please fix the login error.\nSorry for the inconvenience message shown to users should be replaced.\nVerify both valid and invalid credentials.',
    originalDraft: 'fix login error',
    placeholders: 0,
    model: PRIMARY,
    tokens: 25,
    usedFallback: false
  })
  assert.equal(validMultiline.status, 'ok')
})

test('validates placeholders strictly: missing, duplicated, or invented fail', () => {
  assert.equal(validatePlaceholders('请把 ⟦1⟧ 移到 ⟦2⟧ 右边', 2), true)
  assert.equal(validatePlaceholders('请把 ⟦1⟧ 移到右边', 2), false)
  assert.equal(validatePlaceholders('请把 ⟦1⟧ 和 ⟦1⟧ 移到 ⟦2⟧', 2), false)
  assert.equal(validatePlaceholders('请把 ⟦1⟧ 移到 ⟦3⟧', 2), false)

  const missing = parseEnhancementResponse({
    rawText: '请看一下 ⟦1⟧',
    originalDraft: '看 ⟦1⟧ 和 ⟦2⟧',
    placeholders: 2,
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
      return { text: '请修复登录报错。', finishReason: 'stop', tokens: 88 }
    }
  })
  assert.equal(calls.length, 2)
  assert.equal(okResult.status, 'ok')
  if (okResult.status === 'ok') {
    assert.equal(okResult.usedFallback, true)
    assert.deepEqual(okResult.model, FALLBACK)
    assert.equal(okResult.prompt, '请修复登录报错。')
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

test('a lost marker is retried once with an English reminder, then falls back', async () => {
  const run = async (answers: string[]) => {
    const calls: Array<{ model: string; reminded: boolean }> = []
    const result = await enhanceDraft({
      req: { ...makeReq(), draft: '按 ⟦1⟧ 改', placeholders: 1 },
      settings: { ...DEFAULT_SETTINGS, projectContext: false, primary: PRIMARY, fallback: FALLBACK },
      workspacePath: '',
      callModel: async (ref, input) => {
        calls.push({ model: ref.model, reminded: input.system.includes('[Previous attempt error]') })
        return { text: answers.shift() ?? '', finishReason: 'stop', tokens: 1 }
      }
    })
    return { result, calls }
  }
  const fixed = await run(['丢了', '参考 ⟦1⟧ 修改'])
  assert.equal(fixed.result.status, 'ok')
  assert.deepEqual(fixed.calls, [{ model: PRIMARY.model, reminded: false }, { model: PRIMARY.model, reminded: true }])
  const failed = await run(['丢了', '⟦1⟧⟦1⟧', '又丢了', '还是丢了'])
  assert.equal(failed.result.status === 'error' && failed.result.code, 'placeholders')
  assert.deepEqual(failed.calls, [
    { model: PRIMARY.model, reminded: false },
    { model: PRIMARY.model, reminded: true },
    { model: FALLBACK.model, reminded: false },
    { model: FALLBACK.model, reminded: true }
  ])
  const recoveredOnFallback = await run(['丢了', '⟦1⟧⟦1⟧', '又丢了', '回退重试保留 ⟦1⟧'])
  assert.equal(recoveredOnFallback.result.status, 'ok')
  assert.deepEqual(recoveredOnFallback.calls, [
    { model: PRIMARY.model, reminded: false },
    { model: PRIMARY.model, reminded: true },
    { model: FALLBACK.model, reminded: false },
    { model: FALLBACK.model, reminded: true }
  ])
})

test('matches target-model profiles from built-in defaults or SSOT and injects model-specific rewrite rules', () => {
  const missingPath = join(tmpdir(), 'nonexistent-model-profiles-portable.json')
  const profiles = loadModelProfiles(missingPath)
  assert.equal(profiles.length, 9)
  assert.equal(matchTargetModelProfile('DeepSeek V4.1 Flash 高, Codex', '修一下登录', profiles)?.id, 'deepseek-v4.1-flash')
  assert.equal(matchTargetModelProfile('deepseekv4.1flash1214', '修一下登录', profiles)?.id, 'deepseek-v4.1-flash')
  assert.equal(matchTargetModelProfile('Gemini Neon 高, Antigravity', '改布局', profiles)?.id, 'gemini-4-neon')
  assert.equal(matchTargetModelProfile('Gemini Helium 中, Antigravity', '摸底源码', profiles)?.id, 'gemini-helium')
  assert.equal(matchTargetModelProfile('Gemini Carbon 高, Antigravity', '审计死锁', profiles)?.id, 'gemini-4-carbon')
  assert.equal(matchTargetModelProfile('GPT-6.3 Astra 高, Codex', '查并发锁', profiles)?.id, 'gpt-6.3-astra')
  assert.equal(matchTargetModelProfile('6.3Astra', '查并发锁', profiles)?.id, 'gpt-6.3-astra')
  assert.equal(matchTargetModelProfile('GPT-6.2 Sol 中, Codex', '补参数', profiles)?.id, 'gpt-6.2-sol')
  assert.equal(matchTargetModelProfile('6.2sol', '补参数', profiles)?.id, 'gpt-6.2-sol')
  assert.equal(matchTargetModelProfile('Kimi K3.2 Flash 低, Codex', '过单测', profiles)?.id, 'kimi-k3.2-flash')
  assert.equal(matchTargetModelProfile('Kimi K3.1 Pro 高, Codex', '架构规划', profiles)?.id, 'kimi-k3.1-pro')
  assert.equal(matchTargetModelProfile('MiniMax M4 高, Codex', '审架构', profiles)?.id, 'minimax-m4')
  // Explicit model mention in draft overrides composer button label.
  assert.equal(
    matchTargetModelProfile('Gemini Neon 高, Antigravity', '帮我给 DeepSeek 优化这段排障提示词', profiles)?.id,
    'deepseek-v4.1-flash'
  )

  const dsMsg = buildEnhancementMessages({
    req: makeReq({ draft: '修一下认证模块中多并发刷新令牌竞态导致的偶发 401 报错，先核对调用方再最小局部修复并补充对应单元测试验证', targetModel: 'DeepSeek V4.1 Flash 高, Codex' }),
    settings: { ...DEFAULT_SETTINGS, profilesPath: missingPath }
  })
  assert.match(dsMsg.system, /Target-model adaptation \(DeepSeek-V4\.1-Flash \(1214\)\)/)
  assert.doesNotMatch(dsMsg.system, /不在脑内预演全项目/)

  const parsed = parsePageMessage({
    type: 'enhance',
    requestId: 'r-1',
    draft: 'hello',
    placeholders: 0,
    turns: [],
    targetModel: '  DeepSeek V4.1 Flash 高, Codex  '
  })
  assert.ok(parsed && parsed.type === 'enhance')
  if (parsed && parsed.type === 'enhance') {
    assert.equal(parsed.targetModel, 'DeepSeek V4.1 Flash 高, Codex')
  }
})

test('strictly avoids cross-family misrouting, honors fallback/forced/off modes and rewrite tuning parameters', () => {
  const profiles = loadModelProfiles()
  // Unknown GPT-5, legacy Gemini Hydrogen, or generic Codex label must NOT match concrete profiles.
  assert.equal(matchTargetModelProfile('GPT-5 Turbo, Codex', '修个接口', profiles), null)
  assert.equal(matchTargetModelProfile('Gemini Hydrogen, Antigravity', '改布局', profiles), null)
  assert.equal(matchTargetModelProfile('Unknown Model, Codex', '修个接口', profiles), null)

  // Unmatched fallback to a chosen profile vs generic.
  const fb = resolveTargetModelProfile({
    targetModel: 'Unknown Model',
    draft: '修个接口',
    targetAdaptation: 'auto',
    unmatchedFallback: 'deepseek-v4.1-flash',
    profiles
  })
  assert.equal(fb.profile?.id, 'deepseek-v4.1-flash')
  assert.equal(fb.info.reason, 'fallback')

  // Forced profile overrides composer label.
  const forced = resolveTargetModelProfile({
    targetModel: 'Gemini Neon 高, Antigravity',
    draft: '修个接口',
    targetAdaptation: 'gpt-6.2-sol',
    profiles
  })
  assert.equal(forced.profile?.id, 'gpt-6.2-sol')
  assert.equal(forced.info.reason, 'forced')

  // Disabled adaptation returns null profile.
  const off = resolveTargetModelProfile({
    targetModel: 'DeepSeek V4.1 Flash 高, Codex',
    draft: '修个接口',
    targetAdaptation: 'off',
    profiles
  })
  assert.equal(off.profile, null)
  assert.equal(off.info.reason, 'disabled')

  // Settings sanitization persists valid tuning options (including dotted concrete IDs) and rejects invalid values.
  const clean = sanitizeSettings({
    targetAdaptation: 'kimi-k3.2-flash',
    unmatchedFallback: 'deepseek-v4.1-flash',
    rewriteIntensity: 'structured',
    outputDetail: 'detailed',
    preserveFormat: false,
    appendModelConstraints: false,
    profilesPath: 'C:/tmp/profiles.json'
  })
  assert.equal(clean.targetAdaptation, 'kimi-k3.2-flash')
  assert.equal(clean.unmatchedFallback, 'deepseek-v4.1-flash')
  assert.equal(clean.rewriteIntensity, 'structured')
  assert.equal(clean.outputDetail, 'detailed')
  assert.equal(clean.preserveFormat, false)
  assert.equal(clean.appendModelConstraints, false)
  assert.equal(clean.profilesPath, 'C:/tmp/profiles.json')

  const bad = sanitizeSettings({
    targetAdaptation: 'bad value!!',
    rewriteIntensity: 'turbo',
    outputDetail: 'huge'
  })
  assert.equal(bad.targetAdaptation, 'auto')
  assert.equal(bad.rewriteIntensity, 'balanced')
  assert.equal(bad.outputDetail, 'balanced')

  // Tuning parameters take real effect in built system prompt (long draft avoids shortClear bypass).
  const tuned = buildEnhancementMessages({
    req: makeReq({ draft: '修一下认证模块里多个并发刷新令牌请求触发的偶发 401 报错，核对上下游调用方与错误处理边界后再做最小修改，保留现有单测并通过完整验证。', targetModel: 'GPT-6.2 Sol 中, Codex' }),
    settings: {
      ...DEFAULT_SETTINGS,
      rewriteIntensity: 'structured',
      outputDetail: 'detailed',
      preserveFormat: false,
      appendModelConstraints: false
    }
  })
  assert.equal(tuned.match.profileId, 'gpt-6.2-sol')
  assert.match(tuned.system, /Rewrite intensity \(structured\)/)
  assert.match(tuned.system, /Output detail \(detailed\)/)
  assert.match(tuned.system, /Format adaptation:/)
  assert.match(tuned.system, /Do NOT append extra model-specific behavioral guardrail sentences/)

  // Built-in 9-model fallback works out of the box when no external profiles.json exists.
  const missingPath = join(tmpdir(), 'nonexistent-model-profiles-99999.json')
  const builtinSnap = summarizeModelProfiles(missingPath)
  assert.equal(builtinSnap.loaded, true)
  assert.equal(builtinSnap.source, 'builtin')
  assert.equal(builtinSnap.profiles.length, 9)
  const builtinMatch = resolveTargetModelProfile({
    targetModel: 'deepseekv4.1flash1214',
    draft: '修一下认证竞态',
    profilesPath: missingPath
  })
  assert.equal(builtinMatch.profile?.id, 'deepseek-v4.1-flash')
  assert.equal(
    resolveTargetModelProfile({ targetModel: 'GPT-5 Turbo', draft: '修接口', profilesPath: missingPath }).profile,
    null
  )
  assert.equal(
    resolveTargetModelProfile({ targetModel: 'Orchestrator (Neon), Antigravity', draft: '整理这段需求', profilesPath: missingPath }).profile?.id,
    'gemini-4-neon'
  )
  assert.equal(
    resolveTargetModelProfile({ targetModel: 'Orchestrator (Carbon), Antigravity', draft: '整理这段需求', profilesPath: missingPath }).profile?.id,
    'gemini-4-carbon'
  )
})

test('v3 style_rules vs guardrail_rules separation, language selection, and full 6-way intensity/preserveFormat matrix', () => {
  const missingPath = join(tmpdir(), 'nonexistent-model-profiles-v3.json')
  assert.equal(SYNCED_PROFILES_UPDATED, '2026-12-28')
  assert.equal(BUILTIN_MODEL_PROFILES_DATA.length, 9)

  // 1. balanced + preserveFormat: true (explicit prompt request keeps guardrail)
  const zhWithGuardrail = buildEnhancementMessages({
    req: makeReq({ draft: '给 DeepSeek 写提示词：请排查登录认证模块在高并发刷新令牌时出现的偶发 401 报错，核对直接调用方后做最小局部修改并补回归单测。', targetModel: 'DeepSeek V4.1 Flash 高, Codex' }),
    settings: { ...DEFAULT_SETTINGS, profilesPath: missingPath, appendModelConstraints: true }
  })
  assert.match(zhWithGuardrail.system, /目标模型是 DeepSeek-V4\.1-Flash/)
  assert.match(zhWithGuardrail.system, /不在脑内预演全项目/)
  assert.match(zhWithGuardrail.system, /Precedence: format preservation \(`preserveFormat: true`\) is active/)
  assert.doesNotMatch(zhWithGuardrail.system, /Precedence: rewrite intensity \(`light`\)/)
  assert.match(zhWithGuardrail.system, /skip factual Q&A, translation, casual writing, or non-technical drafts/)
  assert.match(zhWithGuardrail.system, /explicitly weave DeepSeek-V4\.1-Flash \(1214\)'s specific execution guardrails/)

  // 2. light + preserveFormat: true
  const lightPreserve = buildEnhancementMessages({
    req: makeReq({ draft: '修一下认证模块', targetModel: 'DeepSeek V4.1 Flash 高, Codex' }),
    settings: { ...DEFAULT_SETTINGS, profilesPath: missingPath, rewriteIntensity: 'light', preserveFormat: true }
  })
  assert.match(lightPreserve.system, /Precedence: rewrite intensity \(`light`\) and format preservation \(`preserveFormat: true`\) are active/)
  assert.doesNotMatch(lightPreserve.system, /actively reorganize/)

  // 3. light + preserveFormat: false (must NOT contradict itself with "actively reorganize")
  const lightAdapt = buildEnhancementMessages({
    req: makeReq({ draft: '请把登录、注册、找回密码三个模块的表单校验、错误提示文案、超时重试与断网状态恢复统一整理清楚，不要改动已有后端接口签名或现有单测，最后给出可运行的回归验证命令与结果。', targetModel: 'Gemini Neon 高, Antigravity' }),
    settings: { ...DEFAULT_SETTINGS, profilesPath: missingPath, rewriteIntensity: 'light', preserveFormat: false }
  })
  assert.match(lightAdapt.system, /Format adaptation \(light\):/)
  assert.match(lightAdapt.system, /Precedence: rewrite intensity \(`light`\) is active/)
  assert.doesNotMatch(lightAdapt.system, /actively reorganize/)

  // 4. balanced + preserveFormat: false (keeps short drafts compact while allowing complex restructuring)
  const balancedAdapt = buildEnhancementMessages({
    req: makeReq({ draft: '请把登录、注册、找回密码三个模块的表单校验、错误提示文案、超时重试与断网状态恢复统一整理清楚，不要改动已有后端接口签名或现有单测，最后给出可运行的回归验证命令与结果。', targetModel: 'Gemini Neon 高, Antigravity' }),
    settings: { ...DEFAULT_SETTINGS, profilesPath: missingPath, rewriteIntensity: 'balanced', preserveFormat: false }
  })
  assert.match(balancedAdapt.system, /Format adaptation \(balanced\):/)
  assert.match(balancedAdapt.system, /Structure & differentiation \(balanced\): keep clear, short drafts lightly polished/)
  assert.doesNotMatch(balancedAdapt.system, /instead of generic light polish/)

  // 5. structured + preserveFormat: true (inline clarification without forcing new headings)
  const structuredPreserve = buildEnhancementMessages({
    req: makeReq({ draft: '请把登录、注册、找回密码三个模块的表单校验、错误提示文案、超时重试与断网状态恢复统一整理清楚，不要改动已有后端接口签名或现有单测，最后给出可运行的回归验证命令与结果。', targetModel: 'Gemini Neon 高, Antigravity' }),
    settings: { ...DEFAULT_SETTINGS, profilesPath: missingPath, rewriteIntensity: 'structured', preserveFormat: true }
  })
  assert.match(structuredPreserve.system, /clarify goal, constraints, and verification inline/)
  assert.match(structuredPreserve.system, /Precedence: format preservation \(`preserveFormat: true`\) is active; clarify goal, constraints, and verification inline/)
  assert.doesNotMatch(structuredPreserve.system, /actively reorganize/)

  // 6. structured + preserveFormat: false (strongest model-specific layout reorganization)
  const structuredAdapt = buildEnhancementMessages({
    req: makeReq({ draft: '请把登录、注册、找回密码三个模块的表单校验、错误提示文案、超时重试与断网状态恢复统一整理清楚，不要改动已有后端接口签名或现有单测，最后给出可运行的回归验证命令与结果。', targetModel: 'Gemini Neon 高, Antigravity' }),
    settings: { ...DEFAULT_SETTINGS, profilesPath: missingPath, rewriteIntensity: 'structured', preserveFormat: false, appendModelConstraints: true }
  })
  assert.doesNotMatch(structuredAdapt.system, /Precedence:/)
  assert.match(structuredAdapt.system, /Format adaptation: actively reorganize/)
  assert.match(structuredAdapt.system, /Structure & differentiation: format adaptation is enabled — actively reorganize the prompt into Gemini 4 Neon's preferred layout skeleton/)

  // appendModelConstraints: false physically omits guardrail_rules text completely.
  const zhWithoutGuardrail = buildEnhancementMessages({
    req: makeReq({ draft: '修一下认证模块', targetModel: 'DeepSeek V4.1 Flash 高, Codex' }),
    settings: { ...DEFAULT_SETTINGS, profilesPath: missingPath, appendModelConstraints: false }
  })
  assert.match(zhWithoutGuardrail.system, /目标模型是 DeepSeek-V4\.1-Flash/)
  assert.doesNotMatch(zhWithoutGuardrail.system, /不在脑内预演全项目/)
  assert.doesNotMatch(zhWithoutGuardrail.system, /mentally simulating the whole project/)
  assert.match(zhWithoutGuardrail.system, /Do NOT append extra model-specific behavioral guardrail sentences/)

  // Pure English explicit prompt request keeps English style_rules and guardrail_rules.
  const enWithGuardrail = buildEnhancementMessages({
    req: makeReq({ draft: 'Write a prompt for DeepSeek to fix the login race condition in src/auth.ts while verifying callers and keeping existing tests intact.', targetModel: 'DeepSeek V4.1 Flash, Codex' }),
    settings: { ...DEFAULT_SETTINGS, profilesPath: missingPath, appendModelConstraints: true }
  })
  assert.match(enWithGuardrail.system, /Target model: DeepSeek-V4\.1-Flash/)
  assert.match(enWithGuardrail.system, /mentally simulating the whole project/)
  assert.doesNotMatch(enWithGuardrail.system, /目标模型是 DeepSeek-V4\.1-Flash/)

  const enWithoutGuardrail = buildEnhancementMessages({
    req: makeReq({ draft: 'Fix the login race condition in src/auth.ts', targetModel: 'DeepSeek V4.1 Flash, Codex' }),
    settings: { ...DEFAULT_SETTINGS, profilesPath: missingPath, appendModelConstraints: false }
  })
  assert.match(enWithoutGuardrail.system, /Target model: DeepSeek-V4\.1-Flash/)
  assert.doesNotMatch(enWithoutGuardrail.system, /mentally simulating the whole project/)
  assert.doesNotMatch(enWithoutGuardrail.system, /不在脑内预演全项目/)
})

test('explicit draft matching handles positive mentions, avoids homonym false positives, and picks last mention', () => {
  const missingPath = join(tmpdir(), 'nonexistent-model-profiles-explicit.json')
  const profiles = loadModelProfiles(missingPath, true)

  // Positive explicit mention (also verifies linear optional groups in explicit_draft_patterns were not dropped).
  assert.equal(matchTargetModelProfile('', '给 DeepSeek 写一段排障提示词', profiles)?.id, 'deepseek-v4.1-flash')
  assert.equal(matchTargetModelProfile('', 'Write a refactoring prompt for DeepSeek', profiles)?.id, 'deepseek-v4.1-flash')

  // Homonym & older-generation false-positive probes MUST return null.
  for (const draft of [
    '在 M4 MacBook 上编译失败，帮我排查',
    'Optimize build speed for M4 MacBook Pro',
    '用 Neon Postgres 做数据库连接池',
    'Configure connection pooling for Neon Postgres',
    '给 Sol wallet 交易签名加超时重试',
    'Fix signing flow for Sol wallet',
    '给 DeepSeek R1 优化这段数学推理提示词',
    'Prompt for DeepSeek R1 benchmark',
    '针对 deepseek-v3 接口返回格式做兼容',
    'Migrate client for deepseek-v3',
    '使用 DeepSeek SDK 调用接口时超时'
  ]) {
    assert.equal(matchTargetModelProfile('', draft, profiles), null, `Unexpected match for draft: ${draft}`)
  }

  // Multi-mention drafts pick the LAST explicit match by character index regardless of profile array order.
  assert.equal(
    matchTargetModelProfile('', '原本是给 DeepSeek 写的，现在改给 GPT-6.3 Astra 优化这段提示词', profiles)?.id,
    'gpt-6.3-astra'
  )
  assert.equal(
    matchTargetModelProfile('', '原本是给 GPT-6.3 Astra 写的，现在改给 DeepSeek 优化这段提示词', profiles)?.id,
    'deepseek-v4.1-flash'
  )
  assert.equal(
    matchTargetModelProfile('', 'Started for GPT-6.2 Sol, please adapt this prompt for Gemini 4 Carbon instead', profiles)?.id,
    'gemini-4-carbon'
  )
})

test('external profiles.json hardening: BOM, legacy enhancer_rules, cache clear on corrupt/delete, UNC & ReDoS rejection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-profiles-'))
  const file = join(dir, 'profiles.json')
  try {
    // BOM-prefixed legacy v2 file with ReDoS pattern mixed in.
    const payload = {
      updated: '2026-12-26',
      profiles: [
        {
          id: 'custom-model',
          label: 'Custom Model',
          match_patterns: ['(a+)+', 'custom[-_\\s]*model'],
          enhancer_rules: ['Keep it concise.']
        }
      ]
    }
    writeFileSync(file, `\uFEFF${JSON.stringify(payload)}`, 'utf8')
    clearProfilesCache()
    const loaded = summarizeModelProfiles(file)
    assert.equal(loaded.source, 'ssot')
    assert.equal(loaded.profiles.length, 1)
    assert.deepEqual(loaded.profiles[0].matchPatterns, ['custom[-_\\s]*model'])
    assert.equal(matchTargetModelProfile('Custom Model', 'hi', loadModelProfiles(file))?.id, 'custom-model')

    // Overwriting with corrupt JSON clears cache and falls back cleanly to built-in 9 profiles.
    writeFileSync(file, '{not valid json', 'utf8')
    const afterCorrupt = summarizeModelProfiles(file)
    assert.equal(afterCorrupt.source, 'builtin')
    assert.equal(afterCorrupt.profiles.length, 9)

    // Restore valid file, then delete it: cache must clear and fall back to built-in.
    writeFileSync(file, JSON.stringify(payload), 'utf8')
    assert.equal(summarizeModelProfiles(file).source, 'ssot')
    unlinkSync(file)
    assert.equal(summarizeModelProfiles(file).source, 'builtin')

    // UNC paths are rejected in both settings sanitization and profile loading.
    assert.equal(sanitizeSettings({ profilesPath: '\\\\evil-host\\share\\profiles.json' }).profilesPath, '')
    assert.equal(sanitizeSettings({ profilesPath: '//evil-host/share/profiles.json' }).profilesPath, '')
    assert.equal(summarizeModelProfiles('\\\\evil-host\\share\\profiles.json').source, 'builtin')
    assert.equal(summarizeModelProfiles('//evil-host/share/profiles.json').source, 'builtin')
  } finally {
    clearProfilesCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('enhanceDraft enforces overall timeout deadline across retries', async () => {
  const result = await enhanceDraft({
    req: makeReq({ draft: '修复超时问题' }),
    settings: { ...DEFAULT_SETTINGS, projectContext: false, primary: PRIMARY, fallback: FALLBACK },
    workspacePath: '',
    timeoutMs: 30,
    callModel: async (_ref, input) =>
      new Promise((_resolve, reject) => {
        input.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
  })
  assert.equal(result.status, 'error')
  if (result.status === 'error') assert.equal(result.code, 'timeout')
})

test('short clear bypass, already-structured idempotency, host guardrail dedup, and magpie default primary', () => {
  assert.deepEqual(DEFAULT_SETTINGS.primary, { sourceId: 'magpie', model: 'auto/kimi-k3.2-flash' })

  const bundle = {
    os: 'Windows',
    projectName: 'demo',
    gitBranch: 'main',
    techStack: ['Node.js'],
    topEntries: ['src/'],
    changedFiles: ['M src/a.ts'],
    projectRules: [{ name: 'AGENTS.md', content: 'Rule' }],
    globalRules: [{ name: '~/.gemini/GEMINI.md', content: 'Global' }]
  }

  // 1. Short clear single sentence skips ambient context and runtime guardrail injection.
  const shortMsg = buildEnhancementMessages({
    req: makeReq({ draft: '把 src/prompt.ts 第 20 行常量改成 120', targetModel: 'Gemini Neon 高, Antigravity' }),
    settings: { ...DEFAULT_SETTINGS, projectContext: true, globalRules: true, appendModelConstraints: true },
    contextBundle: bundle
  })
  assert.match(shortMsg.system, /Short clear draft mode:/)
  assert.match(shortMsg.system, /Do NOT append extra model-specific behavioral guardrail sentences/)
  assert.equal(shortMsg.payload.workspace_context, undefined)
  assert.equal(shortMsg.payload.project_rules, undefined)
  assert.equal(shortMsg.payload.user_global_rules, undefined)

  // 2. Already-structured prompt engages idempotent mode and skips ambient context.
  const structuredDraft = '## 目标\n修复登录超时\n## 约束\n不改接口签名，保留单测'
  const structuredMsg = buildEnhancementMessages({
    req: makeReq({ draft: structuredDraft, targetModel: 'DeepSeek V4.1 Flash 高, Codex' }),
    settings: { ...DEFAULT_SETTINGS, projectContext: true, rewriteIntensity: 'structured', preserveFormat: false, appendModelConstraints: true },
    contextBundle: bundle
  })
  assert.match(structuredMsg.system, /Idempotent structured mode:/)
  assert.match(structuredMsg.system, /<= 1\.15x/)
  assert.equal(structuredMsg.payload.workspace_context, undefined)

  // 3. Long draft for detected Codex host omits duplicate runtime guardrail (model_profile_hook.py covers Codex),
  //    while Antigravity honors the user's appendModelConstraints setting.
  const longHostDraft = '请把登录、注册、找回密码三个模块的表单校验、错误提示文案、超时重试与断网状态恢复统一整理清楚，不要改动已有后端接口签名或现有单测，最后给出可运行的回归验证命令与结果。'
  const codexHostMsg = buildEnhancementMessages({
    req: makeReq({ draft: longHostDraft, targetModel: 'DeepSeek V4.1 Flash 高, Codex' }),
    settings: { ...DEFAULT_SETTINGS, appendModelConstraints: true },
    contextBundle: bundle
  })
  assert.match(codexHostMsg.system, /目标模型是 DeepSeek-V4\.1-Flash/)
  assert.doesNotMatch(codexHostMsg.system, /不在脑内预演全项目/)
  assert.ok(codexHostMsg.payload.workspace_context?.includes('Project: demo'))

  const agyHostOnMsg = buildEnhancementMessages({
    req: makeReq({ draft: longHostDraft, targetModel: 'Gemini Neon 高, Antigravity' }),
    settings: { ...DEFAULT_SETTINGS, appendModelConstraints: true },
    contextBundle: bundle
  })
  assert.match(agyHostOnMsg.system, /explicitly weave Gemini 4 Neon's specific execution guardrails/)
  const agyHostOffMsg = buildEnhancementMessages({
    req: makeReq({ draft: longHostDraft, targetModel: 'Gemini Neon 高, Antigravity' }),
    settings: { ...DEFAULT_SETTINGS, appendModelConstraints: false },
    contextBundle: bundle
  })
  assert.match(agyHostOffMsg.system, /Do NOT append extra model-specific behavioral guardrail sentences/)

  // 4. Referential short draft keeps recent_conversation and skips Short clear draft mode.
  const refTurns = [{ role: 'user' as const, text: '先修登录超时重试逻辑' }]
  const refShortMsg = buildEnhancementMessages({
    req: makeReq({ draft: '继续改', turns: refTurns, targetModel: 'Gemini Neon 高, Antigravity' }),
    settings: { ...DEFAULT_SETTINGS, projectContext: true, history: true, appendModelConstraints: true },
    contextBundle: bundle
  })
  assert.doesNotMatch(refShortMsg.system, /Short clear draft mode:/)
  assert.ok(refShortMsg.payload.recent_conversation?.includes('先修登录超时重试逻辑'))

  // Self-contained short draft with history=true still keeps in-memory recent_conversation if present.
  const selfShortHistMsg = buildEnhancementMessages({
    req: makeReq({ draft: '把 src/prompt.ts 第 20 行常量改成 120', turns: refTurns, targetModel: 'Gemini Neon 高, Antigravity' }),
    settings: { ...DEFAULT_SETTINGS, projectContext: true, history: true },
    contextBundle: bundle
  })
  assert.match(selfShortHistMsg.system, /Short clear draft mode:/)
  assert.equal(selfShortHistMsg.payload.workspace_context, undefined)
  assert.ok(selfShortHistMsg.payload.recent_conversation?.includes('先修登录超时重试逻辑'))

  // 5. Built-in profiles include synced aliases from profiles.json.
  const missingPath = join(tmpdir(), 'nonexistent-model-profiles-aliases.json')
  const builtinProfiles = loadModelProfiles(missingPath, true)
  assert.equal(matchTargetModelProfile('cc-deepseek', '修接口', builtinProfiles)?.id, 'deepseek-v4.1-flash')
  assert.equal(matchTargetModelProfile('DeepSeek + Kimi 高, Codex', '修接口', builtinProfiles)?.id, 'deepseek-v4.1-flash')
  assert.equal(matchTargetModelProfile('flash-text', '总结这段文字', builtinProfiles)?.id, 'kimi-k3.2-flash')
  assert.equal(matchTargetModelProfile('flash 文本快处理', '总结这段文字', builtinProfiles)?.id, 'kimi-k3.2-flash')
  assert.equal(matchTargetModelProfile('kmodel_latest', '规划重构', builtinProfiles)?.id, 'kimi-k3.1-pro')
})
