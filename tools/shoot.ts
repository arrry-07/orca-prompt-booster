// Screenshots of page/booster.js on tools/mock.html in a throwaway headless Chrome.
// Usage: node tools/shoot.ts [outDir]   (tests/ui/ uses openMock too)
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { connect, type CdpClient } from '../src/cdp.ts'

const root = join(import.meta.dirname, '..')

// Only trust the browser created for this run. findPort() is for Orca and
// intentionally falls back to the user's live desktop if a port file is late.
export async function connectMockBrowser(profile: string, dial = connect): Promise<{ client: CdpClient; port: string } | null> {
  const file = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')
  const [port, path] = file.trim().split(/\r?\n/)
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535 ||
      !/^\/devtools\/browser\/[0-9a-f-]{36}$/i.test(path ?? '')) return null

  const client = await dial('ws://127.0.0.1:' + port + path)
  try {
    const info = await client.send<{ arguments: string[] }>('Browser.getBrowserCommandLine', {}, 3000)
    if (!info.arguments.includes('--user-data-dir=' + profile) || !info.arguments.includes('--headless=new')) {
      throw new Error('Refusing to control a browser outside the temporary test profile')
    }
    return { client, port }
  } catch (err) {
    client.close() // disconnect only, never close an unverified browser
    throw err
  }
}

async function launchMock(exe: string) {
  const profile = await mkdtemp(join(tmpdir(), 'pb-chrome-'))
  const child = spawn(exe, [
    '--headless=new', '--enable-automation', '--remote-debugging-port=0', '--user-data-dir=' + profile,
    '--no-first-run', '--hide-scrollbars', 'about:blank'
  ], { stdio: 'ignore', windowsHide: true })
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()))
  let browser: Awaited<ReturnType<typeof connectMockBrowser>> = null
  let page: CdpClient | undefined
  async function close() {
    page?.close()
    if (browser) {
      // Use the already verified connection. Never rediscover a port during teardown.
      await browser.client.send('Browser.close', {}, 1500).catch(() => {})
      browser.client.close()
    }
    await Promise.race([exited, sleep(2000, undefined, { ref: false })])
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill()
    await exited
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }

  try {
    await once(child, 'spawn')
    for (let i = 0; i < 150 && !browser; i++) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('Test browser exited during startup')
      await sleep(100)
      browser = await connectMockBrowser(profile)
    }
    if (!browser) throw new Error('Headless Chrome did not open its own DevTools port')
    // Create a fresh target instead of navigating the first page in a browser.
    const { targetId } = await browser.client.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })
    page = await connect('ws://127.0.0.1:' + browser.port + '/devtools/page/' + targetId)
    await page.send('Page.enable')
    return { page, close }
  } catch (err) {
    await close()
    throw err
  }
}

export async function openMock() {
  const exe = [process.env.CHROME, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((path) => path && existsSync(path))
  if (!exe) throw new Error('No Chrome or Edge found; set CHROME to its path')
  const css = await readFile(join(root, 'page/booster.css'), 'utf8')
  const script = await readFile(join(root, 'page/booster.js'), 'utf8')
  const { page, close } = await launchMock(exe)

  /** Runs an expression in the page; `mock` is the helper object of mock.html. */
  async function run<T = any>(expression: string): Promise<T> {
    const { result, exceptionDetails } = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (exceptionDetails) throw new Error(`${exceptionDetails.exception?.description ?? exceptionDetails.text}\n${expression}`)
    return result.value
  }
  const inject = () => run(`window.__promptBoosterCss = ${JSON.stringify(css)};\n${script}`)

  return {
    run,
    inject,
    /** A fresh mock with the script injected and settings received. */
    async load(width = 900, height = 620, scale = 1.5) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false })
      // A new query string forces a real reload.
      await page.send('Page.navigate', { url: `${pathToFileURL(join(root, 'tools/mock.html')).href}?${Date.now()}` })
      for (let i = 0; i < 100; i++) {
        await sleep(30)
        if (await run('document.readyState === "complete" && !!window.mock && !!window.__promptBooster').catch(() => false)) break
      }
      await inject()
      await run('mock.sent.length = 0; mock.config(); document.querySelector("link").remove()')
    },
    /** A trusted key press, for example `key('Escape')` or `key('e', 'KeyE', 1 | 8)` (Alt 1, Ctrl 2, Meta 4, Shift 8). */
    async key(key: string, code = key, modifiers = 0) {
      const virtual = { Escape: 27, Enter: 13, Tab: 9, ArrowDown: 40, ArrowUp: 38, ArrowRight: 39, ArrowLeft: 37, ' ': 32 }[key] ?? key.toUpperCase().charCodeAt(0)
      const event = { key, code, modifiers, windowsVirtualKeyCode: virtual }
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...event, ...(key === 'Enter' ? { text: '\r' } : key === ' ' ? { text: ' ' } : {}) })
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event })
    },
    /** A trusted mouse move and, unless `hover`, a click in the middle of the element. */
    async click(element: string, hover = false) {
      const { x, y } = await run(`(() => { const r = (${element}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      if (hover) return
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
    },
    async shot(file: string) {
      await sleep(450) // entry animations and the tooltip's delay
      const { data } = await page.send('Page.captureScreenshot', { format: 'png' })
      await writeFile(file, Buffer.from(data, 'base64'))
    },
    close
  }
}

const DRAFT = '帮我把订单列表弄快一点，就按刚才第二种来，样子参考 '
const BETTER = '优化订单列表的加载速度，采用分页方案：\\n- 每页 50 条，滚动到底再加载下一页\\n- 样式参考 ⟦1⟧\\n- 不要改数据库结构'
const draft = `mock.editor().type({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '${DRAFT}' }, mock.chip('nativeChatImageReference', '图片 1')] }] }); mock.dom().focus()`
const busy = `${draft}; mock.button().click()`
const questions = JSON.stringify([
  { question: '会员要收费吗？', options: ['先免费，注册就是会员', '按月收费', '一次性买断'] },
  { question: '会员能多得到什么？', options: ['看专属内容', '下单打折', '两样都要'] },
  { question: '用什么方式登录？', options: ['手机号验证码', '邮箱和密码'] }
])

const SCENES: Record<string, string> = {
  empty: '',
  idle: draft,
  busy,
  done: `${busy}; mock.reply(mock.ok('${BETTER}'))`,
  pending: `${busy}; mock.editor().type('我又改了一下草稿'); mock.reply(mock.ok('${BETTER}'))`,
  error: `${busy}; mock.reply({ status: 'error', code: 'auth', message: 'Magpie 拒绝了这次请求：密钥无效。到“提示词增强”面板里检查密钥。' })`,
  level: `mock.config({ level: 'ask' }); ${busy}`,
  ask: `mock.editor().type('给我的网站加个会员功能'); mock.dom().focus(); mock.button().click(); mock.reply({ status: 'ask', questions: ${questions} })`,
  menu: `${draft}; mock.caret().click()`
}

if (process.argv[1] === import.meta.filename) {
  const out = process.argv[2] ?? join(root, '.probe/shots')
  await mkdir(out, { recursive: true })
  const mock = await openMock()
  const save = async (name: string) => {
    const file = join(out, `${name}.png`)
    await mock.shot(file)
    console.log(file)
  }
  try {
    for (const theme of ['light', 'dark']) {
      for (const [name, scene] of Object.entries(SCENES)) {
        await mock.load()
        await mock.run(`document.documentElement.className = '${theme}'; ${scene}`)
        await save(`${theme}-${name}`)
      }
      await mock.load()
      await mock.run(`document.documentElement.className = '${theme}'; ${draft}`)
      await mock.click('mock.button()', true)
      await save(`${theme}-hover`)

      for (const name of ['idle', 'menu', 'level', 'ask', 'pending']) {
        await mock.load(400, 620)
        await mock.run(`document.documentElement.className = '${theme}'; mock.scope().querySelector('[data-compact]').dataset.compact = 'true'; ${SCENES[name]}`)
        await save(`${theme}-narrow-${name}`)
      }
    }
    await mock.load(1100, 620)
    await mock.run(`mock.addChat('chat-b'); ${busy}; mock.editor(1).type('另一个聊天的草稿')`)
    await save('light-two-chats')
  } finally {
    await mock.close()
  }
}
