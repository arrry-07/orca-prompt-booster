// Settings panel: which model rewrites, what goes along with the draft, and the model sources.
import {
  atom, Badge, Button, Callout, Card, Collapsible, env, Field, Input, plugin, RadioGroup, read, Row, Select,
  set, Slider, Spinner, Stack, Switch, Tab, Tabs, Text, Textarea, update, type PanelContext
} from 'orca'
import { setLocale, t } from './i18n.ts'
import type { ModelRef, PanelState, Settings, Source, SourceKind } from './protocol.ts'

type Slot = 'primary' | 'fallback'
type ModelList = { models: string[]; error?: string; loading?: boolean }
type Test = { target: string; ok?: boolean; text: string }
type Form = { id?: string; name: string; kind: SourceKind; baseUrl: string; apiKey: string }

const SLOW = { timeoutMs: 100_000 } // the local CLIs take up to 90 s
const httpKinds = () => [
  { value: 'openai', label: t('OpenAI 兼容（中转站、免费 API 大多是这种）', 'OpenAI-compatible (most relays and free APIs)') },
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
    set(problem, t(`没有成功：${(error as Error).message}`, `That didn’t work: ${(error as Error).message}`))
  }
}

const refresh = () => attempt(async () => set(state, await plugin.request('state.get', { locale: env.locale })))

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
  const pending = { target: testTarget(ref), text: t('测试中…', 'Testing…') }
  update(tests, (old) => ({ ...old, [key]: pending }))
  let ok = false
  let text: string
  try {
    const result = await plugin.request('source.test', ref, SLOW)
    ok = result.ok
    const seconds = (result.ms / 1000).toFixed(1)
    text = result.message + t(`（${seconds} 秒）`, ` (${seconds} s)`)
  } catch {
    text = t('测试未完成，请检查连接后重试。', 'The test didn’t finish. Check the connection and try again.')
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
  if (list?.loading) return <Spinner label={t('正在读取模型列表', 'Loading models')} />
  if (list?.error) return <Text tone="danger" size="sm">{list.error}</Text>
  if (list && !list.models.length) return <Text muted size="sm">{t('没读到模型，可以直接手填模型名。', 'No models found. You can type a model name instead.')}</Text>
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
          label={slot === 'primary' ? t('主用来源', 'Main source') : t('备用来源', 'Fallback source')}
          value={pick.sourceId}
          options={[
            ...(slot === 'fallback' ? [{ value: 'none', label: t('不用备用', 'No fallback') }] : []),
            ...sources.map((s) => ({ value: s.id, label: `${s.name}${s.costly ? t('（开销大）', ' (costly)') : ''}${s.builtIn && !s.available ? t('（本机没找到）', ' (not found here)') : ''}` }))
          ]}
          onChange={choose}
        />
        {source?.costly ? <Text tone="warning" size="sm">{t('这个来源每次调用自带一万多 token，常用会很费额度。', 'Every call to this source adds more than ten thousand tokens of its own, which uses up quota quickly.')}</Text> : null}
        {chosen && list?.models.length ? (
          <Select label={title} placeholder={t('选一个模型', 'Pick a model')} value={pick.model} options={modelChoices(list, pick.model)} onChange={(model) => saveModel(slot, { ...pick, model })} />
        ) : null}
        {chosen ? (
          <Input label={t('列表里没有？手动填模型名', 'Not in the list? Type a model name')} value={pick.model} onChange={(model) => setPick(slot, { ...pick, model })} onSubmit={() => pick.model.trim() && saveModel(slot, pick)} />
        ) : null}
        {dirty ? <Text tone="warning" size="sm">{t('还没保存：选一个模型，或填好名字后点“用这个模型”。', 'Not saved yet. Pick a model, or type a name and press “Use this model”.')}</Text> : null}
        {chosen ? (
          <Row gap="sm" wrap>
            {dirty ? <Button size="sm" disabled={!pick.model.trim()} onPress={() => saveModel(slot, pick)}>{t('用这个模型', 'Use this model')}</Button> : null}
            <Button size="sm" variant="outline" onPress={() => loadModels(pick.sourceId)}>{t('读取模型列表', 'Load models')}</Button>
            <Button size="sm" variant="ghost" disabled={!pick.model.trim() || testing(slot, pick)} onPress={() => test(slot, pick)}>{t('测试连接', 'Test connection')}</Button>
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
      {modelPicker('primary', t('主用模型', 'Main model'), data)}
      {modelPicker('fallback', t('备用模型', 'Fallback model'), data)}
      <Text muted size="sm">{t('主用模型遇到断网、限流、额度用完、超时或没给结果时，自动换备用。密钥不对时不会换，会直接告诉你。', 'The fallback takes over when the main model is offline, rate-limited, out of quota, too slow or returns nothing. It doesn’t take over for a wrong API key; you are told instead.')}</Text>
      <Select
        label={t('思考强度', 'Reasoning effort')}
        value={data.settings.effort || 'default'}
        options={[{ value: 'default', label: t('跟模型默认', 'Model default') }, { value: 'low', label: t('低（快，省）', 'Low (fast, cheap)') }, { value: 'medium', label: t('中', 'Medium') }, { value: 'high', label: t('高（慢，费）', 'High (slow, costly)') }]}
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
        label={t('增强力度', 'Level')}
        value={settings.level}
        options={[{ value: 'ask', label: t('每次弹窗让我选', 'Ask me each time') }, { value: 'light', label: t('轻度润色：只理顺语句', 'Light: tidy the wording') }, { value: 'medium', label: t('适度增强：补上缺的关键点', 'Medium: fill key gaps') }, { value: 'detailed', label: t('详细扩写：写成完整需求', 'Detailed: write a full request') }]}
        onChange={(value) => save({ level: value as Settings['level'] })}
      />
      {toggle('askQuestions', t('缺信息时先问我', 'Ask when something is missing'), t('只有你知道、又会影响结果的事，弹窗问最多 3 题，可以跳过。', 'A popup asks at most three questions that only you can answer and that change the result. You can skip them.'))}
      {toggle('projectContext', t('带上项目信息', 'Include project facts'), t('规则文件、目录结构、用到的技术、还没提交的改动。', 'Rule files, folder structure, tech stack and uncommitted changes.'))}
      <Field label={t('带上聊天记录', 'Include chat history')} description={t('让“刚才第二种”这类说法能被看懂。', 'So that “the second option” can be understood.')}>
        <RadioGroup
          label={t('带上聊天记录', 'Include chat history')}
          labelHidden
          value={settings.history}
          options={[{ value: 'off', label: t('不带', 'Never') }, { value: 'auto', label: t('自动：草稿长或提到“刚才、上面”时才带', 'Automatic: when the draft is long or refers to earlier messages') }, { value: 'always', label: t('每次都带', 'Always') }]}
          onChange={(value) => save({ history: value as Settings['history'] })}
        />
      </Field>
      {settings.history === 'off' ? null : (
        <Stack gap="md">
          <Slider label={t('最多带几轮对话', 'Maximum turns')} min={1} max={20} step={1} showValue value={settings.historyTurns} onChange={(value) => save({ historyTurns: value })} />
          <Slider label={t('聊天记录最多多少字', 'Maximum characters')} min={1000} max={64000} step={1000} showValue value={settings.historyMaxChars} onChange={(value) => save({ historyMaxChars: value })} />
          {toggle('historyCode', t('聊天记录保留代码块', 'Keep code blocks in the history'), t('关掉可以省一些额度。', 'Turn this off to save tokens.'))}
        </Stack>
      )}
      {toggle('globalRules', t('带上全局规则', 'Include global rules'), t('你给 AI 助手写的全局约定，一起作为改写参考。', 'The rules you wrote for your AI assistants in your home folder, used as reference.'))}
      <Field label={t('额外要求', 'Extra instructions')} description={t('比如“用中文”“写短一点”。最多 1000 字。', 'For example “write in English” or “keep it short”. At most 1,000 characters.')}>
        <Stack gap="sm">
          <Textarea label={t('额外要求', 'Extra instructions')} labelHidden rows={4} maxLength={1000} value={extra} onChange={(value) => set(instructions, value)} />
          {extra === settings.instructions ? null : (
            <Row>
              <Button size="sm" onPress={() => save({ instructions: extra }).then((ok) => { if (ok && read(instructions) === extra) set(instructions, null) })}>{t('保存要求', 'Save instructions')}</Button>
            </Row>
          )}
        </Stack>
      </Field>
      <Field label={t('快捷键', 'Shortcut')} description={t('像 Alt+Shift+E 这样写；清空就是不用快捷键。', 'Write it like Alt+Shift+E. Leave it empty for no shortcut.')} error={tidy === null && typed.trim() ? t('要带 Ctrl 或 Alt，再加一个字母、数字或 F1–F12。', 'Use Ctrl or Alt plus a letter, a number or F1–F12.') : undefined}>
        <Stack gap="sm">
          <Input label={t('快捷键', 'Shortcut')} labelHidden value={typed} placeholder={t('不用快捷键', 'No shortcut')} onChange={(value) => set(hotkey, value)} />
          {typed === settings.hotkey ? null : (
            <Row>
              <Button size="sm" disabled={tidy === null && !!typed.trim()} onPress={() => save({ hotkey: typed.trim() ? tidy! : '' }).then((ok) => { if (ok && read(hotkey) === typed) set(hotkey, null) })}>{t('保存快捷键', 'Save shortcut')}</Button>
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
    <Card title={data.id ? t('修改来源', 'Edit source') : t('添加来源', 'Add source')}>
      <Stack gap="sm">
        <Input label={t('名称', 'Name')} value={data.name} maxLength={60} placeholder={t('随便起，认得出就行', 'Any name you will recognize')} onChange={(name) => edit({ name })} />
        <Select label={t('接口类型', 'API type')} value={data.kind} options={httpKinds()} onChange={(kind) => edit({ kind: kind as SourceKind })} />
        <Input label={t('接口地址', 'Base URL')} value={data.baseUrl} placeholder={EXAMPLES[data.kind]} onChange={(baseUrl) => edit({ baseUrl })} />
        <Input label={t('密钥', 'API key')} type="password" value={data.apiKey} placeholder={hasKey ? t('已保存，留空就不改；换了网站要重填', 'Saved. Leave empty to keep it; enter it again for a new host') : t('没有就留空', 'Leave empty if there is none')} onChange={(apiKey) => edit({ apiKey })} />
        <Row gap="sm" wrap>
          <Button size="sm" disabled={!ready} onPress={() => saveSource(data)}>{t('保存', 'Save')}</Button>
          <Button size="sm" variant="ghost" onPress={() => set(form, null)}>{t('取消', 'Cancel')}</Button>
          {hasKey ? <Button size="sm" variant="outline" tone="danger" disabled={!ready} onPress={() => saveSource(data, true)}>{t('删除已存密钥', 'Remove saved key')}</Button> : null}
        </Row>
      </Stack>
    </Card>
  )
}

function sourceRow(source: Source) {
  const list = read(lists)[source.id]
  const pick = read(picks)[source.id] ?? { sourceId: source.id, model: list?.models[0] ?? '' }
  return (
    <Collapsible title={source.name} description={source.builtIn ? (source.available ? t('内置，本机已找到', 'Built in, found on this computer') : t('内置，本机没找到', 'Built in, not found on this computer')) : source.baseUrl}>
      <Stack gap="sm">
        {source.costly || source.hasKey ? (
          <Row gap="sm">
            {source.costly ? <Badge tone="warning">{t('开销大', 'Costly')}</Badge> : null}
            {source.hasKey ? <Badge>{t('密钥已保存', 'Key saved')}</Badge> : null}
          </Row>
        ) : null}
        <Row gap="sm" wrap>
          <Button size="sm" variant="outline" onPress={() => loadModels(source.id)}>{t('读取模型列表', 'Load models')}</Button>
          {source.builtIn ? null : (
            <Button size="sm" variant="ghost" onPress={() => set(form, { id: source.id, name: source.name, kind: source.kind, baseUrl: source.baseUrl ?? '', apiKey: '' })}>{t('修改', 'Edit')}</Button>
          )}
          {source.builtIn ? null : read(removing) === source.id ? (
            <Button size="sm" tone="danger" onPress={() => removeSource(source.id)}>{t('确认删除', 'Confirm removal')}</Button>
          ) : (
            <Button size="sm" variant="ghost" tone="danger" onPress={() => set(removing, source.id)}>{t('删除', 'Remove')}</Button>
          )}
        </Row>
        {listStatus(list)}
        {list?.models.length ? (
          <Select label={t(`读到 ${list.models.length} 个模型`, `${list.models.length} models found`)} value={pick.model} options={modelChoices(list, pick.model)} onChange={(model) => setPick(source.id, { sourceId: source.id, model })} />
        ) : null}
        <Input label={t('测试用的模型名', 'Model to test')} value={pick.model} placeholder={t('模型名', 'Model name')} onChange={(model) => setPick(source.id, { sourceId: source.id, model })} />
        <Row>
          <Button size="sm" variant="outline" disabled={!pick.model.trim() || testing(source.id, pick)} onPress={() => test(source.id, pick)}>{t('测试连接', 'Test connection')}</Button>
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
          <Button size="sm" icon="add" onPress={() => set(form, { name: '', kind: 'openai', baseUrl: '', apiKey: '' })}>{t('添加来源', 'Add source')}</Button>
        </Row>
      )}
    </Stack>
  )
}

export default function Panel() {
  setLocale(env.locale)
  const current = read(state)
  const data = current && { ...current, settings: { ...current.settings, ...read(staged) } }
  const failed = read(problem)
  return (
    <Stack gap="md">
      {failed ? <Callout tone="danger">{failed}</Callout> : null}
      {!data ? (
        failed ? <Button variant="outline" onPress={refresh}>{t('重试', 'Retry')}</Button> : <Spinner label={t('正在读取设置', 'Loading settings')} />
      ) : (
        <Stack gap="md">
          {data.connection === 'no-port' ? (
            <Callout tone="warning" title={t('输入框里还没有增强按钮', 'The button is not in the chat box yet')}>
              <Text>{t('请完全退出 Orca（托盘图标也要退出），再用带 --remote-debugging-port=0 的快捷方式打开。Orca 自动更新重启后常会这样。', 'Quit Orca completely, tray icon included, then open it from a shortcut with --remote-debugging-port=0. This often happens after Orca updates itself and restarts.')}</Text>
            </Callout>
          ) : null}
          {data.connection === 'connecting' ? <Text muted size="sm">{t('正在连接聊天页面…', 'Connecting to the chat page…')}</Text> : null}
          <Tabs label={t('设置分类', 'Settings')} defaultValue="model">
            <Tab value="model" label={t('模型', 'Models')}>{modelTab(data)}</Tab>
            <Tab value="context" label={t('参考内容', 'Context')}>{contextTab(data)}</Tab>
            <Tab value="sources" label={t('来源', 'Sources')}>{sourceTab(data)}</Tab>
          </Tabs>
        </Stack>
      )}
    </Stack>
  )
}
