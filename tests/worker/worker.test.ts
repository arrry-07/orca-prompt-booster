import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createBridge, isValidDebuggerUrl, type ConnectionState } from '../../src/bridge.ts'
import { findPort, type CdpClient, type Target } from '../../src/cdp.ts'
import { activateWithOptions, deactivate } from '../../src/main.ts'
import { BINDING, PAGE_GLOBAL, type PageMessage, type WorkerMessage } from '../../src/protocol.ts'
import { parsePageMessage, sanitizeSettings } from '../../src/settings.ts'

const orcaTesting: typeof import('orca/testing') | null = await import('orca/testing').catch(() => null)
const orcaTest = (name: string, fn: () => Promise<void> | void) =>
  test(name, { skip: !orcaTesting && 'requires orca plugin test' }, fn)

test('parsePageMessage validates untrusted page payloads strictly', () => {
  assert.equal(parsePageMessage('not-json'), null)
  assert.equal(parsePageMessage({ type: 'unknown' }), null)
  assert.deepEqual(parsePageMessage({ type: 'ready', locale: 'zh-CN' }), { type: 'ready', locale: 'zh-CN' })
  assert.deepEqual(parsePageMessage({ type: 'ready', locale: '<img>' }), { type: 'ready' })
  assert.equal(parsePageMessage({ type: 'enhance', requestId: '1', draft: 'hi', placeholders: -1, turns: [] }), null)
  assert.deepEqual(parsePageMessage({ type: 'enhance', requestId: '1', draft: 'hi', placeholders: 0, turns: [] }), {
    type: 'enhance',
    requestId: '1',
    draft: 'hi',
    placeholders: 0,
    turns: []
  })
  assert.equal(parsePageMessage({ type: 'set', settings: { level: 'light' } }), null)
  assert.equal(parsePageMessage({ type: 'set', settings: { history: 'always' } }), null)
  assert.equal(parsePageMessage({ type: 'set', settings: { projectContext: false } }), null)
  const validSet = parsePageMessage(JSON.stringify({ type: 'set', settings: { history: true, historyTurns: 99 } }))
  assert.deepEqual(validSet, { type: 'set', settings: { history: true, historyTurns: 20 } })
})

test('sanitizeSettings drops legacy level/askQuestions and migrates legacy history strings', () => {
  const fromAlways = sanitizeSettings({ level: 'detailed', askQuestions: true, history: 'always' })
  assert.equal('level' in fromAlways, false)
  assert.equal('askQuestions' in fromAlways, false)
  assert.equal(fromAlways.history, true)

  assert.equal(sanitizeSettings({ history: 'auto' }).history, false)
  assert.equal(sanitizeSettings({ history: 'off' }).history, false)
  assert.equal(sanitizeSettings({ history: true }).history, true)
})

test('findPort returns null when recorded DevToolsActivePort is dead and no fallback pid is live', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-port-'))
  try {
    writeFileSync(join(dir, 'DevToolsActivePort'), '1\n/devtools/browser/dead\n', 'utf8')
    const port = await findPort(dir, 999999)
    assert.equal(port, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bridge injects into renderer pages, handles new windows, reconnects on close, and calls dispose() on stop', async () => {
  const scripts: string[] = []
  const bindingHandlers: Array<(event: any) => void> = []
  const closeHandlers: Array<() => void> = []
  const messages: PageMessage[] = []
  const statuses: ConnectionState[] = []
  let disposeCalled = 0

  const makeClient = (): CdpClient => ({
    async send<T = any>(method: string, params?: object) {
      const p = params as Record<string, unknown> | undefined
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'id-1' } as T
      if (method === 'Runtime.evaluate') {
        const expr = String(p?.expression ?? '')
        if (expr.includes('dispose')) disposeCalled += 1
        scripts.push(expr)
      }
      return {} as T
    },
    on(event, handler) {
      if (event === 'Runtime.bindingCalled') bindingHandlers.push(handler)
    },
    onClose(handler) {
      closeHandlers.push(handler)
    },
    close() {}
  })

  const targets: Target[] = [
    { id: 't1', type: 'page', title: 'Orca', url: 'file:///C:/Apps/Orca/renderer/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9999/1' },
    { id: 'skip', type: 'iframe', title: 'Other', url: 'https://example.com', webSocketDebuggerUrl: 'ws://127.0.0.1:9999/2' }
  ]

  const bridge = createBridge({
    userDataDir: 'unused',
    pageDir: 'unused',
    onMessage: (_id, msg) => messages.push(msg),
    onStatus: (s) => statuses.push(s),
    log: () => {},
    findPortFn: async () => 9999,
    listTargetsFn: async () => targets,
    connectFn: async () => makeClient(),
    readAssetsFn: async () => ({ css: '.pb{}', js: 'window.__ok=1;' }),
    backoffBaseMs: 20,
    backoffMaxMs: 60,
    scanIntervalMs: 5000
  })

  bridge.start()
  await new Promise((r) => setTimeout(r, 40))
  assert.ok(statuses.includes('connected'))
  assert.ok(scripts.some((s) => s.includes('.pb{}') && s.includes('window.__ok=1;')))

  bindingHandlers[0]?.({ name: BINDING, payload: JSON.stringify({ type: 'ready' }) })
  bindingHandlers[0]?.({ name: BINDING, payload: '{"bad":true}' })
  assert.deepEqual(messages, [{ type: 'ready' }])

  // Simulate disconnect and ensure status drops to connecting
  closeHandlers[0]?.()
  await new Promise((r) => setTimeout(r, 80))
  assert.ok(statuses.includes('connecting'))

  await bridge.stop()
  assert.ok(disposeCalled >= 1)
})

test('isValidDebuggerUrl restricts CDP connections to ws: loopback on the expected port', () => {
  assert.equal(isValidDebuggerUrl('ws://127.0.0.1:9999/devtools/page/1', 9999), true)
  assert.equal(isValidDebuggerUrl('ws://localhost:9999/devtools/page/1', 9999), true)
  assert.equal(isValidDebuggerUrl('ws://[::1]:9999/devtools/page/1', 9999), true)
  assert.equal(isValidDebuggerUrl('wss://127.0.0.1:9999/devtools/page/1', 9999), false)
  assert.equal(isValidDebuggerUrl('ws://127.0.0.1:8888/devtools/page/1', 9999), false)
  assert.equal(isValidDebuggerUrl('ws://192.168.1.10:9999/devtools/page/1', 9999), false)
  assert.equal(isValidDebuggerUrl('ws://evil.example.com:9999/devtools/page/1', 9999), false)
  assert.equal(isValidDebuggerUrl(undefined, 9999), false)
})

orcaTest('worker keeps secrets strictly in orca.secrets, updates status bar on no-port, and cancels enhance', async () => {
  const { mockHost, mountWorker } = orcaTesting!
  const apiKey = 'sk-never-leak-this-secret-987654321'
  const hooks: {
    onMessage?: (targetId: string, msg: PageMessage) => void
    onStatus?: (state: ConnectionState) => void
  } = {}
  const sent: WorkerMessage[] = []

  const fakeFetch: typeof fetch = async (url) => {
    if (String(url).endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'group/minimax-m4' }] }), { status: 200 })
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
      usage: { total_tokens: 12 }
    }), { status: 200 })
  }

  const host = mockHost()
  const worker = await mountWorker(
    {
      default: (orca) =>
        activateWithOptions(orca, {
          fetcher: fakeFetch,
          detectBuiltInsFn: async () => ({ magpie: { available: true, models: ['group/minimax-m4'] }, claude: false, codex: false, agy: false }),
          createBridgeFn: (opts) => {
            hooks.onMessage = opts.onMessage
            hooks.onStatus = opts.onStatus
            return {
              start() {
                opts.onStatus('no-port')
              },
              async stop() {},
              broadcast(msg) {
                sent.push(msg)
              },
              sendTo(_id, msg) {
                sent.push(msg)
              }
            }
          }
        }),
      deactivate
    },
    { host }
  )

  const statusUpdates = host.callsOf('statusBar.update')
  assert.ok(statusUpdates.some((c) => JSON.stringify(c).includes('--remote-debugging-port=0')))

  const saved = await worker.request('source.save', {
    name: 'My Relay',
    kind: 'openai',
    baseUrl: 'https://api.example.com/v1',
    apiKey
  })
  assert.equal(saved.hasKey, true)
  assert.ok(!JSON.stringify(saved).includes(apiKey))
  assert.ok(!JSON.stringify(host.data().storage).includes(apiKey))
  assert.equal(host.data().secrets[`key:${saved.id}`], apiKey)

  // Editing keeps the key on the same host; another host never receives it.
  const edit = { id: saved.id, name: 'My Relay', kind: 'openai' as const }
  assert.equal((await worker.request('source.save', { ...edit, baseUrl: 'https://api.example.com/v2' })).hasKey, true)
  assert.equal((await worker.request('source.save', { ...edit, baseUrl: 'https://other.example.net/v1' })).hasKey, false)
  assert.equal(host.data().secrets[`key:${saved.id}`], undefined)
  await worker.request('source.save', { ...edit, baseUrl: 'https://api.example.com/v1', apiKey })

  const state = await worker.request('state.get', {})
  assert.ok(!JSON.stringify(state).includes(apiKey))
  assert.equal(state.connection, 'no-port')

  // Opening the in-chat menu loads the models of every source, not just the ones in use.
  hooks.onMessage?.('t1', { type: 'ready' })
  await new Promise((r) => setTimeout(r, 40))
  const menu = sent.filter((m) => m.type === 'config').at(-1)
  assert.ok(menu?.type === 'config' && menu.models.some((m) => m.sourceId === saved.id && m.model === 'group/minimax-m4'))

  // Verify cancel message never leaks draft to logs
  const draftText = 'MY_PRIVATE_DRAFT_TOKEN_XYZ'
  hooks.onMessage?.('t1', {
    type: 'enhance',
    requestId: 'r-cancel',
    draft: draftText,
    placeholders: 0,
    turns: []
  })
  hooks.onMessage?.('t1', { type: 'cancel', requestId: 'r-cancel' })
  await new Promise((r) => setTimeout(r, 40))

  assert.ok(!worker.logs.some((line) => line.includes(draftText)))
  assert.ok(!worker.logs.some((line) => line.includes(apiKey)))
  assert.deepEqual(worker.refusals, [])

  hooks.onStatus?.('connected')
  await worker.deactivate()
  assert.ok(PAGE_GLOBAL.length > 0)
})

orcaTest('the worker speaks the language the page reports, and remembers it', async () => {
  const { mockHost, mountWorker } = orcaTesting!
  let receive!: (targetId: string, msg: PageMessage) => void
  const sent: WorkerMessage[] = []
  const host = mockHost({ storage: { locale: 'zh-CN' } })
  const worker = await mountWorker({
    default: (orca) => activateWithOptions(orca, {
      fetcher: async () => new Response('{}', { status: 500 }),
      detectBuiltInsFn: async () => ({ magpie: { available: false, models: [] }, claude: false, codex: false, agy: false }),
      createBridgeFn: (opts) => {
        receive = opts.onMessage
        return { start: () => opts.onStatus('no-port'), async stop() {}, broadcast() {}, sendTo: (_id, msg) => sent.push(msg) }
      }
    }),
    deactivate
  }, { host })
  const status = () => JSON.stringify(host.callsOf('statusBar.update').at(-1))
  const empty = async () => {
    receive('t1', { type: 'enhance', requestId: 'r', draft: ' ', placeholders: 0, turns: [] })
    await new Promise((r) => setTimeout(r, 40))
    const last = sent.at(-1)
    return last?.type === 'result' && last.result.status === 'error' ? last.result.message : ''
  }
  try {
    assert.match(status(), /需重开/)
    assert.match(await empty(), /草稿是空的/)
    receive('t1', { type: 'ready', locale: 'en' })
    await new Promise((r) => setTimeout(r, 40))
    assert.match(status(), /reopen Orca/)
    assert.match(await empty(), /The draft is empty/)
    assert.equal(host.data().storage.locale, 'en')
    await worker.request('state.get', { locale: 'zh-CN' })
    assert.match(status(), /需重开/)
  } finally {
    await worker.deactivate()
  }
})

orcaTest('CLI checks mount the worker without connecting to the real desktop or probing providers', async () => {
  const { mockHost, mountWorker } = orcaTesting!
  const host = mockHost()
  let requests = 0
  const worker = await mountWorker({
    default: (orca) => activateWithOptions(orca, {
      fetcher: async () => { requests++; throw new Error('unexpected provider probe') }
    }),
    deactivate
  }, { host })
  try {
    const state = await worker.request('state.get', {})
    assert.equal(state.connection, 'no-port')
    assert.equal(host.callsOf('statusBar.update').length, 0)
    assert.equal(requests, 0)
  } finally {
    await worker.deactivate()
  }
})

orcaTest('bursting model and menu edits merge without redundant writes or broadcasts', async () => {
  const { mockHost, mountWorker } = orcaTesting!
  const host = mockHost()
  let receive!: (targetId: string, msg: PageMessage) => void
  const configs: WorkerMessage[] = []
  const worker = await mountWorker({
    default: (orca) => activateWithOptions(orca, {
      createBridgeFn: (opts) => {
        receive = opts.onMessage
        return { start() {}, async stop() {}, sendTo() {}, broadcast(msg) { configs.push(msg) } }
      }
    }),
    deactivate
  }, { host })
  try {
    const initial = await worker.request('state.get', {})
    const writes = () => host.callsOf('storage.set').length
    const before = writes()
    const sent = configs.length
    await Promise.all(Array.from({ length: 30 }, () => worker.request('settings.set', { primary: initial.settings.primary })))
    assert.equal(writes(), before)
    assert.equal(configs.length, sent)

    const requests = Array.from({ length: 30 }, (_, index) =>
      worker.request('settings.set', { primary: { sourceId: 'magpie', model: 'test/' + index } })
    )
    receive('test', { type: 'set', settings: { historyTurns: 12 } })
    await Promise.all(requests)
    const { settings } = await worker.request('state.get', {})
    assert.equal(settings.primary?.model, 'test/29')
    assert.equal(settings.historyTurns, 12)
    assert.deepEqual(settings.fallback, initial.settings.fallback)
    assert.equal(writes(), before + 1)
    assert.equal(configs.length, sent + 1)
    assert.deepEqual(host.data().storage.settings, settings)
  } finally {
    await worker.deactivate()
  }
})

orcaTest('failed settings writes leave the committed model intact and can be retried', async () => {
  const { mockHost, mountWorker } = orcaTesting!
  const host = mockHost({ results: { 'storage.set': () => { throw new Error('write failed') } } })
  const worker = await mountWorker({ default: (orca) => activateWithOptions(orca), deactivate }, { host })
  try {
    const initial = await worker.request('state.get', {})
    const patch = { primary: { sourceId: 'magpie', model: 'test/new' } }
    await assert.rejects(worker.request('settings.set', patch))
    assert.deepEqual((await worker.request('state.get', {})).settings, initial.settings)
    host.respond('storage.set', { ok: true })
    assert.deepEqual((await worker.request('settings.set', patch)).primary, patch.primary)
    assert.equal(host.callsOf('storage.set').length, 2)
  } finally {
    await worker.deactivate()
  }
})

orcaTest('only overlapping connection tests for the same source and model share a call', async () => {
  const { mockHost, mountWorker } = orcaTesting!
  let calls = 0
  const host = mockHost()
  const worker = await mountWorker({
    default: (orca) => activateWithOptions(orca, {
      detectBuiltInsFn: async () => ({ magpie: { available: true, models: ['a', 'b'] }, claude: false, codex: false, agy: false }),
      fetcher: async () => {
        calls++
        await new Promise((resolve) => setTimeout(resolve, 20))
        return Response.json({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] })
      }
    }),
    deactivate
  }, { host })
  try {
    await worker.request('state.get', {})
    const check = (model: string) => worker.request('source.test', { sourceId: 'magpie', model })
    const replies = await Promise.all([...Array.from({ length: 8 }, () => check('a')), check('b')])
    assert.ok(replies.every((reply) => reply.ok))
    assert.equal(calls, 2)
    assert.ok((await check('a')).ok)
    assert.equal(calls, 3)
  } finally {
    await worker.deactivate()
  }
})

orcaTest('profiles.reload clears cache, returns refreshed snapshot, and broadcasts modelPatterns in config', async () => {
  const { mockHost, mountWorker } = orcaTesting!
  const host = mockHost()
  const broadcasts: WorkerMessage[] = []
  const worker = await mountWorker({
    default: (orca) => activateWithOptions(orca, {
      createBridgeFn: () => ({ start() {}, async stop() {}, sendTo() {}, broadcast(msg) { broadcasts.push(msg) } })
    }),
    deactivate
  }, { host })
  try {
    const before = broadcasts.length
    const reloaded = await worker.request('profiles.reload', {})
    assert.equal(reloaded.modelProfiles?.loaded, true)
    assert.ok((reloaded.modelProfiles?.profiles.length ?? 0) >= 1)
    assert.equal(broadcasts.length, before + 1)
    const last = broadcasts.at(-1)
    assert.ok(last && last.type === 'config' && Array.isArray(last.modelPatterns) && last.modelPatterns.length > 0)
  } finally {
    await worker.deactivate()
  }
})
