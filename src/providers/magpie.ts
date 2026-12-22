import { listHttpModels } from './http.ts'
import { MAGPIE_DEFAULT_URL, MAGPIE_PROBE_TIMEOUT_MS, type ListModelsOutput } from './types.ts'

export async function probeMagpie(options: {
  baseUrl?: string
  fetcher?: typeof fetch
  timeoutMs?: number
} = {}): Promise<{ available: boolean; models: string[]; error?: string }> {
  const result = await listHttpModels({
    kind: 'openai',
    baseUrl: options.baseUrl ?? MAGPIE_DEFAULT_URL,
    apiKey: '',
    timeoutMs: options.timeoutMs ?? MAGPIE_PROBE_TIMEOUT_MS,
    fetcher: options.fetcher
  })
  if (result.error) return { available: false, models: [], error: result.error }
  return { available: true, models: result.models }
}

export async function listMagpieModels(options: {
  baseUrl?: string
  fetcher?: typeof fetch
  signal?: AbortSignal
} = {}): Promise<ListModelsOutput> {
  return listHttpModels({
    kind: 'openai',
    baseUrl: options.baseUrl ?? MAGPIE_DEFAULT_URL,
    apiKey: '',
    signal: options.signal,
    fetcher: options.fetcher
  })
}
