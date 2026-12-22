// Draws the listing images in assets/ from the mock page, so they always show the current interface.
// Usage: node tools/assets.ts
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { openMock } from './shoot.ts'

const out = join(import.meta.dirname, '../assets')
await mkdir(out, { recursive: true })
const mock = await openMock()
const shot = (name: string) => mock.shot(join(out, `${name}.png`))

const chat = (gap = 26) => `
  const log = document.createElement('div')
  log.style.cssText = 'display:flex;flex-direction:column;gap:18px;padding:0 10px ${gap}px;line-height:1.6'
  log.innerHTML = '<div style="align-self:flex-end;padding:8px 14px;border-radius:14px;background:var(--muted)">订单列表很慢，有什么办法？</div>' +
    '<div>有两种办法：<br>1. 给订单表加索引，查询更快。<br>2. 分页加载，每次只取 50 条。</div>'
  document.querySelector('.chat').prepend(log)`
const theme = (name: string) => `document.documentElement.className = '${name}'`
const type = (text: string) => `mock.editor().type('${text}'); mock.dom().focus()`
const DRAFT = '帮我把订单列表弄快一点，就按刚才第二种来，等等，每页改成 30 条吧'
const BETTER = '将订单列表改为分页加载，每页只取 30 条，提高加载速度。' // what a model really answered at the middle level
const QUESTIONS = JSON.stringify([
  { question: '会员要收费吗？', options: ['先免费，注册就是会员', '按月收费', '一次性买断'] },
  { question: '会员能多得到什么？', options: ['看专属内容', '下单打折', '两样都要'] }
])

const SCENES: Record<string, string> = {
  'levels-light': `${theme('light')}; ${chat(140)}; mock.config({ level: 'ask' }); ${type(DRAFT)}; mock.button().click()`,
  'levels-dark': `${theme('dark')}; ${chat(140)}; mock.config({ level: 'ask' }); ${type(DRAFT)}; mock.button().click()`,
  result: `${theme('light')}; ${chat(60)}; ${type(DRAFT)}; mock.button().click(); mock.reply(mock.ok('${BETTER}'))`,
  questions: `${theme('light')}; ${type('给我的网站加个会员功能')}; mock.button().click(); mock.reply({ status: 'ask', questions: ${QUESTIONS} })`,
  menu: `${theme('dark')}; mock.config({ level: 'ask' }); ${type(DRAFT)}; mock.caret().click()`
}

const COVER = `${theme('dark')}; mock.config({ level: 'ask' })
  const chat = document.querySelector('.chat')
  chat.style.cssText += 'padding:0 56px 48px;justify-content:flex-end'
  document.querySelector('.foot').remove()
  const title = document.createElement('div')
  title.style.cssText = 'position:fixed;left:56px;top:52px'
  title.innerHTML = '<div style="font-size:44px;font-weight:600;letter-spacing:-.01em;line-height:1.15">提示词增强</div>' +
    '<div style="margin-top:8px;font-size:21px;color:var(--muted-foreground)">Prompt Booster for Orca</div>' +
    '<div style="margin-top:20px;font-size:17px">点一下，选力度，草稿原地改清楚。</div>'
  document.body.append(title)
  ${type('导出太慢了优化一下')}; mock.button().click()`

const ICON = `window.__promptBooster.dispose()
  document.body.style.cssText = 'margin:0;background:#171717'
  document.body.innerHTML = '<svg width="256" height="256" viewBox="0 0 24 24" fill="none" stroke="#fafafa" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
    '<g transform="translate(4.2 4.2) scale(.65)"><path fill="#fafafa" d="M10 4l1.9 5.1L17 11l-5.1 1.9L10 18l-1.9-5.1L3 11l5.1-1.9z"/><path d="M18.5 3v4M16.5 5h4M18.5 16v4M16.5 18h4"/></g></svg>'`

try {
  for (const [name, scene] of Object.entries(SCENES)) {
    await mock.load(880, 550)
    await mock.run(scene)
    await shot(name)
  }
  await mock.load(800, 500, 2)
  await mock.run(COVER)
  await shot('cover')
  await mock.load(256, 256, 2)
  await mock.run(ICON)
  await shot('icon')
} finally {
  await mock.close()
}
