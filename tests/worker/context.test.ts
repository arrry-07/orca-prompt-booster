import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  MAX_GLOBAL_RULES_CHARS,
  MAX_PROJECT_RULES_CHARS,
  collectProjectContext,
  formatRules,
  formatWorkspaceContext,
  redactSensitiveText,
  safeContextPath,
  trimConversationTurns
} from '../../src/context.ts'

test('redactSensitiveText masks common secrets and runtime API keys', () => {
  const raw = [
    'OPENAI_API_KEY=sk-1234567890abcdefghijklmnop',
    'STRIPE=sk_live_1234567890abcdef1234',
    'STRIPE_RESTRICTED=rk_live_1234567890abcdef1234',
    'GITLAB=glpat-1234567890abcdefghij',
    'HF=hf_1234567890abcdefghijklmnop',
    'NPM=npm_1234567890abcdefghijklmnop',
    'PYPI=pypi-1234567890abcdefghijklmnop',
    'SENDGRID=SG.abcdefghijklmnop12.qrstuvwxyz12345678',
    'GROQ=gsk_1234567890abcdefghijklmnop',
    'SharedAccessKey=azureSecretValue123456==',
    'AccountKey=storageKeySecret987654==',
    'signing_key=mySigningSecretValue',
    'encryption_key=myEncryptionSecretValue',
    'db_pwd=myDbPassword123',
    'pass=inlinePassValue',
    'Authorization: Bearer my.secret.token-value',
    'customKey=super-secret-value-9999',
    'https://admin:pass123@example.com/api'
  ].join('\n')
  const out = redactSensitiveText(raw, ['super-secret-value-9999'])
  for (const leaked of [
    'sk-1234567890abcdefghijklmnop',
    'sk_live_1234567890abcdef1234',
    'rk_live_1234567890abcdef1234',
    'glpat-1234567890abcdefghij',
    'hf_1234567890abcdefghijklmnop',
    'npm_1234567890abcdefghijklmnop',
    'pypi-1234567890abcdefghijklmnop',
    'SG.abcdefghijklmnop12.qrstuvwxyz12345678',
    'gsk_1234567890abcdefghijklmnop',
    'azureSecretValue123456==',
    'storageKeySecret987654==',
    'mySigningSecretValue',
    'myEncryptionSecretValue',
    'myDbPassword123',
    'inlinePassValue',
    'my.secret.token-value',
    'super-secret-value-9999',
    'pass123'
  ]) {
    assert.ok(!out.includes(leaked), `Expected secret to be redacted: ${leaked}`)
  }
  assert.ok(out.includes('[REDACTED]'))
})

test('formatWorkspaceContext and formatRules format fields separately and respect limits', () => {
  const wsText = formatWorkspaceContext({
    os: 'Windows',
    projectName: 'demo',
    gitBranch: 'main',
    techStack: ['Node.js', 'TypeScript'],
    topEntries: ['src/', 'README.md'],
    changedFiles: ['M src/main.ts'],
    projectRules: [],
    globalRules: []
  })
  assert.ok(wsText.includes('OS: Windows'))
  assert.ok(wsText.includes('Project: demo'))
  assert.ok(wsText.includes('Git branch: main'))
  assert.ok(wsText.includes('Tech stack: Node.js, TypeScript'))
  assert.ok(wsText.includes('Top-level entries: src/, README.md'))
  assert.ok(wsText.includes('Modified files: M src/main.ts'))

  const rulesText = formatRules([
    { name: 'AGENTS.md', content: 'Rule A' },
    { name: 'CLAUDE.md', content: 'Rule B' }
  ], 1000)
  assert.equal(rulesText, '[AGENTS.md]\nRule A\n\n[CLAUDE.md]\nRule B')
  assert.equal(formatRules(undefined, 1000), '')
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
    const wsText = formatWorkspaceContext(bundle)
    const projRules = formatRules(bundle.projectRules, MAX_PROJECT_RULES_CHARS)
    const globalRules = formatRules(bundle.globalRules, MAX_GLOBAL_RULES_CHARS)
    assert.ok(projRules.includes('项目规则'))
    assert.ok(!wsText.includes('should-never-read'))
    assert.ok(!projRules.includes('should-never-read'))
    assert.ok(!wsText.includes('escape-link'))
    assert.ok(!projRules.includes('OUTSIDE_SECRET_CONTENT'))
    assert.ok(!globalRules.includes('SHOULD_NOT_LOAD'))
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
