// page/booster.js in a real headless Chrome on tools/mock.html; the editor there is a stand-in for Tiptap.
import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { openMock } from '../../tools/shoot.ts'

describe('page script', () => {
  let page: Awaited<ReturnType<typeof openMock>>
  let run: <T = any>(expression: string) => Promise<T>

  before(async () => {
    page = await openMock()
    run = page.run
  })
  after(() => page.close())
  beforeEach(() => page.load())

  const state = (n = 0) => run(`mock.button(${n}).dataset.state`)
  const text = (n = 0) => run(`mock.editor(${n}).getText()`)
  const doc = (n = 0) => run(`mock.editor(${n}).getJSON()`)
  const bubble = () => run(`document.querySelector('.pb-bubble:not([hidden])')?.textContent ?? ''`)
  const sent = (type: string) => run(`mock.sent.filter((m) => m.type === '${type}')`)
  const request = () => run('mock.lastRequest()')
  const reply = (prompt: string) => run(`mock.reply(mock.ok(${JSON.stringify(prompt)}))`)
  const withChips = `({ type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text: '看看 ' }, mock.chip('nativeChatFileReference', 'a.ts'), { type: 'text', text: ' 和 ' }, mock.chip('nativeChatImageReference', '图 1')] },
    { type: 'paragraph' },
    { type: 'paragraph', content: [{ type: 'text', text: '别动数据库' }] } ] })`
  const enhance = async (draft = `'帮我改一下'`, n = 0) => {
    await run(`mock.editor(${n}).type(${draft}); mock.button(${n}).click()`)
  }

  test('one button before Send; faded and inert while the draft is empty', async () => {
    assert.equal(await run(`document.querySelectorAll('.pb-box').length`), 1)
    assert.equal(await run(`document.querySelector('.pb-box').nextElementSibling.querySelector('button').ariaLabel`), '发送')
    assert.equal(await run(`mock.button().getAttribute('aria-disabled')`), 'true')
    await run('mock.button().click()')
    assert.deepEqual(await sent('enhance'), [])
    await run(`mock.editor().type('x')`)
    assert.equal(await run(`mock.button().getAttribute('aria-disabled')`), 'false')
    assert.equal(await run(`mock.button().offsetHeight === mock.scope().querySelector('[aria-label="开始听写"]').offsetHeight`), true)
  })

  test('markers go out, the nodes come back, restore returns the whole document', async () => {
    await run(`mock.config({ history: true })`)
    await enhance(withChips)
    const sentOut = await request()
    assert.equal(sentOut.draft, '看看 ⟦1⟧ 和 ⟦2⟧\n\n别动数据库')
    assert.equal(sentOut.placeholders, 2)
    assert.equal('level' in sentOut, false)
    assert.deepEqual(sentOut.turns, [{ role: 'user', text: '订单列表很慢' }, { role: 'assistant', text: '有两种办法：加索引，或分页。' }])
    assert.equal(await state(), 'busy')
    const original = await doc()

    await reply('检查 ⟦2⟧ 与 ⟦1⟧\n不要改数据库')
    assert.equal(await state(), 'done')
    const written = await doc()
    assert.deepEqual(written.content[0].content.map((node: any) => node.text ?? node.attrs.label), ['检查 ', '图 1', ' 与 ', 'a.ts'])
    assert.match(await bubble(), /group\/minimax-m4 · 1,834 token/)

    await run('mock.editor().commands.undo()') // what Ctrl+Z runs
    assert.deepEqual(await doc(), original)
    assert.equal(await state(), 'idle')
    await run('mock.editor().commands.undo()')
    await reply('无人认领的旧回复')
    await run(`mock.editor().commands.setContent(${JSON.stringify(written)})`)
    await run('mock.button().click()')
    assert.deepEqual(await doc(), original)
    assert.equal(await state(), 'idle')
  })

  test('a lost or repeated marker writes nothing', async () => {
    for (const prompt of ['只剩 ⟦1⟧', '⟦1⟧ ⟦1⟧', '⟦1⟧ ⟦3⟧']) {
      await enhance(withChips)
      const original = await doc()
      await reply(prompt)
      assert.deepEqual(await doc(), original)
      assert.equal(await state(), 'idle')
      assert.match(await bubble(), /标记对不上/)
    }
  })

  test('a draft edited meanwhile is kept until the person takes the result', async () => {
    await enhance()
    await run(`mock.editor().type('我改过的草稿')`)
    await reply('改写结果')
    assert.equal(await text(), '我改过的草稿')
    assert.equal(await state(), 'ready')
    assert.match(await bubble(), /已改好，点此使用/)
    await sleep(200)
    await run(`document.querySelector('.pb-use').click()`)
    assert.equal(await text(), '改写结果')
    await run('mock.button().click()')
    assert.equal(await text(), '我改过的草稿')
  })

  test('the result waits for its own chat', async () => {
    const show = (id: string, draft: string) => run(`mock.scope().dataset.nativeChatComposerScope = '${id}'; mock.editor().type('${draft}')`)
    await enhance(`'甲的草稿'`)
    await show('chat-b', '乙的草稿')
    await sleep(250)
    assert.equal(await state(), 'idle')
    await reply('甲的结果')
    assert.equal(await text(), '乙的草稿')
    assert.equal(await state(), 'idle')
    assert.equal(await bubble(), '')

    await show('chat-a', '甲的草稿')
    await sleep(250)
    assert.equal(await state(), 'ready')
    assert.match(await bubble(), /已改好/)
    await run('mock.button().click()')
    assert.equal(await text(), '甲的结果')
  })

  test('a result that arrives during IME composition waits', async () => {
    await enhance()
    await run(`mock.editor().view.composing = true`)
    await reply('改写结果')
    assert.equal(await text(), '帮我改一下')
    assert.equal(await state(), 'ready')
  })

  test('an unchanged draft offers no undo, and can be enhanced again', async () => {
    await enhance()
    await reply('帮我改一下')
    assert.equal(await state(), 'idle')
    assert.match(await bubble(), /没有改动/)
    await run('mock.button().click()')
    assert.equal((await sent('enhance')).length, 2)
  })

  test('history turns are omitted when history or projectContext is off', async () => {
    await enhance(`'默认'`)
    assert.deepEqual((await request()).turns, [])
    await run(`mock.reply(mock.ok('默认'))`)
    await run(`mock.config({ projectContext: false, history: true })`)
    await enhance(`'关闭项目上下文'`)
    assert.deepEqual((await request()).turns, [])
  })

  test('a very long chat still fits in one message', async () => {
    await run(`mock.config({ history: true }); (() => { const chat = document.querySelector('.chat'); chat['__reactFiber$mock'].child.memoizedProps.messages = Array.from({ length: 200 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', blocks: [{ type: 'text', text: i + 'x'.repeat(20000) }] })) })()`)
    await enhance()
    const { turns } = await request()
    assert.ok(JSON.stringify(turns).length < 600_000 && turns.length > 20)
    assert.ok(turns.at(-1).text.startsWith('199x'))
  })

  test('clicking again cancels; the late reply is ignored', async () => {
    await enhance()
    const first = await request()
    await run('mock.button().click()')
    assert.deepEqual(await sent('cancel'), [{ type: 'cancel', requestId: first.requestId }])
    await run(`mock.reply(mock.ok('太晚了'), ${JSON.stringify(first)})`)
    assert.equal(await text(), '帮我改一下')
    assert.equal(await state(), 'idle')
  })

  test('two chats side by side keep their own state', async () => {
    await run(`mock.addChat('chat-b')`)
    await sleep(250)
    assert.equal(await run(`document.querySelectorAll('.pb-box').length`), 2)
    await enhance(`'左边'`, 0)
    assert.equal(await state(1), 'idle')
    await enhance(`'右边'`, 1)
    await run(`mock.reply(mock.ok('右边改好了'))`)
    assert.equal(await state(0), 'busy')
    assert.equal(await state(1), 'done')
    assert.equal(await text(0), '左边')
    assert.equal(await text(1), '右边改好了')
  })

  test('a redrawn toolbar gets its button back before the next frame', async () => {
    await enhance()
    const restored = await run(`new Promise((done) => {
      document.querySelector('.pb-box').remove()
      queueMicrotask(() => done(document.querySelectorAll('.pb-box').length))
    })`)
    assert.equal(restored, 1)
    await run(`const bar = mock.scope().querySelector('[data-compact]'); bar.innerHTML = bar.innerHTML.replace(/<span class="pb-box".*?<\\/span>/s, '')`)
    await sleep(250)
    assert.equal(await run(`document.querySelectorAll('.pb-box').length`), 1)
    assert.equal(await state(), 'busy')
  })

  test('streaming replies do not make it redraw itself in a loop', async () => {
    await enhance()
    await reply('好了')
    await sleep(300)
    const changes = await run(`new Promise((done) => {
      let count = 0
      const watch = new MutationObserver((records) => (count += records.length))
      watch.observe(document.documentElement, { subtree: true, childList: true, attributes: true })
      setTimeout(() => done(count), 600)
    })`)
    assert.equal(changes, 0)
  })

  test('the shortcut works, but not for slash commands or during IME composition', async () => {
    const press = () => page.key('E', 'KeyE', 1 | 8)
    await run(`mock.editor().type('/clear'); mock.dom().focus()`)
    await press()
    assert.match(await bubble(), /不改写/)
    await run(`mock.editor().type('正在打字'); mock.editor().view.composing = true`)
    await press()
    assert.deepEqual(await sent('enhance'), [])
    await run(`mock.editor().view.composing = false`)
    await press()
    assert.equal((await sent('enhance')).length, 1)
    await press()
    assert.equal((await sent('cancel')).length, 1)
    await run(`mock.config({ hotkey: '' })`)
    await press()
    assert.equal((await sent('enhance')).length, 1)
  })

  test('the menu changes model, history and turns, has no levels, and closes with Escape', async () => {
    await run(`mock.dom().focus()`)
    await page.click('mock.caret()')
    assert.deepEqual(await run(`[...document.querySelectorAll('.pb-label')].map((el) => el.textContent)`), ['Magpie', 'Claude Code', 'Codex', 'Antigravity'])
    assert.equal(await run(`document.querySelectorAll('.pb-tag').length`), 2)
    assert.equal(await run(`document.querySelector('.pb-menu [data-key="light"]')`), null)
    assert.equal(await run('document.activeElement.textContent'), 'group/minimax-m4')
    await page.key('ArrowDown')
    assert.equal(await run('document.activeElement.textContent'), 'auto/deepseek-v4.1-flash')
    assert.equal(await run(`document.querySelector('[aria-label="多一轮"]').disabled`), true)
    await run(`document.querySelector('.pb-menu [data-key="on"]').click(); document.querySelector('[aria-label="多一轮"]').click()`)
    assert.deepEqual((await sent('set')).map((m: any) => m.settings), [{ history: true }, { historyTurns: 7 }])
    await run(`mock.config({ projectContext: false, history: true })`)
    assert.equal(await run(`document.querySelector('.pb-menu [data-key="on"]').disabled`), true)
    assert.equal(await run(`document.querySelector('[aria-label="多一轮"]').disabled`), true)
    await page.key('Escape')
    assert.equal(await run(`document.querySelectorAll('.pb-menu').length`), 0)
    assert.equal(await run('document.activeElement === mock.dom()'), true)
    await page.click('mock.caret()')
    await run(`document.querySelectorAll('.pb-item')[2].click()`)
    assert.deepEqual((await sent('set')).at(-1).settings, { primary: { sourceId: 'claude', model: 'haiku' } })
    assert.equal(await run(`document.querySelectorAll('.pb-menu').length`), 0)
  })

  test('history settings stay in view however many models there are', async () => {
    await page.click('mock.caret()')
    await run(`mock.config({}, Array.from({ length: 60 }, (_, i) => ({ sourceId: 'magpie', model: 'm' + i, label: 'm' + i, group: 'Magpie', costly: false })))`)
    const seen = await run(`(() => { const menu = document.querySelector('.pb-menu').getBoundingClientRect(), turns = document.querySelector('.pb-step').getBoundingClientRect(), list = document.querySelector('.pb-list'); return { inside: turns.bottom <= menu.bottom && turns.top >= menu.top, scrolls: list.scrollHeight > list.clientHeight } })()`)
    assert.deepEqual(seen, { inside: true, scrolls: true })
    await page.key('Escape')
  })

  test('a mouse click keeps the caret in the draft', async () => {
    await run(`mock.editor().type('草稿'); mock.dom().focus()`)
    await page.click('mock.button()')
    assert.equal(await state(), 'busy')
    assert.equal(await run('document.activeElement === mock.dom()'), true)
  })

  test('errors show above the card without moving anything, then go away', async () => {
    await enhance()
    const where = () => run('JSON.stringify(mock.button().getBoundingClientRect())')
    const before = await where()
    await run(`mock.reply({ status: 'error', code: 'network', message: '连不上模型服务，请检查网络后再试。' })`)
    assert.match(await bubble(), /连不上模型服务/)
    assert.equal(await where(), before)
    assert.equal(await run(`document.querySelector('.pb-bubble').getBoundingClientRect().bottom <= mock.scope().querySelector('.native-chat-composer-card').getBoundingClientRect().top`), true)
    await sleep(8300)
    assert.equal(await bubble(), '')
  })

  test('in English when Orca is, and it follows a change at once', async () => {
    const english = async (what: string) => {
      const seen = await run(`[...document.querySelectorAll('[data-pb]')].flatMap((el) => [el, ...el.querySelectorAll('*')]).filter((el) => el.localName !== 'style').flatMap((el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).concat(['aria-label', 'title', 'placeholder'].map((name) => el.getAttribute(name) ?? ''))).join('|')`)
      assert.doesNotMatch(seen, /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/, what)
      return seen as string
    }
    const label = () => run(`mock.button().getAttribute('aria-label')`)
    assert.equal(await label(), '先写点内容再增强')
    await run(`document.documentElement.lang = 'en'`)
    await sleep(200)
    assert.deepEqual((await sent('ready')).at(-1), { type: 'ready', locale: 'en' })
    assert.equal(await label(), 'Write something first')

    await run(`mock.editor().type('fix it')`)
    assert.equal(await label(), 'Enhance prompt (Alt+Shift+E)')
    await page.click('mock.caret()')
    assert.match(await english('menu'), /Chat history/)
    assert.equal(await run(`[...document.querySelectorAll('.pb-row')].every((row) => row.offsetHeight < 40 && row.lastElementChild.getBoundingClientRect().right <= row.getBoundingClientRect().right - 7)`), true)
    await page.key('Escape')
    await run(`mock.config({}, []); mock.caret().click()`)
    assert.match(await english('empty menu'), /No models yet/)
    await page.key('Escape')
    await run(`mock.button().click(); mock.editor().type('changed'); mock.reply(mock.ok('Fix it.'))`)
    assert.match(await english('ready'), /Rewrite ready/)
    await run(`mock.button().click()`)
    assert.equal(await label(), 'Restore my draft (Alt+Shift+E)')
    await run(`mock.editor().type('/clear'); mock.button().click()`)
    assert.match(await english('refused'), /not rewritten/)
  })

  test('dispose leaves nothing behind, and injecting again replaces the old copy', async () => {
    await page.inject()
    await run('mock.config()') // the worker answers the new copy's `ready`
    assert.equal(await run(`document.querySelectorAll('.pb-box').length`), 1)
    assert.equal(await run(`document.querySelectorAll('.pb-tip').length`), 1)
    await enhance()
    await run(`mock.caret().click(); window.__promptBooster.dispose(); mock.sent.length = 0`)
    assert.equal(await run(`document.querySelectorAll('[data-pb]').length`), 0)
    assert.equal(await run('typeof window.__promptBooster'), 'undefined')
    assert.equal(await run('mock.editor().listeners.size'), 0)
    await run(`mock.dom().focus()`)
    await page.key('E', 'KeyE', 1 | 8)
    await run(`mock.editor().type('又打字了')`)
    await sleep(250)
    assert.deepEqual(await run('mock.sent'), [])
    assert.equal(await run(`document.querySelectorAll('[data-pb]').length`), 0)
  })

  test('targetModelOf detects concrete models including 1M context labels and skips non-model buttons', async () => {
    // Non-model buttons only (default Opus 5.6 极高 is not in MODEL_HINT_RE and Context is skipped).
    await run(`document.querySelector('[aria-label="上下文"]').setAttribute('aria-label', 'Context window')`)
    await enhance(`'普通草稿'`)
    assert.equal((await request()).targetModel, undefined)
    await reply('普通草稿')

    // Concrete model label in button text.
    await run(`document.querySelector('.model span').textContent = 'DeepSeek V4.1 Flash'`)
    await enhance(`'修认证'`)
    assert.match((await request()).targetModel, /DeepSeek V4\.1 Flash/)
    await reply('修复认证')

    // Model label mentioning "1M context" must NOT be skipped by NON_MODEL_BTN_RE.
    await run(`const btn = document.querySelector('.model'); btn.setAttribute('aria-label', 'Gemini 4 Neon · 1M context'); btn.querySelector('span').textContent = 'Gemini 4 Neon · 1M context'`)
    await enhance(`'审架构'`)
    assert.equal((await request()).targetModel, 'Gemini 4 Neon · 1M context')
    await reply('审查架构')

    // Word-boundary guard: unrelated toolbar buttons containing "sol" (Console / Resolve conflicts / Solarized Light)
    // placed BEFORE the real model button must NEVER hijack or short-circuit targetModel detection.
    await run(`(() => {
      const left = mock.scope().querySelector('.left')
      for (const label of ['Console', 'Resolve conflicts', 'Solarized Light']) {
        const b = document.createElement('button')
        b.className = 'ctl'
        b.setAttribute('aria-label', label)
        b.textContent = label
        left.prepend(b)
      }
      const m = document.querySelector('.model')
      m.setAttribute('aria-label', 'GPT-6.2 Sol 中, Codex')
      m.querySelector('span').textContent = 'GPT-6.2 Sol 中, Codex'
    })()`)
    await enhance(`'查一下边界'`)
    assert.equal((await request()).targetModel, 'GPT-6.2 Sol 中, Codex')
    await reply('排查边界')

    // Dynamic profile matchPatterns broadcast from worker take priority and support custom external aliases
    // without hardcoding private routing names into booster.js.
    await run(`mock.config({}, mock.models, ['custom[-_\\\\s]*fast[-_\\\\s]*route', '自定义快路由', 'gpt[-_\\\\s]*6[._-]2[-_\\\\s]*sol'])`)
    for (const label of ['自定义快路由, Codex', 'group/custom-fast-route']) {
      await run(`(() => { const b = document.querySelector('.model'); b.setAttribute('aria-label', ${JSON.stringify(label)}); b.querySelector('span').textContent = ${JSON.stringify(label)} })()`)
      await enhance(`'排查一下'`)
      assert.equal((await request()).targetModel, label)
      await reply('排查结果')
    }

    // Even if an earlier button matches generic MODEL_HINT_RE (e.g. "GPT-5 Turbo"), a later button matching
    // an active profile pattern must win over the weaker hint fallback.
    await run(`(() => {
      const left = mock.scope().querySelector('.left')
      const hintBtn = document.createElement('button')
      hintBtn.className = 'ctl'
      hintBtn.setAttribute('aria-label', 'GPT-5 Turbo')
      hintBtn.textContent = 'GPT-5 Turbo'
      left.prepend(hintBtn)
      const m = document.querySelector('.model')
      m.setAttribute('aria-label', 'group/custom-fast-route')
      m.querySelector('span').textContent = 'group/custom-fast-route'
    })()`)
    await enhance(`'优先匹配精确档案'`)
    assert.equal((await request()).targetModel, 'group/custom-fast-route')
    await reply('精确命中')
  })

  test('ArrowDown and ArrowUp do not throw when the menu has no enabled buttons', async () => {
    await run(`window.__pbErr = null; window.addEventListener('error', (e) => { window.__pbErr = e.message })`)
    await run(`mock.config({ projectContext: false, history: false }, [])`)
    await page.click('mock.caret()')
    // Focus inside menu even when every button is disabled, then press ArrowDown / ArrowUp.
    await run(`const m = document.querySelector('.pb-menu'); m.tabIndex = -1; m.focus()`)
    assert.equal(await run(`document.querySelectorAll('.pb-menu button:not(:disabled)').length`), 0)
    await page.key('ArrowDown')
    await page.key('ArrowUp')
    assert.equal(await run('window.__pbErr'), null)
    await page.key('Escape')
  })
})
