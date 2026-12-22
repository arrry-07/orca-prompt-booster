import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import {
  collectProjectContext,
  formatProjectContext,
  redactSensitiveText,
  safeContextPath,
  shouldIncludeHistory,
  trimConversationTurns
} from '../../src/context.ts'

test('redactSensitiveText masks common secrets and runtime API keys', () => {
  const raw = [
    'OPENAI_API_KEY=sk-1234567890abcdefghijklmnop',
    'Authorization: Bearer my.secret.token-value',
    'customKey=super-secret-value-9999',
    'https://admin:pass123@example.com/api'
  ].join('\n')
  const out = redactSensitiveText(raw, ['super-secret-value-9999'])
  assert.ok(!out.includes('sk-1234567890abcdefghijklmnop'))
  assert.ok(!out.includes('my.secret.token-value'))
  assert.ok(!out.includes('super-secret-value-9999'))
  assert.ok(!out.includes('pass123'))
  assert.ok(out.includes('[REDACTED]'))
})

test('shouldIncludeHistory respects off, always, and auto heuristics', () => {
  const turns = [{ role: 'user' as const, text: 'hello' }]
  assert.equal(shouldIncludeHistory('off', '刚才说的那个', turns), false)
  assert.equal(shouldIncludeHistory('always', 'hi', turns), true)
  assert.equal(shouldIncludeHistory('auto', '把标题改成月报', turns), false)
  assert.equal(shouldIncludeHistory('auto', '就按刚才说的第二种继续', turns), true)
  assert.equal(shouldIncludeHistory('auto', 'a'.repeat(180), turns), true)
})

test('trimConversationTurns strips code blocks when historyCode is off and enforces maxChars', () => {
  const turns = [
    { role: 'user' as const, text: '看代码：\n```ts\nconst secret = "sk-abcdefghijklmnopqrstuvwx"\n```' },
    { role: 'assistant' as const, text: '这是回复 ' + 'x'.repeat(2000) }
  ]
  const noCode = trimConversationTurns(turns, { maxTurns: 6, maxChars: 1000, includeCode: false })
  assert.ok(noCode.includes('[code block]'))
  assert.ok(!noCode.includes('sk-abcdefghijklmnopqrstuvwx'))
  assert.ok(noCode.length <= 1000)
})

test('collectProjectContext skips .env and rejects symlinks/junctions escaping workspace', async () => {
  const base = mkdtempSync(join(tmpdir(), 'pb-ctx-'))
  const ws = join(base, 'workspace')
  const outside = join(base, 'outside')
  const home = join(base, 'home')
  try {
    mkdirSync(ws, { recursive: true })
    mkdirSync(outside, { recursive: true })
    mkdirSync(home, { recursive: true })
    writeFileSync(join(ws, '.env'), 'API_KEY=should-never-read\n', 'utf8')
    writeFileSync(join(ws, 'AGENTS.md'), '项目规则：使用 TypeScript 严格模式。\n', 'utf8')
    writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE_SECRET_CONTENT', 'utf8')

    // Junction works on Windows without admin privileges; on POSIX use dir symlink.
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    symlinkSync(outside, join(ws, 'escape-link'), linkType)
    assert.equal(safeContextPath(ws, join(ws, '.env')), '')
    assert.equal(safeContextPath(ws, join(ws, 'escape-link')), '')
    assert.equal(safeContextPath(ws, join(ws, 'escape-link', 'secret.txt')), '')

    const claudeDir = join(home, '.claude')
    mkdirSync(join(outside, 'global'), { recursive: true })
    writeFileSync(join(outside, 'global', 'CLAUDE.md'), 'SHOULD_NOT_LOAD', 'utf8')
    symlinkSync(join(outside, 'global'), claudeDir, linkType)

    const bundle = await collectProjectContext({
      workspacePath: ws,
      includeProject: true,
      includeGlobalRules: true,
      home
    })
    const formatted = formatProjectContext(bundle)
    assert.ok(formatted.includes('项目规则'))
    assert.ok(!formatted.includes('should-never-read'))
    assert.ok(!formatted.includes('escape-link'))
    assert.ok(!formatted.includes('OUTSIDE_SECRET_CONTENT'))
    assert.ok(!formatted.includes('SHOULD_NOT_LOAD'))
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
