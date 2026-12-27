// Prompt Booster inside Orca's page: the button beside Send, its menu, and the bubbles.
// Injected over DevTools; talks to the worker through window.__promptBoosterSend (see src/protocol.ts).
;(() => {
  window.__promptBooster?.dispose()

  const SCOPE = '[data-native-chat-composer-scope]'
  const root = document.documentElement
  const aborter = new AbortController()
  const mounts = new Map() // ProseMirror element -> { box, main, caret, editor, repaint }
  const chats = new Map() // chat id -> { id, job?, pending?, undo?, bubble? }
  let settings = { primary: null, projectContext: true, history: false, historyTurns: 6, hotkey: 'Alt+Shift+E' }
  let models = []
  let profileMatchers = []
  let menu = null // { el, anchor, dom, back }
  let hovered = null
  let timer = 0

  // Orca's own language decides: Chinese, or English for everything else.
  const t = (zh, en) => (/^zh\b/i.test(root.lang) ? zh : en)
  let locale = null // the last one the worker was told

  const post = (message) => window.__promptBoosterSend(JSON.stringify(message))
  const listen = (type, handler) => window.addEventListener(type, handler, { capture: true, signal: aborter.signal })

  // ---------------------------------------------------------------- elements

  function h(tag, props = {}, ...children) {
    const node = document.createElement(tag)
    for (const [key, value] of Object.entries(props)) {
      if (key.startsWith('on')) node[key] = value
      else if (value !== false && value !== undefined) node.setAttribute(key, value === true ? '' : value)
    }
    node.append(...children.filter(Boolean))
    return node
  }

  const svg = (paths) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`
  const STAR = '<path d="M10 4l1.9 5.1L17 11l-5.1 1.9L10 18l-1.9-5.1L3 11l5.1-1.9z"/>'
  const ICONS = {
    idle: svg(`${STAR}<path d="M18.5 3v4M16.5 5h4M18.5 16v4M16.5 18h4"/>`),
    busy: svg('<path class="pb-spin" d="M12 3a9 9 0 1 1-9 9"/><rect x="9" y="9" width="6" height="6" rx="1" fill="currentColor"/>'),
    ready: svg(`${STAR}<circle cx="18.5" cy="5.5" r="3" fill="currentColor"/>`),
    done: svg('<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'),
    caret: svg('<path d="m7 10 5 5 5-5"/>'),
    check: svg('<path d="M20 6 9 17l-5-5"/>'),
    alert: svg('<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/>'),
    close: svg('<path d="M18 6 6 18M6 6l12 12"/>')
  }
  const icon = (name) => {
    const holder = h('span')
    holder.innerHTML = ICONS[name]
    return holder.firstChild
  }

  const style = h('style', { 'data-pb': true })
  style.textContent = window.__promptBoosterCss
  ;(document.head ?? root).append(style)
  const tip = h('div', { class: 'pb-float pb-tip', role: 'tooltip', 'data-pb': true, hidden: true })
  root.append(tip)

  // ---------------------------------------------------------------- draft

  const chatId = (dom) => dom.closest(SCOPE).dataset.nativeChatComposerScope
  const chatOf = (id) => chats.get(id) ?? chats.set(id, { id }).get(id)
  const shown = (el) => el.checkVisibility({ visibilityProperty: true })
  const signature = (editor) => JSON.stringify(editor.getJSON())
  const findDom = (id) => [...mounts.keys()].find((dom) => dom.isConnected && shown(dom) && chatId(dom) === id)

  // Images and references become ⟦1⟧, ⟦2⟧, …; lines are paragraphs.
  function extract(doc) {
    const nodes = []
    const inline = (node) => {
      if (node.type === 'text') return node.text
      if (node.type === 'hardBreak') return '\n'
      return `⟦${nodes.push(node)}⟧`
    }
    const draft = doc.content.map((block) => (block.type === 'paragraph' ? (block.content ?? []).map(inline).join('') : inline(block))).join('\n')
    return { draft, nodes }
  }

  /** The rewritten prompt as an editor document, or null unless every marker appears exactly once. */
  function build(prompt, nodes) {
    const marks = prompt.match(/⟦\d+⟧/g) ?? []
    const nodeAt = (mark) => nodes[Number(mark.slice(1, -1)) - 1]
    if (marks.length !== nodes.length || new Set(marks).size !== marks.length || !marks.every(nodeAt)) return null
    const content = prompt.split(/\r?\n/).map((line) => {
      const parts = line.split(/(⟦\d+⟧)/).filter(Boolean)
      if (!parts.length) return { type: 'paragraph' }
      return { type: 'paragraph', content: parts.map((part) => (/^⟦\d+⟧$/.test(part) ? nodeAt(part) : { type: 'text', text: part })) }
    })
    return { type: 'doc', content }
  }

  // The loaded messages of the chat this input belongs to: the longest `messages` prop under its root.
  function turnsOf(dom) {
    const chat = dom.closest('[data-native-chat-root]')
    const key = chat && Object.keys(chat).find((k) => k.startsWith('__reactFiber$'))
    const stack = key ? [chat[key].child] : []
    let messages = []
    while (stack.length) {
      const fiber = stack.pop()
      if (!fiber) continue
      const list = fiber.memoizedProps?.messages
      if (Array.isArray(list) && list[0]?.role && list.length > messages.length) messages = list
      stack.push(fiber.sibling, fiber.child)
    }
    let room = 500_000 // the worker keeps at most 64,000 characters and drops messages over 2,000,000
    return messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ role: m.role, text: (m.blocks ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').slice(0, 64_000) }))
      .filter((turn) => turn.text)
      .slice(-200)
      .reverse()
      .filter((turn) => (room -= turn.text.length) > 0)
      .reverse()
  }

  // ---------------------------------------------------------------- one enhancement

  function stateOf(dom) {
    const chat = chats.get(chatId(dom))
    if (chat?.job) return 'busy'
    if (chat?.pending) return 'ready'
    if (chat?.undo?.after === signature(mounts.get(dom).editor)) return 'done'
    return 'idle'
  }

  function act(dom) {
    const { editor } = mounts.get(dom)
    if (editor.view?.composing) return
    const chat = chatOf(chatId(dom))
    const state = stateOf(dom)
    closeMenu()
    hideTip()
    if (state === 'busy') cancel(chat)
    else if (state === 'ready') apply(editor, chat, chat.pending)
    else if (state === 'done') {
      editor.commands.setContent(chat.undo.before, { emitUpdate: true })
      chat.undo = null
    }
    else start(dom, editor, chat)
    sync()
  }

  function capture(editor) {
    const doc = editor.getJSON()
    return { before: JSON.stringify(doc), ...extract(doc) }
  }

  /** Why this draft can't be rewritten, or null. */
  function refusal({ draft, nodes }) {
    if (draft.trimStart().startsWith('/')) return t('以 / 开头的命令不改写', 'Commands that start with / are not rewritten')
    return nodes.length > 200 ? t('图片和引用超过 200 个，没法改写', 'Drafts with more than 200 images and references can’t be rewritten') : null
  }

  const MODEL_HINT_RE = /(?:deepseek|\b1214\b|\b1017\b|\bgpt\b|(?<![a-z0-9])6[._-][23](?:[-_\s]*(?:astra|sol))?(?![a-z0-9])|\bastra\b|\bsol\b|\bkimi\b|\bk3[._-][12]\b|minimax|gemini|\bneon\b|\bhelium\b|\bcarbon\b|\borchestrator\b)/i
  const AGENT_HINT_RE = /\b(antigravity|codex|claude)\b/i
  const NON_MODEL_BTN_RE = /(登录|聊天记录|上下文|权限|附加|听写|增强|还原|停止|复制|sign in|login|history|^context\b|\b(?:add|clear|view|show|chat|manage)\s+context\b|permission|attach|dictat|enhance|restore|stop|copy)/i

  function compileModelPatterns(raw) {
    if (!Array.isArray(raw)) return []
    const out = []
    for (const pat of raw) {
      if (typeof pat !== 'string') continue
      const trimmed = pat.trim()
      if (!trimmed || trimmed.length > 300) continue
      try {
        out.push(new RegExp(trimmed, 'i'))
      } catch {
        // Ignore invalid patterns from external profiles so enhancement never breaks.
      }
    }
    return out
  }

  function targetModelOf(dom) {
    const scope = dom.closest(SCOPE)
    if (!scope) return ''
    let hintMatch = ''
    let agentFallback = ''
    for (const btn of scope.querySelectorAll('button')) {
      if (btn.closest('[data-pb]') || !shown(btn)) continue
      const aria = (btn.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()
      const text = (btn.textContent || '').replace(/\s+/g, ' ').trim()
      if ((aria && NON_MODEL_BTN_RE.test(aria)) || (text && NON_MODEL_BTN_RE.test(text))) continue
      const candidates = [aria, text].filter(Boolean)
      for (const label of candidates) {
        if (profileMatchers.some((re) => re.test(label))) return label.slice(0, 200)
      }
      if (!hintMatch) {
        const hinted = candidates.find((label) => MODEL_HINT_RE.test(label))
        if (hinted) hintMatch = hinted.slice(0, 200)
      }
      if (!agentFallback) {
        const agentLabel = candidates.find((label) => AGENT_HINT_RE.test(label))
        if (agentLabel) agentFallback = agentLabel.slice(0, 200)
      }
    }
    return hintMatch || agentFallback
  }

  function start(dom, editor, chat) {
    if (!editor.getText().trim()) return
    const now = capture(editor)
    const no = refusal(now)
    if (no) return say(chat, no)
    hush(chat)
    chat.job = {
      ...now,
      turns: settings.projectContext && settings.history ? turnsOf(dom) : [],
      targetModel: targetModelOf(dom)
    }
    request(chat)
  }

  function request(chat) {
    const { draft, nodes, turns, targetModel } = chat.job
    chat.job.requestId = crypto.randomUUID()
    post({
      type: 'enhance',
      requestId: chat.job.requestId,
      draft,
      placeholders: nodes.length,
      turns,
      ...(targetModel ? { targetModel } : {})
    })
  }

  function cancel(chat) {
    if (chat.job.requestId) post({ type: 'cancel', requestId: chat.job.requestId })
    chat.job = null
  }

  function receive(message) {
    if (message.type === 'config') {
      settings = message.settings
      models = message.models
      if (Array.isArray(message.modelPatterns)) {
        profileMatchers = compileModelPatterns(message.modelPatterns)
      }
      if (menu) renderMenu()
      return sync()
    }
    const chat = [...chats.values()].find((c) => c.job?.requestId === message.requestId)
    if (!chat) return // cancelled
    const { result } = message
    const job = chat.job
    chat.job = null
    if (result.status === 'ok') finish(chat, job, result)
    else if (result.code !== 'cancelled') say(chat, result.message, { ms: 8000, error: true })
    sync()
  }

  function finish(chat, job, { prompt, model, tokens, usedFallback, match }) {
    const doc = build(prompt, job.nodes)
    if (!doc) return say(chat, t('结果里的图片或引用标记对不上，草稿没有改动。请再试一次', 'The rewrite lost track of an image or reference. Your draft is unchanged. Please try again'), { ms: 8000, error: true })
    const name = models.find((m) => m.sourceId === model.sourceId && m.model === model.model)?.label ?? model.model
    const targetTag = match?.profileLabel ? t(`适配 ${match.profileLabel}`, `for ${match.profileLabel}`) : ''
    const used = [name, targetTag, tokens !== null && `${tokens.toLocaleString('en-US')} token`, usedFallback && t('主用模型失败，换了备用', 'main model failed, used the fallback')].filter(Boolean).join(' · ')
    const result = { doc, used }
    const dom = findDom(chat.id)
    // Only an untouched draft in the same chat is replaced; otherwise the person decides.
    const editor = dom && mounts.get(dom).editor
    if (editor && !editor.view?.composing && signature(editor) === job.before) return apply(editor, chat, result)
    chat.pending = result
    say(chat, '', {
      ms: 0,
      children: [
        h('button', { type: 'button', class: 'pb-use', onclick: () => { const to = findDom(chat.id); if (to) act(to) } }, t('已改好，点此使用', 'Rewrite ready, click to use')),
        h('button', { type: 'button', class: 'pb-x', 'aria-label': t('丢弃这次结果', 'Discard this rewrite'), title: t('丢弃这次结果', 'Discard this rewrite'), onclick: () => { chat.pending = null; hush(chat); sync() } }, icon('close'))
      ]
    })
  }

  function apply(editor, chat, { doc, used }) {
    const before = editor.getJSON()
    chat.pending = null
    editor.commands.setContent(doc, { emitUpdate: true })
    const after = signature(editor)
    const same = after === JSON.stringify(before)
    chat.undo = same ? null : { before, after }
    say(chat, same ? t(`已经很清楚，没有改动 · ${used}`, `Already clear, nothing changed · ${used}`) : used)
  }

  // ---------------------------------------------------------------- bubbles, tooltip, placing

  function hush(chat) {
    clearTimeout(chat.bubble?.timer)
    chat.bubble?.el.remove()
    chat.bubble = null
  }

  function say(chat, text, { ms = 5000, error = false, children } = {}) {
    hush(chat)
    const el = h('div', { class: 'pb-float pb-bubble', role: error ? 'alert' : 'status', 'data-pb': true, hidden: true },
      error && icon('alert'), ...(children ?? [h('span', {}, text)]))
    chat.bubble = { el, ms }
    root.append(el)
  }

  /** Puts a floating box above the line `top`, its right edge at `right`, inside the window. */
  function place(el, top, right) {
    el.style.bottom = `${innerHeight - top + 6}px`
    el.style.left = `${Math.max(8, Math.min(right, innerWidth - 8) - el.offsetWidth)}px`
    el.style.maxHeight = `${top - 14}px`
  }

  const cardOf = (dom) => dom.closest('.native-chat-composer-card') ?? dom.closest(SCOPE)

  function layout() {
    for (const chat of chats.values()) {
      const bubble = chat.bubble
      if (!bubble) continue
      const dom = findDom(chat.id)
      const cardEl = dom && cardOf(dom)
      bubble.el.hidden = !cardEl
      if (bubble.el.hidden) continue
      const card = cardEl.getBoundingClientRect()
      place(bubble.el, card.top, mounts.get(dom).box.getBoundingClientRect().right)
      // Counts from the moment it can be read, not while its chat is away.
      if (bubble.ms) bubble.timer ||= setTimeout(() => hush(chat), bubble.ms)
    }
    if (menu) {
      if (!menu.anchor.isConnected || !shown(menu.anchor)) closeMenu()
      else {
        const at = menu.anchor.getBoundingClientRect()
        place(menu.el, at.top, at.right)
      }
    }
    if (hovered && (!hovered.isConnected || !shown(hovered))) hideTip()
  }

  function showTip(button) {
    if (menu?.anchor === button) return
    hovered = button
    tip.textContent = button.getAttribute('aria-label')
    tip.hidden = false
    const at = button.getBoundingClientRect()
    place(tip, at.top, at.left + at.width / 2 + tip.offsetWidth / 2)
  }

  function hideTip() {
    hovered = null
    tip.hidden = true
  }

  // ---------------------------------------------------------------- menu

  function toggleMenu(dom) {
    const same = menu?.dom === dom
    closeMenu()
    if (same) return
    hideTip()
    const el = h('div', { class: 'pb-float pb-menu', role: 'dialog', 'aria-label': t('增强设置', 'Prompt Booster settings'), 'data-pb': true })
    menu = { el, anchor: mounts.get(dom).caret, dom, back: document.activeElement }
    menu.anchor.setAttribute('aria-expanded', 'true')
    root.append(el)
    renderMenu()
    layout()
    post({ type: 'ready', locale }) // Fresh model lists redraw the open menu.
    ;(el.querySelector('.pb-item[aria-pressed="true"]') ?? el.querySelector('button'))?.focus()
  }

  function closeMenu() {
    if (!menu) return
    const { el, anchor, back } = menu
    const held = el.contains(document.activeElement)
    menu = null
    anchor.setAttribute('aria-expanded', 'false')
    el.remove()
    if (held && back?.isConnected) back.focus()
  }

  function choose(patch) {
    Object.assign(settings, patch)
    post({ type: 'set', settings: patch })
    if (!menu) return
    if (patch.primary) closeMenu()
    else renderMenu()
  }

  function renderMenu() {
    const { el } = menu
    const focused = el.contains(document.activeElement) && document.activeElement.dataset.key
    const button = (key, props, ...children) => h('button', { type: 'button', 'data-key': key, ...props }, ...children)
    const top = el.querySelector('.pb-list')?.scrollTop ?? 0
    const list = h('div', { class: 'pb-list' })
    el.replaceChildren()

    for (const [group, items] of Map.groupBy(models, (m) => m.group)) {
      list.append(h('div', { class: 'pb-label' }, group))
      for (const { sourceId, model, label, costly } of items) {
        const current = settings.primary?.sourceId === sourceId && settings.primary.model === model
        list.append(button(`${sourceId}/${model}`, { class: 'pb-item', 'aria-pressed': String(current), onclick: () => choose({ primary: { sourceId, model } }) },
          icon('check'),
          h('span', { class: 'pb-name', title: label }, label),
          costly && h('span', { class: 'pb-tag', title: t('每次调用自带一万多 token', 'Every call adds more than ten thousand tokens') }, t('开销大', 'Costly'))))
      }
    }
    if (!models.length) list.append(h('div', { class: 'pb-empty' }, t('还没有可用模型。打开侧边栏的“提示词增强”面板添加来源。', 'No models yet. Open the Prompt Booster panel in the sidebar to add a source.')))

    const { projectContext, history, historyTurns } = settings
    const historyActive = Boolean(projectContext && history)
    const modes = [[false, 'off', t('关', 'Off')], [true, 'on', t('开', 'On')]]
    const step = (delta, sign, name) => button(name, { 'aria-label': name, disabled: !historyActive || historyTurns + delta < 1 || historyTurns + delta > 20, onclick: () => choose({ historyTurns: settings.historyTurns + delta }) }, sign)
    el.append(
      list,
      h('div', { class: 'pb-sep' }),
      h('div', { class: 'pb-row' }, h('span', {}, t('带上聊天记录', 'Chat history')), h('span', { class: 'pb-seg', role: 'group', 'aria-label': t('带上聊天记录', 'Chat history') },
        ...modes.map(([value, key, text]) => button(key, { disabled: !projectContext, 'aria-pressed': String(historyActive === value), onclick: () => choose({ history: value }) }, text)))),
      h('div', { class: 'pb-row' }, h('span', {}, t('最多几轮', 'Maximum turns')), h('span', { class: 'pb-step' }, step(-1, '−', t('少一轮', 'One turn less')), h('span', {}, String(historyTurns)), step(1, '+', t('多一轮', 'One turn more')))))

    list.scrollTop = top
    if (focused) el.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true })
  }

  // ---------------------------------------------------------------- the button in each composer

  const labels = () => ({ idle: t('增强提示词', 'Enhance prompt'), busy: t('处理中，点击取消', 'Working, click to cancel'), ready: t('已改好，点此使用', 'Rewrite ready, click to use'), done: t('还原到增强前', 'Restore my draft') })

  function paint(dom) {
    const { main, caret, editor } = mounts.get(dom)
    const state = stateOf(dom)
    const empty = state === 'idle' && !editor.getText().trim()
    const label = empty ? t('先写点内容再增强', 'Write something first') : labels()[state] + (settings.hotkey ? t(`（${settings.hotkey}）`, ` (${settings.hotkey})`) : '')
    if (main.dataset.state !== state) {
      main.dataset.state = state
      main.replaceChildren(icon(state))
    }
    main.setAttribute('aria-disabled', String(empty))
    main.setAttribute('aria-label', label)
    caret.setAttribute('aria-label', t('模型和聊天记录', 'Model and settings'))
    if (hovered === main) showTip(main)
  }

  function mount(dom) {
    const toolbar = dom.closest(SCOPE).querySelector('[data-terminal][data-compact]')
    let anchor = [...(toolbar?.querySelectorAll('button') ?? [])].filter(shown).at(-1) // Send or Stop
    if (!anchor) return
    // Sit before Send's own wrapper so the toolbar's spacing applies.
    if (anchor.parentElement.children.length === 1) anchor = anchor.parentElement

    const tipOn = (button) => ({
      onpointerenter: () => showTip(button()),
      onpointerleave: hideTip,
      onfocus: () => button().matches(':focus-visible') && showTip(button()),
      onblur: hideTip
    })
    const main = h('button', { type: 'button', class: 'pb-btn', onclick: () => act(dom), ...tipOn(() => main) })
    const caret = h('button', { type: 'button', class: 'pb-btn pb-caret', 'aria-expanded': 'false', onclick: () => toggleMenu(dom), ...tipOn(() => caret) }, icon('caret'))
    // Clicking never takes the caret out of the draft.
    const box = h('span', { class: 'pb-box', 'data-pb': true, onmousedown: (e) => e.preventDefault() }, main, caret)
    anchor.before(box)
    const repaint = () => paint(dom)
    dom.editor.on('update', repaint)
    mounts.set(dom, { box, main, caret, editor: dom.editor, repaint })
  }

  function unmount(dom) {
    const { box, editor, repaint } = mounts.get(dom)
    editor.off('update', repaint)
    box.remove()
    mounts.delete(dom)
  }

  function sync() {
    clearTimeout(timer)
    timer = 0
    if (locale !== root.lang) {
      locale = root.lang
      post({ type: 'ready', locale })
    }
    for (const [dom, m] of mounts) if (!dom.isConnected || !m.box.isConnected || m.editor !== dom.editor) unmount(dom)
    for (const dom of document.querySelectorAll(`${SCOPE} .ProseMirror`)) {
      if (!mounts.has(dom) && dom.editor) mount(dom)
      if (mounts.has(dom)) paint(dom)
    }
    layout()
    observer.takeRecords() // our own changes must not schedule another pass
  }

  // Streaming replies mutate the page constantly, so a change only costs a connectedness check;
  // the full pass runs at most every 150 ms, at once when React has dropped a button.
  const observer = new MutationObserver(() => {
    for (const [dom, m] of mounts) if (dom.isConnected && !m.box.isConnected) return sync()
    timer ||= setTimeout(sync, 150)
  })

  // ---------------------------------------------------------------- keys

  function hotkey(event) {
    if (!settings.hotkey) return false
    const parts = settings.hotkey.split('+')
    const key = parts.pop()
    const held = { Ctrl: event.ctrlKey, Alt: event.altKey, Shift: event.shiftKey, Meta: event.metaKey }
    return Object.entries(held).every(([name, down]) => down === parts.includes(name)) &&
      (event.code === `Key${key}` || event.code === `Digit${key}` || event.key.toLowerCase() === key.toLowerCase())
  }

  // The input the shortcut is meant for: the focused one, or the only one on screen.
  function target() {
    const at = document.activeElement
    const scope = at?.closest(SCOPE)
    const open = [...mounts.keys()].filter(shown)
    if (scope) return open.find((dom) => scope.contains(dom))
    return at === document.body && open.length === 1 ? open[0] : undefined
  }

  listen('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return
    const eat = () => {
      event.preventDefault()
      event.stopPropagation()
    }
    if (event.key === 'Escape') {
      if (menu) {
        eat()
        return closeMenu()
      }
      return
    }
    if (menu?.el.contains(event.target) && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      eat()
      const items = [...menu.el.querySelectorAll('button:not(:disabled)')]
      if (!items.length) return
      const next = items.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1)
      return items.at(next % items.length).focus()
    }
    if (!event.repeat && hotkey(event)) {
      const dom = target()
      if (!dom) return
      eat()
      act(dom)
    }
  })
  listen('pointerdown', (event) => {
    if (menu && !menu.el.contains(event.target) && !menu.anchor.contains(event.target)) closeMenu()
  })
  listen('resize', () => sync())

  function dispose() {
    aborter.abort()
    observer.disconnect()
    clearTimeout(timer)
    closeMenu()
    for (const dom of [...mounts.keys()]) unmount(dom)
    for (const chat of chats.values()) {
      hush(chat)
    }
    chats.clear()
    tip.remove()
    style.remove()
    delete window.__promptBooster
  }

  window.__promptBooster = { receive, dispose }
  observer.observe(root, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['lang', 'class', 'style', 'hidden', 'data-compact', 'data-native-chat-composer-scope']
  })
  sync()
})()
