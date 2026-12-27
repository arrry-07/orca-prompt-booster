// Orca Prompt Booster trusted worker entrypoint.
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { createBridge, type BridgeHandle, type ConnectionState } from './bridge.ts'
import { resolveWorkspaceRoot } from './context.ts'
import { enhanceDraft } from './enhancer.ts'
import { isChinese, setLocale, t } from './i18n.ts'
import { clearProfilesCache, summarizeModelProfiles } from './model-profiles.ts'
import {
  DEFAULT_SETTINGS,
  type ModelMatchInfo,
  type ModelRef,
  type PageMessage,
  type PanelState,
  type Settings,
  type Source,
  type WorkerMessage
} from './protocol.ts'
import {
  ProviderError,
  buildModelOptions,
  buildSourceViews,
  callSourceModel,
  detectBuiltIns,
  listModelsForSource,
  testSourceModel,
  type BuiltInStatus,
  type ResolvedSource
} from './providers/index.ts'
import { validateBaseUrl } from './providers/http.ts'
import {
  SETTINGS_STORAGE_KEY,
  SOURCES_STORAGE_KEY,
  isHttpKind,
  parseModelRef,
  parseSourceSaveInput,
  sanitizeSettings,
  sanitizeStoredSources,
  secretKeyForSource,
  type StoredSource
} from './settings.ts'

/** Orca's language when it was last seen, for the status bar before any page connects. */
const LOCALE_STORAGE_KEY = 'locale'
const BUILT_IN_IDS = new Set(['magpie', 'claude', 'codex', 'agy'])

function invalidParams(message: string): Error & { code: 'invalid_params' } {
  const err = new Error(message) as Error & { code: 'invalid_params' }
  err.code = 'invalid_params'
  return err
}

function defaultUserDataDir(): string {
  const home = process.env.HOME || homedir()
  if (process.platform === 'win32') return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'orca')
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', 'orca')
  return join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'orca')
}

export interface ActivateOptions {
  fetcher?: typeof fetch
  createBridgeFn?: typeof createBridge
  detectBuiltInsFn?: typeof detectBuiltIns
  userDataDir?: string
  pageDir?: string
}

let activeStop: (() => Promise<void>) | null = null

export async function activateWithOptions(orca: OrcaWorkerApi, options: ActivateOptions = {}): Promise<void> {
  // The CLI mounts this worker on a mock host. Its teardown must never remove the live desktop button.
  const cliTest = Boolean(process.env.ORCA_PLUGIN_TEST_ROOT || process.env.ORCA_PLUGIN_CHECK_PANELS)
  const createBridgeFn = options.createBridgeFn ?? createBridge
  const detectBuiltInsFn = options.detectBuiltInsFn ?? detectBuiltIns
  const fetcher = options.fetcher
  const userDataDir = options.userDataDir ?? defaultUserDataDir()
  const pageDir = options.pageDir ?? resolve(import.meta.dirname, '..', 'page')

  let settings: Settings = { ...DEFAULT_SETTINGS }
  let storedSources: StoredSource[] = []
  const secretCache = new Map<string, string>()
  const modelCache = new Map<string, string[]>()
  let builtIn: BuiltInStatus = {
    magpie: { available: false, models: [] },
    claude: false,
    codex: false,
    agy: false
  }
  let connection: ConnectionState = 'connecting'
  let lastMatch: ModelMatchInfo | null = null
  const inflight = new Map<string, AbortController>()

  async function loadPersisted(): Promise<void> {
    const rawSettings = await orca.storage.get(SETTINGS_STORAGE_KEY).catch(() => null)
    settings = sanitizeSettings(rawSettings, DEFAULT_SETTINGS)
    const rawSources = await orca.storage.get(SOURCES_STORAGE_KEY).catch(() => null)
    storedSources = sanitizeStoredSources(rawSources)
    secretCache.clear()
    await Promise.all(storedSources.map(async (src) => {
      const value = await orca.secrets.get(secretKeyForSource(src.id)).catch(() => null)
      if (value) secretCache.set(src.id, value)
    }))
  }

  function currentSources(): Source[] {
    return buildSourceViews({
      stored: storedSources,
      keyExists: (id) => Boolean(secretCache.get(id)),
      builtIn
    })
  }

  function currentPanelState(): PanelState {
    return {
      settings,
      sources: currentSources(),
      connection,
      modelProfiles: summarizeModelProfiles(settings.profilesPath),
      lastMatch
    }
  }

  function currentConfigMessage(): WorkerMessage {
    const sources = currentSources()
    const models = buildModelOptions(sources, modelCache, [settings.primary, settings.fallback])
    const snap = summarizeModelProfiles(settings.profilesPath)
    const modelPatterns = [...new Set(snap.profiles.flatMap((p) => p.matchPatterns))]
    return { type: 'config', settings, models, modelPatterns }
  }

  function resolveSource(id: string): ResolvedSource | null {
    const view = currentSources().find((s) => s.id === id)
    if (!view) return null
    return {
      id: view.id,
      name: view.name,
      kind: view.kind,
      ...(view.baseUrl ? { baseUrl: view.baseUrl } : {}),
      apiKey: secretCache.get(view.id) ?? '',
      builtIn: view.builtIn,
      costly: view.costly
    }
  }

  function allKnownSecrets(): string[] {
    return [...secretCache.values()].filter((v) => v.length >= 4)
  }

  async function updateStatusBar(state: ConnectionState): Promise<void> {
    if (state === 'connected') {
      await orca.host.call('statusBar.update', {
        id: 'status',
        text: t('增强', 'Booster'),
        icon: 'zap',
        tone: 'neutral',
        tooltip: t('提示词增强已就绪', 'Prompt Booster is ready')
      }).catch(() => {})
    } else if (state === 'no-port') {
      await orca.host.call('statusBar.update', {
        id: 'status',
        text: t('增强: 需重开', 'Booster: reopen Orca'),
        icon: 'warning',
        tone: 'warning',
        tooltip: t('没有调试端口：请完全退出 Orca，再用带 --remote-debugging-port=0 的快捷方式打开', 'No debugging port. Quit Orca completely, then open it from a shortcut with --remote-debugging-port=0')
      }).catch(() => {})
    } else {
      await orca.host.call('statusBar.update', {
        id: 'status',
        text: t('增强…', 'Booster…'),
        icon: 'refresh',
        tone: 'neutral',
        tooltip: t('正在连接 Orca 聊天框', 'Connecting to Orca’s chat box')
      }).catch(() => {})
    }
  }

  function useLocale(locale: unknown): void {
    if (typeof locale !== 'string' || !setLocale(locale)) return
    void orca.storage.set(LOCALE_STORAGE_KEY, locale).catch(() => {})
    void updateStatusBar(connection)
  }

  let bridge: BridgeHandle

  function emitState(): void {
    orca.panels.post('state.changed', currentPanelState())
    bridge.broadcast(currentConfigMessage())
  }

  // Coalesce the panel and the in-chat menu. Only publish a snapshot after its write succeeds.
  let pendingSettings: Settings | undefined
  let saving: Promise<Settings> | undefined

  function saveSettings(patch: unknown): Promise<Settings> {
    const base = pendingSettings ?? settings
    const next = sanitizeSettings(patch, base)
    if (JSON.stringify(next) === JSON.stringify(base)) return saving ?? Promise.resolve(settings)
    pendingSettings = next
    return saving ??= flushSettings()
  }

  async function flushSettings(): Promise<Settings> {
    try {
      while (pendingSettings) {
        // A fixed window also bounds the wait while a slider is moving.
        await new Promise<void>((resolve) => setTimeout(resolve, 150))
        const next = pendingSettings
        if (JSON.stringify(next) !== JSON.stringify(settings)) {
          await orca.storage.set(SETTINGS_STORAGE_KEY, next as unknown as Record<string, any>)
          settings = next
          emitState()
        }
        if (pendingSettings === next) pendingSettings = undefined
      }
      return settings
    } finally {
      pendingSettings = undefined
      saving = undefined
    }
  }

  async function refreshBuiltIns(): Promise<void> {
    if (cliTest && !options.detectBuiltInsFn) return
    builtIn = await detectBuiltInsFn(fetcher)
    if (builtIn.magpie.models.length > 0) {
      modelCache.set('magpie', builtIn.magpie.models)
    }
  }

  // Runs at start and whenever the in-chat menu opens. Lists arrive one by one, so a slow CLI delays nobody.
  async function refreshModelLists(): Promise<void> {
    await refreshBuiltIns()
    emitState()
    await Promise.all(currentSources().map(async ({ id, available }) => {
      const source = resolveSource(id)
      if (!available || !source || modelCache.has(id)) return
      const { models } = await listModelsForSource(source, undefined, fetcher)
      if (models.length === 0) return
      modelCache.set(id, models)
      bridge.broadcast(currentConfigMessage())
    }))
  }

  async function handlePageMessage(targetId: string, message: PageMessage): Promise<void> {
    if (message.type === 'ready') {
      useLocale(message.locale)
      bridge.sendTo(targetId, currentConfigMessage())
      await refreshModelLists().catch(() => {})
      return
    }
    if (message.type === 'cancel') {
      const controller = inflight.get(message.requestId)
      if (controller) {
        inflight.delete(message.requestId)
        controller.abort()
      }
      return
    }
    if (message.type === 'set') {
      try {
        await saveSettings(message.settings)
      } catch {
        orca.log('Could not save settings; restoring the last saved configuration')
        bridge.sendTo(targetId, currentConfigMessage())
      }
      return
    }

    // message.type === 'enhance'
    const previous = inflight.get(message.requestId)
    if (previous) previous.abort()
    const controller = new AbortController()
    inflight.set(message.requestId, controller)
    const start = Date.now()
    try {
      const snapshot = pendingSettings ?? settings
      const workspacePath = snapshot.projectContext ? await resolveWorkspaceRoot(orca) : ''
      const result = await enhanceDraft({
        req: message,
        settings: snapshot,
        workspacePath,
        extraSecrets: allKnownSecrets(),
        fallbackLanguage: isChinese() ? 'Simplified Chinese' : 'English',
        signal: controller.signal,
        callModel: async (ref: ModelRef, input) => {
          const source = resolveSource(ref.sourceId)
          if (!source) {
            throw new ProviderError('no-model', t('找不到所选模型来源，请重新选择模型。', 'The selected model source no longer exists. Pick a model again.'))
          }
          return callSourceModel(
            source,
            { ...input, model: ref.model },
            fetcher
          )
        }
      })
      const ms = Date.now() - start
      if (result.status === 'ok') {
        if (result.match) {
          lastMatch = result.match
          orca.panels.post('state.changed', currentPanelState())
        }
        orca.log(`enhance ok model=${result.model.sourceId}/${result.model.model} target=${result.match?.profileId ?? 'generic'}(${result.match?.reason ?? 'none'}) tokens=${result.tokens ?? 'na'} fallback=${result.usedFallback} ms=${ms}`)
      } else {
        orca.log(`enhance error code=${result.code} ms=${ms}`)
      }
      bridge.sendTo(targetId, { type: 'result', requestId: message.requestId, result })
    } catch {
      bridge.sendTo(targetId, {
        type: 'result',
        requestId: message.requestId,
        result: { status: 'error', code: 'unknown', message: t('增强过程发生意外错误，请重试。', 'Something went wrong. Try again.') }
      })
    } finally {
      if (inflight.get(message.requestId) === controller) {
        inflight.delete(message.requestId)
      }
    }
  }

  await loadPersisted()
  const locale = await orca.storage.get(LOCALE_STORAGE_KEY).catch(() => null)
  setLocale(typeof locale === 'string' ? locale : Intl.DateTimeFormat().resolvedOptions().locale)

  bridge = createBridgeFn({
    userDataDir,
    pageDir,
    onMessage: (targetId, msg) => {
      void handlePageMessage(targetId, msg)
    },
    onStatus: (state) => {
      connection = state
      void updateStatusBar(state)
      orca.panels.post('state.changed', currentPanelState())
    },
    log: (msg) => orca.log(msg)
  })

  orca.panels.handle('state.get', async (input) => {
    useLocale(input?.locale)
    await refreshBuiltIns()
    return currentPanelState()
  })

  orca.panels.handle('settings.set', (input) => saveSettings(input))

  orca.panels.handle('profiles.reload', async () => {
    clearProfilesCache()
    const next = currentPanelState()
    orca.panels.post('state.changed', next)
    bridge.broadcast(currentConfigMessage())
    return next
  })

  orca.panels.handle('source.save', async (input) => {
    const parsed = parseSourceSaveInput(input)
    if (!parsed) throw invalidParams(t('模型来源参数不正确。', 'The model source is not valid.'))
    if (parsed.id && BUILT_IN_IDS.has(parsed.id)) {
      throw invalidParams(t('内置模型来源不能修改。', 'Built-in sources can’t be edited.'))
    }
    let normalizedUrl = parsed.baseUrl
    if (isHttpKind(parsed.kind)) {
      const check = validateBaseUrl(parsed.kind, parsed.baseUrl)
      if (!check.ok) throw invalidParams(check.error)
      normalizedUrl = check.baseUrl
    } else {
      normalizedUrl = ''
    }

    const existing = parsed.id ? storedSources.find((s) => s.id === parsed.id) : undefined
    // A saved key belongs to the host it was entered for; a new address must not receive it.
    if (existing?.baseUrl && normalizedUrl && new URL(existing.baseUrl).origin !== new URL(normalizedUrl).origin) {
      await orca.secrets.delete(secretKeyForSource(existing.id))
      secretCache.delete(existing.id)
      modelCache.delete(existing.id)
    }
    const id = existing ? existing.id : (parsed.id ?? `src_${randomUUID().slice(0, 8)}`)
    const record: StoredSource = isHttpKind(parsed.kind)
      ? { id, name: parsed.name, kind: parsed.kind, baseUrl: normalizedUrl }
      : { id, name: parsed.name, kind: parsed.kind }

    if (existing) {
      storedSources = storedSources.map((s) => (s.id === id ? record : s))
    } else {
      storedSources = [...storedSources, record]
    }
    await orca.storage.set(SOURCES_STORAGE_KEY, storedSources as unknown as Record<string, any>[])

    if (parsed.apiKey !== undefined) {
      if (parsed.apiKey === '') {
        await orca.secrets.delete(secretKeyForSource(id))
        secretCache.delete(id)
      } else {
        await orca.secrets.set(secretKeyForSource(id), parsed.apiKey)
        secretCache.set(id, parsed.apiKey)
      }
    }

    emitState()
    return currentSources().find((s) => s.id === id)!
  })

  orca.panels.handle('source.remove', async (input) => {
    const id = typeof input?.id === 'string' ? input.id.trim() : ''
    if (!id || BUILT_IN_IDS.has(id)) throw invalidParams(t('不能删除内置模型来源。', 'Built-in sources can’t be removed.'))
    storedSources = storedSources.filter((s) => s.id !== id)
    await orca.storage.set(SOURCES_STORAGE_KEY, storedSources as unknown as Record<string, any>[])
    await orca.secrets.delete(secretKeyForSource(id)).catch(() => {})
    secretCache.delete(id)
    modelCache.delete(id)

    const current = pendingSettings ?? settings
    const clear: Partial<Settings> = {}
    if (current.primary?.sourceId === id) clear.primary = null
    if (current.fallback?.sourceId === id) clear.fallback = null
    const before = settings
    if (clear.primary === null || clear.fallback === null) await saveSettings(clear)
    if (before === settings) emitState()
    return { ok: true as const }
  })

  orca.panels.handle('source.models', async (input, { signal }) => {
    const id = typeof input?.id === 'string' ? input.id.trim() : ''
    const source = resolveSource(id)
    if (!source) return { models: [], error: t('找不到该模型来源。', 'This model source no longer exists.') }
    const result = await listModelsForSource(source, signal, fetcher)
    if (!result.error && result.models.length > 0) {
      modelCache.set(id, result.models)
      bridge.broadcast(currentConfigMessage())
    }
    return result
  })

  const activeTests = new Map<string, ReturnType<typeof testSourceModel>>()
  orca.panels.handle('source.test', async (input, { signal }) => {
    const ref = parseModelRef(input)
    if (!ref) return { ok: false, ms: 0, message: t('请选择有效的模型来源和模型名。', 'Pick a model source and a model name.') }
    const source = resolveSource(ref.sourceId)
    if (!source) return { ok: false, ms: 0, message: t('找不到该模型来源。', 'This model source no longer exists.') }
    const key = JSON.stringify([ref.sourceId, ref.model])
    const active = activeTests.get(key)
    if (active) return active
    const request = testSourceModel(source, ref.model, signal, fetcher)
    activeTests.set(key, request)
    try {
      return await request
    } finally {
      activeTests.delete(key)
    }
  })

  activeStop = async () => {
    for (const controller of inflight.values()) controller.abort()
    inflight.clear()
    await saving?.catch(() => {})
    await bridge.stop()
  }

  if (cliTest && !options.createBridgeFn) {
    connection = 'no-port'
  } else {
    bridge.start()
  }
  void refreshModelLists().catch(() => {})
}

export default function activate(orca: OrcaWorkerApi): Promise<void> {
  return activateWithOptions(orca)
}

export async function deactivate(): Promise<void> {
  const stop = activeStop
  activeStop = null
  if (stop) await stop()
}
