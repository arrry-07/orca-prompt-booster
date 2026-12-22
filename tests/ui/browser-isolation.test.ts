import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { CdpClient } from '../../src/cdp.ts'
import { connectMockBrowser } from '../../tools/shoot.ts'

const path = '/devtools/browser/61072630-5370-4bfe-b41d-c7238371d9a6'

test('a missing or partial test port file never falls back to the live Orca app', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pb-empty-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dial = async (): Promise<never> => { throw new Error('unexpected connection') }
  assert.equal(await connectMockBrowser(dir, dial), null)
  for (const contents of ['12345', '12345\n/devtools/browser/6107', '70000\n' + path, '12345\n/devtools/page/other']) {
    await writeFile(join(dir, 'DevToolsActivePort'), contents)
    assert.equal(await connectMockBrowser(dir, dial), null)
  }
})

test('a foreign browser is only disconnected, never navigated or closed', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pb-identity-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'DevToolsActivePort'), '12345\r\n' + path + '\r\n')
  const calls: string[] = []
  let args = ['--headless=new', '--user-data-dir=' + dir + '-other']
  const dial = async (url: string): Promise<CdpClient> => {
    assert.equal(url, 'ws://127.0.0.1:12345' + path)
    return {
      async send<T>(method: string) { calls.push(method); return { arguments: args } as T },
      on() {}, onClose() {}, close() { calls.push('disconnect') }
    }
  }
  await assert.rejects(connectMockBrowser(dir, dial), /Refusing/)
  args = ['--user-data-dir=' + dir]
  await assert.rejects(connectMockBrowser(dir, dial), /Refusing/)
  assert.deepEqual(calls, ['Browser.getBrowserCommandLine', 'disconnect', 'Browser.getBrowserCommandLine', 'disconnect'])
  args.push('--headless=new')
  assert.equal((await connectMockBrowser(dir, dial))?.port, '12345')
})
