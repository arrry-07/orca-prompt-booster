import { classifyCliFailure } from '../../src/providers/cli.ts'
import { assert, test } from 'orca/testing'
import { callHttpCompletion, listHttpModels, validateBaseUrl } from '../../src/providers/http.ts'
import { classifyHttpStatus, ProviderError } from '../../src/providers/types.ts'

test('validateBaseUrl rejects credentials, query strings, hashes, and bad schemes', () => {
  assert.equal(validateBaseUrl('openai', 'https://user:pass@api.example.com/v1').ok, false)
  assert.equal(validateBaseUrl('openai', 'https://api.example.com/v1?key=1').ok, false)
  assert.equal(validateBaseUrl('openai', 'https://api.example.com/v1#frag').ok, false)
  assert.equal(validateBaseUrl('openai', 'file:///etc/passwd').ok, false)
  const ok = validateBaseUrl('openai', 'http://127.0.0.1:3425/v1/')
  assert.deepEqual(ok, { ok: true, baseUrl: 'http://127.0.0.1:3425/v1' })
})

test('HTTP auth error (401) classifies as auth and never leaks apiKey', async () => {
  const secretKey = 'sk-test-ultra-secret-key-1234567890'
  const fakeFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ error: { message: `Invalid key: ${secretKey}` } }), {
      status: 401,
      headers: { 'content-type': 'application/json' }
    })

  let caught: unknown
  try {
    await callHttpCompletion({
      kind: 'openai',
      baseUrl: 'https://api.example.com/v1',
      apiKey: secretKey,
      input: { system: 'sys', prompt: 'hi', model: 'm1', effort: 'low' },
      fetcher: fakeFetch
    })
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof ProviderError)
  assert.equal((caught as ProviderError).code, 'auth')
  assert.ok(!(caught as Error).message.includes(secretKey))
})

test('HTTP 429 classifies as rate-limit and timeout/abort behave properly', async () => {
  const rateLimitFetch: typeof fetch = async () =>
    new Response('{"error":{"message":"rate limit exceeded"}}', { status: 429 })
  await assert.rejects(
    () =>
      callHttpCompletion({
        kind: 'openai',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'k12345',
        input: { system: 'sys', prompt: 'hi', model: 'm1', effort: '' },
        fetcher: rateLimitFetch
      }),
    (err: unknown) => err instanceof ProviderError && err.code === 'rate-limit'
  )

  const controller = new AbortController()
  const hangingFetch: typeof fetch = async (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  const promise = callHttpCompletion({
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'k12345',
    input: { system: 'sys', prompt: 'hi', model: 'claude-3-5-sonnet', effort: '', signal: controller.signal },
    fetcher: hangingFetch
  })
  controller.abort()
  await assert.rejects(
    () => promise,
    (err: unknown) => err instanceof ProviderError && err.code === 'cancelled'
  )
})

test('supports openai, anthropic, and gemini responses and model lists', async () => {
  const geminiFetch: typeof fetch = async (url) => {
    const href = String(url)
    if (href.endsWith('/models')) {
      return new Response(JSON.stringify({
        models: [
          { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/embedding-001', supportedGenerationMethods: ['embedContent'] }
        ]
      }), { status: 200 })
    }
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '{"status":"ok","prompt":"ok"}' }] }, finishReason: 'STOP' }],
      usageMetadata: { totalTokenCount: 42 }
    }), { status: 200 })
  }
  const models = await listHttpModels({
    kind: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'gm-12345',
    fetcher: geminiFetch
  })
  assert.deepEqual(models, { models: ['gemini-2.5-flash'] })

  const out = await callHttpCompletion({
    kind: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'gm-12345',
    input: { system: 'sys', prompt: 'hi', model: 'gemini-2.5-flash', effort: 'low' },
    fetcher: geminiFetch
  })
  assert.equal(out.tokens, 42)
  assert.equal(out.text, '{"status":"ok","prompt":"ok"}')

  const anthropicFetch: typeof fetch = async () =>
    new Response(JSON.stringify({
      content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: '{"status":"ok","prompt":"done"}' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 20 }
    }), { status: 200 })
  const aOut = await callHttpCompletion({
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'ant-12345',
    input: { system: 'sys', prompt: 'hi', model: 'claude-sonnet-4', effort: '' },
    fetcher: anthropicFetch
  })
  assert.equal(aOut.tokens, 30)
  assert.equal(aOut.text, '{"status":"ok","prompt":"done"}')
})

test('HTTP sends temperature 0.25 and 8192 max tokens, omits Anthropic temperature with thinking, and retries on temperature 400', async () => {
  const seenBodies: Array<{ url: string; body: Record<string, any> }> = []
  const captureFetch = (statusSequence: number[] = [200]): typeof fetch => async (url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'))
    seenBodies.push({ url: String(url), body })
    const status = statusSequence.shift() ?? 200
    if (status !== 200) {
      return new Response(JSON.stringify({ error: { message: 'Unsupported parameter: temperature' } }), { status })
    }
    if (String(url).includes('/messages')) {
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }), { status: 200 })
    }
    if (String(url).includes(':generateContent')) {
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }), { status: 200 })
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }), { status: 200 })
  }

  await callHttpCompletion({
    kind: 'openai',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'k12345',
    input: { system: 'sys', prompt: 'hi', model: 'm1', effort: '', temperature: 0.25 },
    fetcher: captureFetch([400, 200])
  })
  assert.equal(seenBodies[0].body.max_tokens, 8192)
  assert.equal(seenBodies[0].body.temperature, 0.25)
  assert.equal('temperature' in seenBodies[1].body, false)

  seenBodies.length = 0
  await callHttpCompletion({
    kind: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'k12345',
    input: { system: 'sys', prompt: 'hi', model: 'gemini-2.5-flash', effort: '', temperature: 0.25 },
    fetcher: captureFetch()
  })
  assert.equal(seenBodies[0].body.generationConfig.maxOutputTokens, 8192)
  assert.equal(seenBodies[0].body.generationConfig.temperature, 0.25)

  seenBodies.length = 0
  await callHttpCompletion({
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'k12345',
    input: { system: 'sys', prompt: 'hi', model: 'claude-sonnet-4', effort: 'low', temperature: 0.25 },
    fetcher: captureFetch()
  })
  assert.equal('temperature' in seenBodies[0].body, false)
  assert.equal(seenBodies[0].body.max_tokens, 8192)

  seenBodies.length = 0
  await callHttpCompletion({
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'k12345',
    input: { system: 'sys', prompt: 'hi', model: 'claude-sonnet-4', effort: '', temperature: 0.25 },
    fetcher: captureFetch()
  })
  assert.equal(seenBodies[0].body.temperature, 0.25)
  assert.equal(seenBodies[0].body.max_tokens, 8192)
})

test('a switched-off model is not reported as a login problem', () => {
  const off = classifyCliFailure('unexpected status 403 Forbidden: model codex/gpt-6-luna is not one of the models ticked for ChatGPT in magpie')
  assert.equal(off.code, 'unknown')
  assert.match(off.message, /Pick another/)
  assert.equal(classifyHttpStatus(403, 'MiniMax Code: model DeepSeek-Flash is not available to this account').code, 'unknown')
  assert.equal(classifyHttpStatus(403, 'invalid api key').code, 'auth')
  assert.equal(classifyCliFailure('401 Unauthorized: please run codex login').code, 'auth')
})
