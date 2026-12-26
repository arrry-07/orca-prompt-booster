import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mount, mockHost } from 'orca/testing'
import * as panel from '../../src/panel.tsx'
import { DEFAULT_SETTINGS, type PanelState, type Source } from '../../src/protocol.ts'

const source = (patch: Partial<Source> & Pick<Source, 'id' | 'name' | 'kind'>): Source => ({ builtIn: false, hasKey: false, available: true, costly: false, ...patch })
const SOURCES = [
  source({ id: 'magpie', name: 'Magpie', kind: 'openai', builtIn: true }),
  source({ id: 'codex', name: 'Codex', kind: 'cli-codex', builtIn: true, costly: true }),
  source({ id: 'r1', name: '中转站', kind: 'openai', baseUrl: 'https://relay.example.com/v1', hasKey: true })
]

// Two models that the mocked list below offers.
const SETTINGS = { ...DEFAULT_SETTINGS, primary: { sourceId: 'magpie', model: 'group/minimax-m4' }, fallback: { sourceId: 'magpie', model: 'auto/deepseek-v4.1-flash' } }

async function open(patch: Partial<PanelState> = {}, locale = 'zh-CN') {
  const calls: [string, any][] = []
  let data: PanelState = { settings: SETTINGS, sources: SOURCES, connection: 'connected', ...patch }
  const record = <T>(name: string, answer: (input: any) => T) => (input: any) => (calls.push([name, input]), answer(input))
  const host = mockHost({
    requests: {
      'state.get': record('state.get', () => data),
      'settings.set': record('settings.set', (input) => (data = { ...data, settings: { ...data.settings, ...input } }).settings),
      'source.save': record('source.save', (input) => source({ ...input, id: input.id ?? 'new' })),
      'source.remove': record('source.remove', () => ({ ok: true as const })),
      'source.models': record('source.models', () => ({ models: ['group/minimax-m4', 'auto/deepseek-v4.1-flash'] })),
      'source.test': record('source.test', () => ({ ok: true, ms: 1234, message: '连接正常' })),
      'profiles.reload': record('profiles.reload', () => data)
    }
  })
  const view = await mount(panel, { host, locale })
  const sent = (name: string) => calls.filter(([n]) => n === name).map(([, input]) => input)
  return { view, sent }
}

function clean(view: Awaited<ReturnType<typeof mount>>) {
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
}

test('pick a model source, then a model, and test it', async () => {
  const { view, sent } = await open()
  assert.equal(view.find({ text: /托盘图标/ }), null)
  await view.select({ label: '主用来源' }, 'r1')
  assert.deepEqual(sent('settings.set'), [])
  await view.select({ label: '主用模型' }, 'auto/deepseek-v4.1-flash')
  assert.deepEqual(sent('settings.set'), [{ primary: { sourceId: 'r1', model: 'auto/deepseek-v4.1-flash' } }])
  await view.press({ type: 'Button', text: '测试连接' })
  assert.deepEqual(sent('source.test'), [{ sourceId: 'r1', model: 'auto/deepseek-v4.1-flash' }])
  assert.ok(view.find({ text: /连接正常（1\.2 秒）/ }))
  await view.select({ label: '备用来源' }, 'none')
  assert.deepEqual(sent('settings.set').at(-1), { fallback: null })
  clean(view)
})

test('what goes along with the draft', async () => {
  const { view, sent } = await open()
  await view.select({ label: '设置分类' }, 'context')
  assert.equal(view.find({ label: '增强力度' }), null)
  await view.toggle({ type: 'Switch', label: '包含最近对话上下文' })
  await view.toggle({ type: 'Switch', label: '同时读取用户级全局规则' })
  await view.type({ label: '快捷键' }, 'ctrl+shift+k', { replace: true })
  await view.press({ type: 'Button', text: '保存快捷键' })
  await view.type({ label: '快捷键' }, '', { replace: true })
  await view.press({ type: 'Button', text: '保存快捷键' })
  await view.type({ label: '自定义改写偏好（可选）' }, '写短一点')
  await view.press({ type: 'Button', text: '保存偏好' })
  assert.deepEqual(sent('settings.set'), [{ history: true }, { globalRules: true }, { hotkey: 'Ctrl+Shift+K' }, { hotkey: '' }, { instructions: '写短一点' }])
  await view.toggle({ type: 'Switch', label: '注入项目规则与工作区上下文' })
  assert.equal(view.find({ type: 'Switch', label: '包含最近对话上下文' }), null)
  clean(view)
})

test('add, edit and remove a source; the key is write-only', async () => {
  const { view, sent } = await open()
  await view.select({ label: '设置分类' }, 'sources')
  await view.press({ type: 'Button', text: '添加来源' })
  await view.type({ label: '名称' }, ' 免费接口 ')
  await view.type({ label: '接口地址' }, 'https://free.example.com/v1')
  await view.type({ label: '密钥' }, 'sk-test')
  await view.press({ type: 'Button', text: '保存' })
  assert.deepEqual(sent('source.save'), [{ name: '免费接口', kind: 'openai', baseUrl: 'https://free.example.com/v1', apiKey: 'sk-test' }])

  await view.toggle({ type: 'Collapsible', label: '中转站' })
  await view.press({ type: 'Button', text: '修改' })
  assert.equal(view.valueOf({ label: '密钥' }), '')
  await view.press({ type: 'Button', text: '保存' })
  assert.equal('apiKey' in sent('source.save')[1], false)
  await view.press({ type: 'Button', text: '修改' })
  await view.press({ type: 'Button', text: '删除已存密钥' })
  assert.equal(sent('source.save')[2].apiKey, '')

  await view.press({ type: 'Button', text: '删除' })
  assert.deepEqual(sent('source.remove'), [])
  await view.press({ type: 'Button', text: '确认删除' })
  assert.deepEqual(sent('source.remove'), [{ id: 'r1' }])
  clean(view)
})

test('without a DevTools port it says how to reopen Orca', async () => {
  const { view } = await open({ connection: 'no-port' })
  assert.ok(view.find({ text: /--remote-debugging-port=0/ }))
  clean(view)
})

test('selecting the current model or effort repeatedly does not resubmit settings', async () => {
  const { view, sent } = await open()
  for (let index = 0; index < 30; index++) {
    await view.select({ label: '主用模型' }, SETTINGS.primary!.model)
    await view.select({ label: '思考强度' }, SETTINGS.effort || 'default')
  }
  assert.deepEqual(sent('settings.set'), [])
  assert.equal(sent('source.models').length, 1)
  clean(view)
})

test('a late connection response stays with its original model', async () => {
  let finish!: () => void
  const hold = new Promise<void>((resolve) => { finish = resolve })
  const host = mockHost({
    requests: {
      'state.get': () => ({ settings: SETTINGS, sources: SOURCES, connection: 'connected' as const }),
      'settings.set': (patch) => ({ ...SETTINGS, ...patch }),
      'source.models': () => ({ models: ['group/minimax-m4', 'other'] }),
      'source.test': async () => {
        await hold
        return { ok: true, ms: 100, message: '旧模型连接正常' }
      }
    }
  })
  const view = await mount(panel, { host, locale: 'zh-CN' })
  const button = { type: 'Button', text: '测试连接' } as const
  const checking = view.press(button)
  try {
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(view.find(button)?.disabled, true)
    const switching = view.select({ label: '主用模型' }, 'other')
    finish()
    await Promise.all([checking, switching])
    assert.equal(view.valueOf({ label: '主用模型' }), 'other')
    assert.equal(view.find(button)?.disabled, false)
    assert.equal(view.find({ text: /旧模型连接正常/ }), null)
    clean(view)
  } finally {
    finish()
    await checking
    await view.unmount()
  }
})

test('in English everywhere else, and the worker learns the language', async () => {
  const sources = SOURCES.map((s) => ({ ...s, name: s.id, available: s.id !== 'codex' }))
  const { view, sent } = await open({
    sources,
    connection: 'no-port',
    modelProfiles: {
      path: '/home/user/.config/magpie/library/prompt-templates/model-profiles/profiles.json',
      loaded: true,
      source: 'builtin',
      profiles: [
        { id: 'deepseek-v4.1-flash', label: 'DeepSeek-V4.1-Flash (1214)', doc: 'references/deepseek.md', ruleCount: 5, matchPatterns: ['deepseek[-_\\s]*flash'] }
      ]
    }
  }, 'fr')
  assert.deepEqual(sent('state.get'), [{ locale: 'fr' }])
  const english = () => assert.doesNotMatch(JSON.stringify(view.tree()), /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/)
  english()
  await view.select({ label: 'Main source' }, 'codex')
  english()
  await view.select({ label: 'Settings' }, 'adaptation')
  assert.ok(view.find({ text: /1 built-in profiles loaded/ }))
  assert.ok(view.find({ type: 'Button', text: 'Reload' }))
  await view.press({ type: 'Button', text: 'Reload' })
  assert.equal(sent('profiles.reload').length, 1)
  english()
  await view.select({ label: 'Settings' }, 'context')
  await view.type({ label: 'Shortcut' }, 'x', { replace: true })
  await view.type({ label: 'Custom rewrite instructions (optional)' }, 'short')
  english()
  await view.select({ label: 'Settings' }, 'sources')
  await view.toggle({ type: 'Collapsible', label: 'r1' })
  await view.press({ type: 'Button', text: 'Edit' })
  await view.press({ type: 'Button', text: 'Remove' })
  english()
  clean(view)
})

test('model adaptation settings tab shows SSOT profiles, last match, and saves tuning parameters', async () => {
  const { view, sent } = await open({
    modelProfiles: {
      path: '/home/user/.config/model-prompt-profiles/profiles.json',
      loaded: true,
      source: 'ssot',
      profiles: [
        { id: 'deepseek-v4.1-flash', label: 'DeepSeek-V4.1-Flash (1214)', doc: 'deepseek.md', ruleCount: 4, matchPatterns: ['deepseek[-_\\s]*v?4[._-]1[-_\\s]*flash'] },
        { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', doc: 'gpt-codex.md', ruleCount: 3, matchPatterns: ['gpt[-_\\s]*6\\.2[-_\\s]*sol'] }
      ]
    },
    lastMatch: {
      detectedLabel: 'DeepSeek V4.1 Flash 高, Codex',
      profileId: 'deepseek-v4.1-flash',
      profileLabel: 'DeepSeek-V4.1-Flash (1214)',
      reason: 'detected-model'
    }
  })
  await view.select({ label: '设置分类' }, 'adaptation')
  assert.ok(view.find({ text: /已加载 2 个模型档案/ }))
  assert.ok(view.find({ text: /DeepSeek V4\.1 Flash 高, Codex/ }))
  await view.select({ label: '目标模型匹配模式' }, 'gpt-6.2-sol')
  await view.select({ label: '未识别模型时的回退行为' }, 'deepseek-v4.1-flash')
  await view.select({ label: '改写强度' }, 'structured')
  await view.select({ label: '输出详略' }, 'detailed')
  await view.toggle({ type: 'Switch', label: '保留原始格式' })
  await view.toggle({ type: 'Switch', label: '追加模型专属行为约束' })
  assert.deepEqual(sent('settings.set'), [
    { targetAdaptation: 'gpt-6.2-sol' },
    { unmatchedFallback: 'deepseek-v4.1-flash' },
    { rewriteIntensity: 'structured' },
    { outputDetail: 'detailed' },
    { preserveFormat: false },
    { appendModelConstraints: false }
  ])
  clean(view)
})

test('profiles tab displays builtin badge/copy, saves & clears profilesPath, and supports reload', async () => {
  const { view, sent } = await open({
    modelProfiles: {
      path: 'C:/Users/demo/.config/magpie/library/prompt-templates/model-profiles/profiles.json',
      loaded: true,
      source: 'builtin',
      profiles: [
        { id: 'deepseek-v4.1-flash', label: 'DeepSeek-V4.1-Flash (1214)', doc: 'references/deepseek.md', ruleCount: 5, matchPatterns: ['deepseek[-_\\s]*flash'] }
      ]
    }
  })
  await view.select({ label: '设置分类' }, 'adaptation')
  assert.ok(view.find({ text: /已加载 1 个内置模型档案/ }))
  assert.ok(view.find({ text: /内置默认 9 型号档案/ }))

  // Edit and save custom profilesPath.
  await view.type({ label: '自定义 profiles.json 路径（可选）' }, 'D:/custom/profiles.json', { replace: true })
  await view.press({ type: 'Button', text: '保存路径' })
  assert.deepEqual(sent('settings.set'), [{ profilesPath: 'D:/custom/profiles.json' }])

  // Clear profilesPath back to empty string.
  await view.type({ label: '自定义 profiles.json 路径（可选）' }, '', { replace: true })
  await view.press({ type: 'Button', text: '保存路径' })
  assert.deepEqual(sent('settings.set'), [{ profilesPath: 'D:/custom/profiles.json' }, { profilesPath: '' }])

  // Trigger profiles.reload via button.
  await view.press({ type: 'Button', text: '重新加载' })
  assert.equal(sent('profiles.reload').length, 1)
  clean(view)
})
