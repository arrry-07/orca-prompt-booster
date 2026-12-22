// Draws the listing images in assets/ (English) and assets/zh/ (Chinese) from the mock page.
// Usage: node tools/assets.ts
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { openMock } from './shoot.ts'

const out = join(import.meta.dirname, '../assets')
await mkdir(join(out, 'zh'), { recursive: true })
const mock = await openMock()
const shot = (name: string) => mock.shot(join(out, `${name}.png`))

// `better` is what a model really answered at the middle level.
const TEXT = {
  en: {
    asked: 'The order list is slow. What can we do?',
    told: 'Two options:<br>1. Add an index to the orders table.<br>2. Load the list in pages of 50.',
    draft: 'make the order list faster, go with the second option, wait, make it 30 per page',
    better: 'Speed up the order list by loading it in pages of 30 orders each.',
    vague: 'add memberships to my site',
    questions: [
      { question: 'What kind of memberships do you want?', options: ['Paid', 'Free', 'Both'] },
      { question: 'What should members get?', options: ['Exclusive content', 'Extra features', 'Discounts'] }
    ],
    title: 'Prompt Booster', subtitle: 'for Orca · 提示词增强', line: 'Press, pick a level, and your draft is rewritten in place.', cover: 'exports are super slow, make it faster', model: 'Opus 5.6 Max'
  },
  zh: {
    asked: '订单列表很慢，有什么办法？',
    told: '有两种办法：<br>1. 给订单表加索引，查询更快。<br>2. 分页加载，每次只取 50 条。',
    draft: '帮我把订单列表弄快一点，就按刚才第二种来，等等，每页改成 30 条吧',
    better: '将订单列表改为分页加载，每页只取 30 条，提高加载速度。',
    vague: '给我的网站加个会员功能',
    questions: [
      { question: '会员要收费吗？', options: ['先免费，注册就是会员', '按月收费', '一次性买断'] },
      { question: '会员能多得到什么？', options: ['看专属内容', '下单打折', '两样都要'] }
    ],
    title: '提示词增强', subtitle: 'Prompt Booster for Orca', line: '点一下，选力度，草稿原地改清楚。', cover: '导出太慢了优化一下', model: 'Opus 5.6 极高'
  }
}
type Lang = keyof typeof TEXT

const look = (lang: Lang, theme: string, level = 'medium') => `document.documentElement.lang = '${lang}'; document.documentElement.className = '${theme}'
  document.querySelector('.model span').textContent = '${TEXT[lang].model}'
  mock.config({ level: '${level}' })`
const chat = (lang: Lang, gap: number) => `
  const log = document.createElement('div')
  log.style.cssText = 'display:flex;flex-direction:column;gap:18px;padding:0 10px ${gap}px;line-height:1.6'
  log.innerHTML = '<div style="align-self:flex-end;padding:8px 14px;border-radius:14px;background:var(--muted)">${TEXT[lang].asked}</div><div>${TEXT[lang].told}</div>'
  document.querySelector('.chat').prepend(log)`
const type = (text: string) => `mock.editor().type('${text}'); mock.dom().focus()`
const levels = (lang: Lang, theme: string) => `${look(lang, theme, 'ask')}; ${chat(lang, 140)}; ${type(TEXT[lang].draft)}; mock.button().click()`

const SCENES: Record<string, string> = {
  'levels-light': levels('en', 'light'),
  'levels-dark': levels('en', 'dark'),
  result: `${look('en', 'light')}; ${chat('en', 60)}; ${type(TEXT.en.draft)}; mock.button().click(); mock.reply(mock.ok('${TEXT.en.better}'))`,
  questions: `${look('en', 'light')}; ${type(TEXT.en.vague)}; mock.button().click(); mock.reply({ status: 'ask', questions: ${JSON.stringify(TEXT.en.questions)} })`,
  menu: `${look('en', 'dark', 'ask')}; ${type(TEXT.en.draft)}; mock.caret().click()`,
  'zh/levels': levels('zh', 'light')
}

const cover = (lang: Lang) => `${look(lang, 'dark', 'ask')}
  document.querySelector('.chat').style.cssText += 'padding:0 56px 48px;justify-content:flex-end'
  document.querySelector('.foot').remove()
  const title = document.createElement('div')
  title.style.cssText = 'position:fixed;left:56px;top:52px'
  title.innerHTML = '<div style="font-size:44px;font-weight:600;letter-spacing:-.01em;line-height:1.15">${TEXT[lang].title}</div>' +
    '<div style="margin-top:8px;font-size:21px;color:var(--muted-foreground)">${TEXT[lang].subtitle}</div>' +
    '<div style="margin-top:20px;font-size:17px">${TEXT[lang].line}</div>'
  document.body.append(title)
  ${type(TEXT[lang].cover)}; mock.button().click()`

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
  for (const lang of ['en', 'zh'] as const) {
    await mock.load(800, 500, 2)
    await mock.run(cover(lang))
    await shot(lang === 'en' ? 'cover' : 'zh/cover')
  }
  await mock.load(256, 256, 2)
  await mock.run(ICON)
  await shot('icon')
} finally {
  await mock.close()
}
