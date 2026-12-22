// Settings panel: which model rewrites, what goes along with the draft, and the model sources.
import {
  atom, Badge, Button, Callout, Card, Collapsible, Field, Input, plugin, RadioGroup, read, Row, Select,
  set, Slider, Spinner, Stack, Switch, Tab, Tabs, Text, Textarea, update, type PanelContext
} from 'orca'
import type { ModelRef, PanelState, Settings, Source, SourceKind } from './protocol.ts'

type Slot = 'primary' | 'fallback'
type ModelList = { models: string[]; error?: string; loading?: boolean }
type Test = { target: string; ok?: boolean; text: string }
type Form = { id?: string; name: string; kind: SourceKind; baseUrl: string; apiKey: string }

const SLOW = { timeoutMs: 100_000 } // the local CLIs take up to 90 s
const HTTP_KINDS = [
  { value: 'openai', label: 'OpenAI 兼容（中转站、免费 API 大多是这种）' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'gemini', label: 'Google Gemini' }
]
const EXAMPLES: Record<string, string> = {
  openai: 'https://api.example.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta'
}

const state = atom<PanelState | null>(null)
const problem = atom('')
const lists = atom<Record<string, ModelList>>({})
const picks = atom<Record<string, ModelRef>>({}) // chosen or typed, not saved yet; keyed by slot or source id
const tests = atom<Record<string, Test>>({})
const form = atom<Form | null>(null)
const removing = atom('')
const instructions = atom<string | null>(null)
const hotkey = atom<string | null>(null)

/** Runs a worker request and shows why it failed instead of failing silently. */
async function attempt<T>(work: () => Promise<T>): Promise<T | undefined> {
  set(problem, '')
  try {
    return await work()
  } catch (error) {
    set(problem, `没有成功：${(error as Error).message}`)
  }
}

const refresh = () => attempt(async () => set(state, await plugin.request('state.get', {})))

// Keep controls on the latest selection while a previous save is being acknowledged.
const staged = atom<Partial<Settings>>({})
let queued: Partial<Settings> | undefined
let saving: Promise<boolean> | undefined

function save(patch: Partial<Settings>): Promise<boolean> {
  const edited = read(staged)
  const shown = { ...read(state)?.settings, ...edited }
  const keys = Object.keys(patch) as (keyof Settings)[]
  if (keys.every((key) => JSON.stringify(shown[key]) === JSON.stringify(patch[key]))) {
    return saving ?? Promise.resolve(true)
  }
  set(staged, { ...edited, ...patch })
  queued = { ...queued, ...patch }
  return saving ??= drainSaves()
}

async function drainSaves(): Promise<boolean> {
  try {
    while (queued) {
      const patch = queued
      queued = undefined
      const settings = await attempt(() => plugin.request('settings.set', patch))
      if (!settings) return false
      update(state, (old) => !old || JSON.stringify(old.settings) === JSON.stringify(settings) ? old : { ...old, settings })
    }
    return true
  } finally {
    queued = undefined
    saving = undefined
    set(staged, {})
  }
}

async function loadModels(id: string) {
  if (read(lists)[id]?.loading) return
  update(lists, (old) => ({ ...old, [id]: { models: old[id]?.models ?? [], loading: true } }))
  const result = await attempt(() => plugin.request('source.models', { id }, SLOW))
  update(lists, (old) => ({ ...old, [id]: result ?? { models: [] } }))
}

const testTarget = (ref: ModelRef) => JSON.stringify([ref.sourceId, ref.model.trim()])
const testing = (key: string, ref: ModelRef) => {
  const current = read(tests)[key]
  return current?.target === testTarget(ref) && current.ok === undefined
}

async function test(key: string, ref: ModelRef) {
  if (!ref.model.trim() || testing(key, ref)) return
  const pending = { target: testTarget(ref), text: '测试中…' }
  update(tests, (old) => ({ ...old, [key]: pending }))
  let ok = false
  let text: string
  try {
    const result = await plugin.request('source.test', ref, SLOW)
    ok = result.ok
    text = result.message + '（' + (result.ms / 1000).toFixed(1) + ' 秒）'
  } catch {
    text = '测试未完成，请检查连接后重试。'
  }
  update(tests, (old) => old[key] !== pending ? old : { ...old, [key]: { ...pending, ok, text } })
}

const setPick = (key: string, ref: ModelRef) => update(picks, (old) => ({ ...old, [key]: ref }))

async function saveModel(slot: Slot, ref: ModelRef | null) {
  const pending = read(picks)[slot]
  const selection = ref && { sourceId: ref.sourceId, model: ref.model.trim() }
  if (pending && selection && (selection.model !== pending.model || selection.sourceId !== pending.sourceId)) {
    setPick(slot, selection)
  }
  const editing = read(picks)[slot]
  const saved = await save({ [slot]: selection })
  if (saved && editing && read(picks)[slot] === editing) update(picks, ({ [slot]: _, ...rest }) => rest)
}

export function setup(ctx: PanelContext) {
  ctx.subscriptions.push(plugin.on('state.changed', (next) => set(state, next)))
  refresh().then(() => {
    const settings = read(state)?.settings
    for (const id of new Set([settings?.primary?.sourceId, settings?.fallback?.sourceId])) if (id) loadModels(id)
  })
}

// ---------------------------------------------------------------- pieces

function modelChoices(list: ModelList | undefined, current: string) {
  const models = list?.models ?? []
  // Orca draws at most 500 options; the rest can be typed.
  const shown = current && !models.includes(current) ? [current, ...models] : models
  return shown.slice(0, 500).map((model) => ({ value: model, label: model }))
}

function listStatus(list: ModelList | undefined) {
  if (list?.loading) return <Spinner label="正在读取模型列表" />
  if (list?.error) return <Text tone="danger" size="sm">{list.error}</Text>
  if (list && !list.models.length) return <Text muted size="sm">没读到模型，可以直接手填模型名。</Text>
  return null
}

function testStatus(result: Test | undefined, ref: ModelRef) {
  if (!result?.text || result.target !== testTarget(ref)) return null
  return <Text size="sm" muted={result.ok === undefined} tone={result.ok === undefined ? undefined : result.ok ? 'success' : 'danger'}>{result.text}</Text>
}

function modelPicker(slot: Slot, title: string, { settings, sources }: PanelState) {
  const saved = settings[slot]
  const pick = read(picks)[slot] ?? saved ?? { sourceId: 'none', model: '' }
  const list = read(lists)[pick.sourceId]
  const chosen = pick.sourceId !== 'none'
  const source = sources.find((s) => s.id === pick.sourceId)
  const dirty = chosen && (pick.sourceId !== saved?.sourceId || pick.model !== saved.model)
  const choose = (sourceId: string) => {
    if (sourceId === pick.sourceId) return
    if (sourceId === 'none') return saveModel(slot, null)
    setPick(slot, { sourceId, model: '' })
    return loadModels(sourceId)
  }
  return (
    <Card title={title}>
      <Stack gap="sm">
        <Select
          label={`${title.slice(0, 2)}来源`}
          value={pick.sourceId}
          options={[
            ...(slot === 'fallback' ? [{ value: 'none', label: '不用备用' }] : []),
            ...sources.map((s) => ({ value: s.id, label: `${s.name}${s.costly ? '（开销大）' : ''}${s.builtIn && !s.available ? '（本机没找到）' : ''}` }))
          ]}
          onChange={choose}
        />
        {source?.costly ? <Text tone="warning" size="sm">这个来源每次调用自带一万多 token，常用会很费额度。</Text> : null}
        {chosen && list?.models.length ? (
          <Select label={title} placeholder="选一个模型" value={pick.model} options={modelChoices(list, pick.model)} onChange={(model) => saveModel(slot, { ...pick, model })} />
        ) : null}
        {chosen ? (
          <Input label="列表里没有？手动填模型名" value={pick.model} onChange={(model) => setPick(slot, { ...pick, model })} onSubmit={() => pick.model.trim() && saveModel(slot, pick)} />
        ) : null}
        {dirty ? <Text tone="warning" size="sm">还没保存：选一个模型，或填好名字后点“用这个模型”。</Text> : null}
        {chosen ? (
          <Row gap="sm" wrap>
            {dirty ? <Button size="sm" disabled={!pick.model.trim()} onPress={() => saveModel(slot, pick)}>用这个模型</Button> : null}
            <Button size="sm" variant="outline" onPress={() => loadModels(pick.sourceId)}>读取模型列表</Button>
            <Button size="sm" variant="ghost" disabled={!pick.model.trim() || testing(slot, pick)} onPress={() => test(slot, pick)}>测试连接</Button>
          </Row>
        ) : null}
        {listStatus(list)}
        {testStatus(read(tests)[slot], pick)}
      </Stack>
    </Card>
  )
}

function modelTab(data: PanelState) {
  return (
    <Stack gap="md">
      {modelPicker('primary', '主用模型', data)}
      {modelPicker('fallback', '备用模型', data)}
      <Text muted size="sm">主用模型遇到断网、限流、额度用完、超时或没给结果时，自动换备用。密钥不对时不会换，会直接告诉你。</Text>
      <Select
        label="思考强度"
        value={data.settings.effort || 'default'}
        options={[{ value: 'default', label: '跟模型默认' }, { value: 'low', label: '低（快，省）' }, { value: 'medium', label: '中' }, { value: 'high', label: '高（慢，费）' }]}
        onChange={(value) => save({ effort: value === 'default' ? '' : (value as Settings['effort']) })}
      />
    </Stack>
  )
}

/** `alt+shift+e` → `Alt+Shift+E`; null when it is not a usable shortcut. */
function tidyHotkey(text: string): string | null {
  const parts = text.split('+').map((part) => part.trim())
  const key = parts.pop()!
  const held = ['Ctrl', 'Alt', 'Shift', 'Meta'].filter((name) => parts.some((part) => part.toLowerCase() === name.toLowerCase()))
  // Shift alone would swallow ordinary typing.
  if (held.length !== parts.length || !held.some((name) => name !== 'Shift') || !/^([a-z0-9]|f([1-9]|1[0-2]))$/i.test(key)) return null
  return [...held, key.toUpperCase()].join('+')
}

function contextTab({ settings }: PanelState) {
  const toggle = (key: 'projectContext' | 'historyCode' | 'globalRules' | 'askQuestions', label: string, description: string) => (
    <Stack gap="xs">
      <Switch label={label} checked={settings[key]} onChange={(value) => save({ [key]: value })} />
      <Text muted size="sm">{description}</Text>
    </Stack>
  )
  const extra = read(instructions) ?? settings.instructions
  const typed = read(hotkey) ?? settings.hotkey
  const tidy = tidyHotkey(typed)
  return (
    <Stack gap="md">
      <Select
        label="增强力度"
        value={settings.level}
        options={[{ value: 'ask', label: '每次弹窗让我选' }, { value: 'light', label: '轻度润色：只理顺语句' }, { value: 'medium', label: '适度增强：补上缺的关键点' }, { value: 'detailed', label: '详细扩写：写成完整需求' }]}
        onChange={(value) => save({ level: value as Settings['level'] })}
      />
      {toggle('askQuestions', '缺信息时先问我', '只有你知道、又会影响结果的事，弹窗问最多 3 题，可以跳过。')}
      {toggle('projectContext', '带上项目信息', '规则文件、目录结构、用到的技术、还没提交的改动。')}
      <Field label="带上聊天记录" description="让“刚才第二种”这类说法能被看懂。">
        <RadioGroup
          label="带上聊天记录"
          labelHidden
          value={settings.history}
          options={[{ value: 'off', label: '不带' }, { value: 'auto', label: '自动：草稿长或提到“刚才、上面”时才带' }, { value: 'always', label: '每次都带' }]}
          onChange={(value) => save({ history: value as Settings['history'] })}
        />
      </Field>
      {settings.history === 'off' ? null : (
        <Stack gap="md">
          <Slider label="最多带几轮对话" min={1} max={20} step={1} showValue value={settings.historyTurns} onChange={(value) => save({ historyTurns: value })} />
          <Slider label="聊天记录最多多少字" min={1000} max={64000} step={1000} showValue value={settings.historyMaxChars} onChange={(value) => save({ historyMaxChars: value })} />
          {toggle('historyCode', '聊天记录保留代码块', '关掉可以省一些额度。')}
        </Stack>
      )}
      {toggle('globalRules', '带上全局规则', '你给 AI 助手写的全局约定，一起作为改写参考。')}
      <Field label="额外要求" description="比如“用中文”“写短一点”。最多 1000 字。">
        <Stack gap="sm">
          <Textarea label="额外要求" labelHidden rows={4} maxLength={1000} value={extra} onChange={(value) => set(instructions, value)} />
          {extra === settings.instructions ? null : (
            <Row>
              <Button size="sm" onPress={() => save({ instructions: extra }).then((ok) => { if (ok && read(instructions) === extra) set(instructions, null) })}>保存要求</Button>
            </Row>
          )}
        </Stack>
      </Field>
      <Field label="快捷键" description="像 Alt+Shift+E 这样写；清空就是不用快捷键。" error={tidy === null && typed.trim() ? '要带 Ctrl 或 Alt，再加一个字母、数字或 F1–F12。' : undefined}>
        <Stack gap="sm">
          <Input label="快捷键" labelHidden value={typed} placeholder="不用快捷键" onChange={(value) => set(hotkey, value)} />
          {typed === settings.hotkey ? null : (
            <Row>
              <Button size="sm" disabled={tidy === null && !!typed.trim()} onPress={() => save({ hotkey: typed.trim() ? tidy! : '' }).then((ok) => { if (ok && read(hotkey) === typed) set(hotkey, null) })}>保存快捷键</Button>
            </Row>
          )}
        </Stack>
      </Field>
    </Stack>
  )
}

const edit = (patch: Partial<Form>) => update(form, (old) => old && { ...old, ...patch })

async function saveSource({ apiKey, ...source }: Form, clearKey = false) {
  const input = { ...source, name: source.name.trim(), baseUrl: source.baseUrl.trim() }
  const saved = await attempt(() => plugin.request('source.save', clearKey ? { ...input, apiKey: '' } : apiKey ? { ...input, apiKey } : input))
  if (!saved) return
  set(form, null)
  await refresh()
  loadModels(saved.id)
}

async function removeSource(id: string) {
  set(removing, '')
  if (await attempt(() => plugin.request('source.remove', { id }))) await refresh()
}

function sourceForm(data: Form, sources: Source[]) {
  const ready = data.name.trim() && /^https?:\/\/\S+$/.test(data.baseUrl.trim())
  const hasKey = sources.find((s) => s.id === data.id)?.hasKey
  return (
    <Card title={data.id ? '修改来源' : '添加来源'}>
      <Stack gap="sm">
        <Input label="名称" value={data.name} maxLength={60} placeholder="随便起，认得出就行" onChange={(name) => edit({ name })} />
        <Select label="接口类型" value={data.kind} options={HTTP_KINDS} onChange={(kind) => edit({ kind: kind as SourceKind })} />
        <Input label="接口地址" value={data.baseUrl} placeholder={EXAMPLES[data.kind]} onChange={(baseUrl) => edit({ baseUrl })} />
        <Input label="密钥" type="password" value={data.apiKey} placeholder={hasKey ? '已保存，留空就不改；换了网站要重填' : '没有就留空'} onChange={(apiKey) => edit({ apiKey })} />
        <Row gap="sm" wrap>
          <Button size="sm" disabled={!ready} onPress={() => saveSource(data)}>保存</Button>
          <Button size="sm" variant="ghost" onPress={() => set(form, null)}>取消</Button>
          {hasKey ? <Button size="sm" variant="outline" tone="danger" disabled={!ready} onPress={() => saveSource(data, true)}>删除已存密钥</Button> : null}
        </Row>
      </Stack>
    </Card>
  )
}

function sourceRow(source: Source) {
  const list = read(lists)[source.id]
  const pick = read(picks)[source.id] ?? { sourceId: source.id, model: list?.models[0] ?? '' }
  return (
    <Collapsible title={source.name} description={source.builtIn ? (source.available ? '内置，本机已找到' : '内置，本机没找到') : source.baseUrl}>
      <Stack gap="sm">
        {source.costly || source.hasKey ? (
          <Row gap="sm">
            {source.costly ? <Badge tone="warning">开销大</Badge> : null}
            {source.hasKey ? <Badge>密钥已保存</Badge> : null}
          </Row>
        ) : null}
        <Row gap="sm" wrap>
          <Button size="sm" variant="outline" onPress={() => loadModels(source.id)}>读取模型列表</Button>
          {source.builtIn ? null : (
            <Button size="sm" variant="ghost" onPress={() => set(form, { id: source.id, name: source.name, kind: source.kind, baseUrl: source.baseUrl ?? '', apiKey: '' })}>修改</Button>
          )}
          {source.builtIn ? null : read(removing) === source.id ? (
            <Button size="sm" tone="danger" onPress={() => removeSource(source.id)}>确认删除</Button>
          ) : (
            <Button size="sm" variant="ghost" tone="danger" onPress={() => set(removing, source.id)}>删除</Button>
          )}
        </Row>
        {listStatus(list)}
        {list?.models.length ? (
          <Select label={`读到 ${list.models.length} 个模型`} value={pick.model} options={modelChoices(list, pick.model)} onChange={(model) => setPick(source.id, { sourceId: source.id, model })} />
        ) : null}
        <Input label="测试用的模型名" value={pick.model} placeholder="模型名" onChange={(model) => setPick(source.id, { sourceId: source.id, model })} />
        <Row>
          <Button size="sm" variant="outline" disabled={!pick.model.trim() || testing(source.id, pick)} onPress={() => test(source.id, pick)}>测试连接</Button>
        </Row>
        {testStatus(read(tests)[source.id], pick)}
      </Stack>
    </Collapsible>
  )
}

function sourceTab({ sources }: PanelState) {
  const data = read(form)
  return (
    <Stack gap="md">
      {sources.map(sourceRow)}
      {data ? sourceForm(data, sources) : (
        <Row>
          <Button size="sm" icon="add" onPress={() => set(form, { name: '', kind: 'openai', baseUrl: '', apiKey: '' })}>添加来源</Button>
        </Row>
      )}
    </Stack>
  )
}

export default function Panel() {
  const current = read(state)
  const data = current && { ...current, settings: { ...current.settings, ...read(staged) } }
  const failed = read(problem)
  return (
    <Stack gap="md">
      {failed ? <Callout tone="danger">{failed}</Callout> : null}
      {!data ? (
        failed ? <Button variant="outline" onPress={refresh}>重试</Button> : <Spinner label="正在读取设置" />
      ) : (
        <Stack gap="md">
          {data.connection === 'no-port' ? (
            <Callout tone="warning" title="输入框里还没有增强按钮">
              <Text>请完全退出 Orca（托盘图标也要退出），再用带 --remote-debugging-port=0 的快捷方式打开。Orca 自动更新重启后常会这样。</Text>
            </Callout>
          ) : null}
          {data.connection === 'connecting' ? <Text muted size="sm">正在连接聊天页面…</Text> : null}
          <Tabs label="设置分类" defaultValue="model">
            <Tab value="model" label="模型">{modelTab(data)}</Tab>
            <Tab value="context" label="参考内容">{contextTab(data)}</Tab>
            <Tab value="sources" label="来源">{sourceTab(data)}</Tab>
          </Tabs>
        </Stack>
      )}
    </Stack>
  )
}
