import type { Effort, ModelOption, ModelRef, Source, SourceKind } from '../protocol.ts'
import type { StoredSource } from '../settings.ts'
import { t } from '../i18n.ts'
import { callCliCompletion, findCliBinary, listCliModels, type CliKind } from './cli.ts'
import { callHttpCompletion, listHttpModels } from './http.ts'
import { listMagpieModels, probeMagpie } from './magpie.ts'
import {
  MAGPIE_DEFAULT_URL,
  ProviderError,
  TEST_TIMEOUT_MS,
  type CompletionOutput,
  type ListModelsOutput,
  type ResolvedSource
} from './types.ts'

export { ProviderError } from './types.ts'
export type { CompletionOutput, ResolvedSource } from './types.ts'

export interface BuiltInStatus {
  magpie: { available: boolean; models: string[] }
  claude: boolean
  codex: boolean
  agy: boolean
}

export function isCliKind(kind: SourceKind): kind is CliKind {
  return kind === 'cli-claude' || kind === 'cli-codex' || kind === 'cli-agy'
}

export function buildSourceViews(options: {
  stored: readonly StoredSource[]
  keyExists: (sourceId: string) => boolean
  builtIn: BuiltInStatus
}): Source[] {
  const builtIns: Source[] = [
    {
      id: 'magpie',
      name: 'Magpie',
      kind: 'openai',
      baseUrl: MAGPIE_DEFAULT_URL,
      builtIn: true,
      hasKey: false,
      available: options.builtIn.magpie.available,
      costly: false
    },
    {
      id: 'claude',
      name: 'Claude CLI',
      kind: 'cli-claude',
      builtIn: true,
      hasKey: false,
      available: options.builtIn.claude,
      costly: false
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      kind: 'cli-codex',
      builtIn: true,
      hasKey: false,
      available: options.builtIn.codex,
      costly: true
    },
    {
      id: 'agy',
      name: 'Antigravity CLI',
      kind: 'cli-agy',
      builtIn: true,
      hasKey: false,
      available: options.builtIn.agy,
      costly: true
    }
  ]

  const custom: Source[] = options.stored.map((item) => ({
    id: item.id,
    name: item.name,
    kind: item.kind,
    ...(item.baseUrl ? { baseUrl: item.baseUrl } : {}),
    builtIn: false,
    hasKey: options.keyExists(item.id),
    available: true,
    costly: item.kind === 'cli-codex' || item.kind === 'cli-agy'
  }))

  return [...builtIns, ...custom]
}

export async function detectBuiltIns(fetcher?: typeof fetch): Promise<BuiltInStatus> {
  const [magpie, claudeBin, codexBin, agyBin] = await Promise.all([
    probeMagpie({ fetcher }),
    findCliBinary('cli-claude'),
    findCliBinary('cli-codex'),
    findCliBinary('cli-agy')
  ])
  return {
    magpie: { available: magpie.available, models: magpie.models },
    claude: Boolean(claudeBin),
    codex: Boolean(codexBin),
    agy: Boolean(agyBin)
  }
}

export function buildModelOptions(
  sources: readonly Source[],
  cachedModels: ReadonlyMap<string, readonly string[]>,
  refs: readonly (ModelRef | null)[]
): ModelOption[] {
  const out: ModelOption[] = []
  const seen = new Set<string>()
  const add = (source: Source, model: string) => {
    const clean = model.trim()
    if (!clean) return
    const key = `${source.id}\0${clean}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({
      sourceId: source.id,
      model: clean,
      label: clean,
      group: source.name,
      costly: source.costly
    })
  }
  for (const source of sources) {
    if (!source.available) continue
    for (const model of cachedModels.get(source.id) ?? []) add(source, model)
  }
  for (const ref of refs) {
    if (!ref) continue
    const source = sources.find((s) => s.id === ref.sourceId)
    if (source) add(source, ref.model)
  }
  return out
}

export async function listModelsForSource(
  source: ResolvedSource,
  signal?: AbortSignal,
  fetcher?: typeof fetch
): Promise<ListModelsOutput> {
  if (source.id === 'magpie') return listMagpieModels({ baseUrl: source.baseUrl, signal, fetcher })
  if (isCliKind(source.kind)) return listCliModels(source.kind, signal)
  return listHttpModels({
    kind: source.kind,
    baseUrl: source.baseUrl ?? '',
    apiKey: source.apiKey ?? '',
    signal,
    fetcher
  })
}

export async function callSourceModel(
  source: ResolvedSource,
  input: { system: string; prompt: string; model: string; effort: Effort; signal?: AbortSignal; timeoutMs?: number },
  fetcher?: typeof fetch
): Promise<CompletionOutput> {
  if (isCliKind(source.kind)) {
    return callCliCompletion({ kind: source.kind, input })
  }
  return callHttpCompletion({
    kind: source.kind,
    baseUrl: source.baseUrl ?? '',
    apiKey: source.apiKey ?? '',
    input,
    fetcher
  })
}

export async function testSourceModel(
  source: ResolvedSource,
  model: string,
  signal?: AbortSignal,
  fetcher?: typeof fetch
): Promise<{ ok: boolean; ms: number; message: string }> {
  const start = Date.now()
  try {
    const out = await callSourceModel(
      source,
      {
        system: 'You are a connectivity test. Reply with OK.',
        prompt: 'Reply with OK.',
        model,
        effort: '',
        signal,
        timeoutMs: TEST_TIMEOUT_MS
      },
      fetcher
    )
    const ms = Date.now() - start
    const tokenText = out.tokens !== null ? t(`，消耗 ${out.tokens} token`, `, ${out.tokens} tokens`) : ''
    return { ok: true, ms, message: t(`连接成功（${ms} ms${tokenText}）。`, `Connected (${ms} ms${tokenText}).`) }
  } catch (err) {
    const ms = Date.now() - start
    const message = err instanceof ProviderError ? err.message : t('连接失败，请检查设置。', 'The connection failed. Check the settings.')
    return { ok: false, ms, message }
  }
}
