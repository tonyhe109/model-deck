import { hostname } from 'node:os'
import type { OrcaWorkerApi } from 'orca/worker'
import type { JsonValue } from 'orca/host'
import {
  getWorkerStrings,
  resolveWorkerLocale,
  type ResolvedLocale,
  type UiLocale
} from './i18n.ts'
import { createOrcaBackend, LOCAL_HOST_ID, type OrcaBackend } from './orca-backend.ts'
import {
  PRESETS_STORAGE_KEY,
  REMOTE_APPLIED_STORAGE_KEY,
  cloneBotConfig,
  clonePreset,
  filterPresetsForHost,
  normalizeStoredPresets,
  sameBotConfig,
  summarizeStatusBar
} from './presets.ts'
import type {
  BotConfig,
  BotInfo,
  EngineCatalogEntry,
  EngineUsage,
  HostSummary,
  Preset,
  RemoteAppliedRecord,
  SwitchItemResult,
  SwitchSummary,
  SwitcherState
} from './protocol.ts'

const STATUS_BAR_ITEM_ID = 'model-deck-status'
const PANEL_ID = 'deck'
const LOCALE_STORAGE_KEY = 'model-deck.locale.v1'

type RemoteAppliedStore = Record<string, Record<string, RemoteAppliedRecord>>

function makeCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeRemoteAppliedStore(raw: unknown): RemoteAppliedStore {
  const store: RemoteAppliedStore = {}
  if (!isRecord(raw)) return store
  for (const [hostId, botsMap] of Object.entries(raw)) {
    const cleanHostId = hostId.trim()
    if (!cleanHostId || cleanHostId === LOCAL_HOST_ID || !isRecord(botsMap)) continue
    const normalizedBots: Record<string, RemoteAppliedRecord> = {}
    for (const [botName, entry] of Object.entries(botsMap)) {
      if (!botName.trim() || !isRecord(entry)) continue
      const agent = typeof entry.agent === 'string' ? entry.agent.trim() : ''
      if (!agent) continue
      const model = typeof entry.model === 'string' ? entry.model.trim() : ''
      const effort = typeof entry.effort === 'string' ? entry.effort.trim() : ''
      const appliedAt =
        typeof entry.appliedAt === 'number' && Number.isFinite(entry.appliedAt)
          ? entry.appliedAt
          : Date.now()
      normalizedBots[botName] = { agent, model, effort, appliedAt }
    }
    if (Object.keys(normalizedBots).length > 0) {
      store[cleanHostId] = normalizedBots
    }
  }
  return store
}

function createFallbackLocalHost(botCount: number): HostSummary {
  const label = hostname().replace(/\.local$/i, '').trim() || 'Local'
  return {
    id: LOCAL_HOST_ID,
    label,
    kind: 'local',
    environmentSelector: null,
    source: 'local',
    botCount,
    online: true,
    writable: true
  }
}

/**
 * Strip `undefined` object properties and normalize non-finite numbers so every
 * value returned from `orca.panels.handle` or sent via `orca.panels.post` passes
 * Orca's strict JSON runtime validation.
 */
export function toStrictJson<T>(value: T): T {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'number') {
    return (Number.isFinite(value) ? value : null) as unknown as T
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : toStrictJson(item))) as unknown as T
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (val === undefined) continue
      out[key] = toStrictJson(val)
    }
    return out as T
  }
  return null as unknown as T
}

function extractPresetQuery(args: unknown): string {
  if (typeof args === 'string') return args.trim()
  if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
    const rec = args as Record<string, unknown>
    if (typeof rec.id === 'string' && rec.id.trim()) return rec.id.trim()
    if (typeof rec.name === 'string' && rec.name.trim()) return rec.name.trim()
    if (typeof rec.preset === 'string' && rec.preset.trim()) return rec.preset.trim()
  }
  return ''
}

export function activateWithBackend(orca: OrcaWorkerApi, backend: OrcaBackend): void {
  const cachedCatalogByHost = new Map<
    string,
    { engines: EngineCatalogEntry[]; catalogFallback: boolean }
  >()
  let cachedUsage: Record<string, EngineUsage> | null = null
  let cachedFrameLocale: string | null = null

  function logDegradedEngines(engines: readonly EngineCatalogEntry[]): void {
    for (const eng of engines) {
      if (eng.error) {
        orca.log(`Catalog silently degraded for ${eng.id}: ${eng.error}`)
      }
    }
  }

  async function resolveCurrentLocale(frameLocaleInput?: string | null): Promise<{
    resolved: ResolvedLocale
    orcaUiLanguage: string | null
  }> {
    const trimmedFrame =
      typeof frameLocaleInput === 'string' && frameLocaleInput.trim()
        ? frameLocaleInput.trim()
        : null

    if (trimmedFrame) {
      if (cachedFrameLocale !== trimmedFrame) {
        cachedFrameLocale = trimmedFrame
        try {
          await orca.storage.set(LOCALE_STORAGE_KEY, trimmedFrame)
        } catch {
          // Ignore storage write errors when storage capability is absent.
        }
      }
    } else if (cachedFrameLocale === null) {
      try {
        const stored = await orca.storage.get(LOCALE_STORAGE_KEY)
        if (typeof stored === 'string' && stored.trim()) {
          cachedFrameLocale = stored.trim()
        }
      } catch {
        // Ignore storage read errors.
      }
    }

    let orcaUiLanguage: string | null = null
    if (typeof backend.readOrcaUiLanguage === 'function') {
      try {
        orcaUiLanguage = await backend.readOrcaUiLanguage()
      } catch {
        orcaUiLanguage = null
      }
    }

    const resolved = resolveWorkerLocale({
      frameLocale: trimmedFrame,
      orcaSettingLocale: orcaUiLanguage,
      cachedFrameLocale
    })
    return { resolved, orcaUiLanguage }
  }

  async function loadAllPresets(): Promise<Preset[]> {
    const raw = await orca.storage.get(PRESETS_STORAGE_KEY)
    return normalizeStoredPresets(raw)
  }

  async function saveAllPresets(presets: Preset[]): Promise<Preset[]> {
    const normalized = normalizeStoredPresets(presets)
    await orca.storage.set(PRESETS_STORAGE_KEY, normalized as unknown as JsonValue)
    return normalized
  }

  async function loadRemoteApplied(): Promise<RemoteAppliedStore> {
    try {
      const raw = await orca.storage.get(REMOTE_APPLIED_STORAGE_KEY)
      return normalizeRemoteAppliedStore(raw)
    } catch {
      return {}
    }
  }

  async function saveRemoteApplied(store: RemoteAppliedStore): Promise<void> {
    try {
      await orca.storage.set(REMOTE_APPLIED_STORAGE_KEY, store as unknown as JsonValue)
    } catch {
      // Ignore storage errors if storage capability is unavailable.
    }
  }

  async function fetchHostsAndBots(locale: UiLocale): Promise<{
    hosts: HostSummary[]
    localBots: BotInfo[]
    remoteBotsByHost: Record<string, BotInfo[]>
    warnings: string[]
  }> {
    if (typeof backend.listHosts === 'function') {
      return backend.listHosts(locale)
    }
    const { bots, warnings } = await backend.listBots(locale)
    const normalizedLocal = bots.map((b) => ({
      ...b,
      hostId: b.hostId ?? LOCAL_HOST_ID,
      hostKind: b.hostKind ?? ('local' as const),
      configReadable: b.configReadable ?? true,
      lastApplied: null
    }))
    return {
      hosts: [createFallbackLocalHost(normalizedLocal.length)],
      localBots: normalizedLocal,
      remoteBotsByHost: {},
      warnings
    }
  }

  async function resolveCatalogForHost(
    host: HostSummary,
    locale: UiLocale,
    forceRefresh: boolean
  ): Promise<{ engines: EngineCatalogEntry[]; catalogFallback: boolean }> {
    const cacheKey = host.kind === 'remote' && host.environmentSelector ? host.id : LOCAL_HOST_ID
    const existing = cachedCatalogByHost.get(cacheKey)
    if (!forceRefresh && existing) {
      return existing
    }
    const envSelector = host.kind === 'remote' ? host.environmentSelector : null
    const res = await backend.listCatalog(locale, envSelector)
    logDegradedEngines(res.engines)
    const entry = {
      engines: res.engines,
      catalogFallback: Boolean(res.catalogFallback)
    }
    cachedCatalogByHost.set(cacheKey, entry)
    return entry
  }

  async function refreshCatalogAndUsage(
    locale: UiLocale,
    hostId?: string | null
  ): Promise<{
    engines: EngineCatalogEntry[]
    catalogFallback: boolean
    usage: Record<string, EngineUsage>
    warnings: string[]
    refreshedAt: number
  }> {
    const requestedHostId = typeof hostId === 'string' && hostId.trim() ? hostId.trim() : LOCAL_HOST_ID
    let targetHost: HostSummary = createFallbackLocalHost(0)
    if (requestedHostId !== LOCAL_HOST_ID) {
      const discovered = await fetchHostsAndBots(locale)
      const matched = discovered.hosts.find((h) => h.id === requestedHostId)
      if (matched) targetHost = matched
    }

    const [catalogRes, usageRes] = await Promise.all([
      resolveCatalogForHost(targetHost, locale, true),
      targetHost.kind === 'local'
        ? backend.listUsage(locale)
        : Promise.resolve({ usage: {} as Record<string, EngineUsage>, warnings: [] as string[] })
    ])
    if (targetHost.kind === 'local') {
      cachedUsage = usageRes.usage
    }
    return {
      engines: catalogRes.engines,
      catalogFallback: catalogRes.catalogFallback,
      usage: targetHost.kind === 'local' ? usageRes.usage : {},
      warnings: [],
      refreshedAt: Date.now()
    }
  }

  async function updateStatusBar(
    localBots: readonly BotInfo[],
    localPresets: readonly Preset[],
    locale: UiLocale
  ): Promise<void> {
    if (!orca.host.has('statusBar.update')) return
    const status = summarizeStatusBar(localBots, localPresets, locale)
    try {
      await orca.host.call('statusBar.update', {
        id: STATUS_BAR_ITEM_ID,
        text: status.text,
        icon: 'layers',
        tone: status.tone,
        tooltip: status.tooltip
      })
    } catch (error) {
      orca.log(`statusBar.update failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function buildState(options?: {
    hostId?: string | null
    refreshCatalog?: boolean
    locale?: string | null
  }): Promise<SwitcherState> {
    const { resolved, orcaUiLanguage } = await resolveCurrentLocale(options?.locale)
    const locale = resolved.locale
    const requestedHostId =
      typeof options?.hostId === 'string' && options.hostId.trim()
        ? options.hostId.trim()
        : LOCAL_HOST_ID

    const [hostsBundle, allPresets, remoteApplied] = await Promise.all([
      fetchHostsAndBots(locale),
      loadAllPresets(),
      loadRemoteApplied()
    ])

    const activeHost =
      hostsBundle.hosts.find((h) => h.id === requestedHostId) ??
      hostsBundle.hosts.find((h) => h.kind === 'local') ??
      createFallbackLocalHost(hostsBundle.localBots.length)

    const isLocal = activeHost.kind === 'local'
    const [catalogBundle, usageRes] = await Promise.all([
      resolveCatalogForHost(activeHost, locale, Boolean(options?.refreshCatalog)),
      isLocal
        ? backend.listUsage(locale)
        : Promise.resolve({ usage: {} as Record<string, EngineUsage>, warnings: [] as string[] })
    ])

    if (isLocal) {
      cachedUsage = usageRes.usage
    }

    let bots: BotInfo[]
    if (isLocal) {
      bots = hostsBundle.localBots
    } else {
      const hostAppliedMap = remoteApplied[activeHost.id] ?? {}
      const rawRemote = hostsBundle.remoteBotsByHost[activeHost.id] ?? []
      bots = rawRemote.map((bot) => ({
        ...bot,
        hostId: activeHost.id,
        hostKind: 'remote',
        configReadable: false,
        current: { agent: '', model: '', effort: '' },
        lastApplied: hostAppliedMap[bot.name] ? { ...hostAppliedMap[bot.name]! } : null
      }))
    }

    const hostPresets = filterPresetsForHost(allPresets, activeHost.id)
    const localPresets = filterPresetsForHost(allPresets, LOCAL_HOST_ID)

    const state: SwitcherState = {
      hosts: hostsBundle.hosts,
      activeHostId: activeHost.id,
      activeHost,
      bots,
      engines: catalogBundle.engines,
      catalogFallback: catalogBundle.catalogFallback,
      usage: isLocal ? (cachedUsage ?? {}) : {},
      presets: hostPresets,
      warnings: isLocal ? [...hostsBundle.warnings] : [],
      locale,
      localeSource: resolved.source,
      orcaUiLanguage,
      refreshedAt: Date.now()
    }

    await updateStatusBar(hostsBundle.localBots, localPresets, locale)
    return state
  }

  async function applyChanges(
    changes: Record<string, BotConfig>,
    presetName?: string,
    frameLocale?: string | null,
    hostId?: string | null
  ): Promise<{ summary: SwitchSummary; state: SwitcherState }> {
    const { resolved } = await resolveCurrentLocale(frameLocale)
    const locale = resolved.locale
    const s = getWorkerStrings(locale)
    const requestedHostId =
      typeof hostId === 'string' && hostId.trim() ? hostId.trim() : LOCAL_HOST_ID

    const hostsBundle = await fetchHostsAndBots(locale)
    const targetHost = hostsBundle.hosts.find((h) => h.id === requestedHostId)
    if (!targetHost) {
      throw makeCodedError('invalid_params', s.errHostNotFound(requestedHostId))
    }

    if (targetHost.kind === 'remote' && (!targetHost.writable || !targetHost.environmentSelector)) {
      throw makeCodedError('invalid_params', s.errRemoteHostReadOnly(targetHost.label))
    }

    const currentBots =
      targetHost.kind === 'local'
        ? hostsBundle.localBots
        : (hostsBundle.remoteBotsByHost[targetHost.id] ?? [])
    const currentByName = new Map(currentBots.map((bot) => [bot.name, bot]))

    const remoteApplied = targetHost.kind === 'remote' ? await loadRemoteApplied() : {}
    let remoteAppliedDirty = false

    const results: SwitchItemResult[] = []
    let succeeded = 0
    let failed = 0
    let skipped = 0

    for (const [botName, rawTarget] of Object.entries(changes)) {
      const target = cloneBotConfig(rawTarget)
      const existing = currentByName.get(botName)
      if (!existing) {
        skipped += 1
        results.push({
          botName,
          ok: false,
          skipped: true,
          previous: { agent: '', model: '', effort: '' },
          target,
          error: s.errBotNotFound
        })
        continue
      }

      if (!target.agent) {
        failed += 1
        results.push({
          botName,
          ok: false,
          previous: cloneBotConfig(existing.current),
          target,
          error: s.errEmptyTargetAgent
        })
        continue
      }

      if (targetHost.kind === 'local' && sameBotConfig(existing.current, target)) {
        skipped += 1
        results.push({
          botName,
          ok: true,
          skipped: true,
          previous: cloneBotConfig(existing.current),
          target
        })
        continue
      }

      try {
        if (targetHost.kind === 'remote') {
          await backend.setBotConfig(botName, target, undefined, targetHost.environmentSelector)
          if (!remoteApplied[targetHost.id]) remoteApplied[targetHost.id] = {}
          remoteApplied[targetHost.id]![botName] = {
            agent: target.agent,
            model: target.model,
            effort: target.effort,
            appliedAt: Date.now()
          }
          remoteAppliedDirty = true
        } else {
          await backend.setBotConfig(botName, target, existing.current)
        }
        succeeded += 1
        results.push({
          botName,
          ok: true,
          previous: cloneBotConfig(existing.current),
          target
        })
      } catch (error) {
        failed += 1
        const msg = error instanceof Error ? error.message : String(error)
        orca.log(`orca bot set failed for ${botName} (host=${targetHost.id}): ${msg}`)
        results.push({
          botName,
          ok: false,
          previous: cloneBotConfig(existing.current),
          target,
          error: msg
        })
      }
    }

    if (remoteAppliedDirty) {
      await saveRemoteApplied(remoteApplied)
    }

    const summary: SwitchSummary = {
      total: Object.keys(changes).length,
      succeeded,
      failed,
      skipped,
      results,
      hostId: targetHost.id,
      ...(typeof presetName === 'string' && presetName.trim() ? { presetName: presetName.trim() } : {})
    }

    const state = toStrictJson(
      await buildState({ hostId: targetHost.id, refreshCatalog: false, locale: frameLocale })
    )
    orca.panels.post('switcher.stateChanged', state)
    return toStrictJson({ summary, state })
  }

  async function applyPresetByQuery(query: string): Promise<string> {
    const { resolved } = await resolveCurrentLocale()
    const locale = resolved.locale
    const s = getWorkerStrings(locale)
    const [allPresets, { bots }] = await Promise.all([loadAllPresets(), backend.listBots(locale)])
    const presets = filterPresetsForHost(allPresets, LOCAL_HOST_ID)

    if (!query) {
      try {
        await backend.openPanel(PANEL_ID)
      } catch {
        // Ignore panel open failure if no workspace window is focused.
      }
      if (presets.length === 0) {
        return s.cmdNoSavedPresets
      }
      return s.cmdChoosePresetInPanel(presets.map((p) => p.name))
    }

    const lower = query.toLowerCase()
    const preset = presets.find(
      (p) => p.id.toLowerCase() === lower || p.name.toLowerCase() === lower
    )
    if (!preset) {
      throw makeCodedError('invalid_params', s.errPresetNotFound(query))
    }

    const changes: Record<string, BotConfig> = {}
    const skippedNewBots: string[] = []
    for (const bot of bots) {
      const target = preset.entries[bot.name]
      if (!target) {
        skippedNewBots.push(bot.name)
        continue
      }
      if (!sameBotConfig(bot.current, target)) {
        changes[bot.name] = cloneBotConfig(target)
      }
    }

    let message: string
    if (Object.keys(changes).length === 0) {
      message =
        skippedNewBots.length > 0
          ? s.msgPresetAlreadyActiveWithSkipped(preset.name, skippedNewBots)
          : s.msgPresetAlreadyActive(bots.length, preset.name)
      const state = toStrictJson(await buildState({ hostId: LOCAL_HOST_ID, refreshCatalog: false }))
      orca.panels.post('switcher.stateChanged', state)
    } else {
      const { summary } = await applyChanges(changes, preset.name, undefined, LOCAL_HOST_ID)
      const failedDetails = summary.results
        .filter((r) => !r.ok && !r.skipped)
        .map((r) => `${r.botName}: ${r.error ?? s.msgFailedItemFallback}`)
      message = s.msgPresetApplied(
        preset.name,
        summary.succeeded,
        summary.failed,
        skippedNewBots,
        failedDetails
      )
    }

    if (orca.host.has('notifications.show') && orca.grantedCapabilities.includes('notifications:show')) {
      try {
        await orca.host.call('notifications.show', {
          title: s.brand,
          body: message
        })
      } catch {
        // Ignore notification delivery errors.
      }
    }

    return message
  }

  // Panel RPC handlers
  orca.panels.handle('switcher.getState', async (input) => {
    return toStrictJson(
      await buildState({
        hostId: input?.hostId,
        refreshCatalog: Boolean(input?.refreshCatalog),
        locale: input?.locale
      })
    )
  })

  orca.panels.handle('switcher.refreshCatalog', async (input) => {
    const { resolved } = await resolveCurrentLocale(input?.locale)
    return toStrictJson(await refreshCatalogAndUsage(resolved.locale, input?.hostId))
  })

  orca.panels.handle('switcher.applyChanges', async (input) => {
    const { resolved } = await resolveCurrentLocale(input?.locale)
    const s = getWorkerStrings(resolved.locale)
    if (!input || typeof input.changes !== 'object' || input.changes === null) {
      throw makeCodedError('invalid_params', s.errInvalidChanges)
    }
    return toStrictJson(
      await applyChanges(input.changes, input.presetName, input.locale, input.hostId)
    )
  })

  orca.panels.handle('switcher.savePreset', async (input) => {
    const { resolved } = await resolveCurrentLocale(input?.locale)
    const s = getWorkerStrings(resolved.locale)
    const targetHostId =
      typeof input?.hostId === 'string' && input.hostId.trim()
        ? input.hostId.trim()
        : LOCAL_HOST_ID
    const name = typeof input?.name === 'string' ? input.name.trim() : ''
    if (!name) {
      throw makeCodedError('invalid_params', s.errPresetNameEmpty)
    }
    if (name.length > 32) {
      throw makeCodedError('invalid_params', s.errPresetNameTooLong)
    }

    const allPresets = await loadAllPresets()
    const hostPresets = filterPresetsForHost(allPresets, targetHostId)
    const existing = hostPresets.find((p) => p.name.toLowerCase() === name.toLowerCase())
    if (existing && !input.overwrite) {
      throw makeCodedError('conflict', s.errPresetExists(existing.name))
    }

    const entries: Record<string, BotConfig> = {}
    for (const [botName, cfg] of Object.entries(input.entries || {})) {
      if (!cfg?.agent) continue
      entries[botName] = cloneBotConfig(cfg)
    }
    if (Object.keys(entries).length === 0) {
      throw makeCodedError('invalid_params', s.errPresetEmptyEntries)
    }

    let saved: Preset
    let nextAllPresets: Preset[]
    if (existing) {
      saved = {
        id: existing.id,
        name,
        builtin: false,
        ...(targetHostId !== LOCAL_HOST_ID ? { hostId: targetHostId } : {}),
        entries
      }
      nextAllPresets = allPresets.map((p) => (p.id === existing.id ? saved : p))
    } else {
      saved = {
        id: `preset-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name,
        builtin: false,
        ...(targetHostId !== LOCAL_HOST_ID ? { hostId: targetHostId } : {}),
        entries
      }
      nextAllPresets = [...allPresets, saved]
    }

    const storedAll = await saveAllPresets(nextAllPresets)
    const storedForHost = filterPresetsForHost(storedAll, targetHostId)
    const state = toStrictJson(
      await buildState({ hostId: targetHostId, refreshCatalog: false, locale: input?.locale })
    )
    orca.panels.post('switcher.stateChanged', state)
    return toStrictJson({ preset: clonePreset(saved), presets: storedForHost })
  })

  orca.panels.handle('switcher.deletePreset', async (input) => {
    const { resolved } = await resolveCurrentLocale(input?.locale)
    const s = getWorkerStrings(resolved.locale)
    const targetHostId =
      typeof input?.hostId === 'string' && input.hostId.trim()
        ? input.hostId.trim()
        : LOCAL_HOST_ID
    const id = typeof input?.id === 'string' ? input.id.trim() : ''
    if (!id) {
      throw makeCodedError('invalid_params', s.errPresetIdMissing)
    }
    const allPresets = await loadAllPresets()
    const target = allPresets.find((p) => p.id === id)
    if (!target) {
      return toStrictJson({ presets: filterPresetsForHost(allPresets, targetHostId) })
    }
    const nextAll = await saveAllPresets(allPresets.filter((p) => p.id !== id))
    const nextForHost = filterPresetsForHost(nextAll, targetHostId)
    const state = toStrictJson(
      await buildState({ hostId: targetHostId, refreshCatalog: false, locale: input?.locale })
    )
    orca.panels.post('switcher.stateChanged', state)
    return toStrictJson({ presets: nextForHost })
  })

  orca.panels.handle('switcher.openBotHome', async (input) => {
    const { resolved } = await resolveCurrentLocale(input?.locale)
    const s = getWorkerStrings(resolved.locale)
    const botName = typeof input?.botName === 'string' ? input.botName.trim() : ''
    if (!botName) {
      throw makeCodedError('invalid_params', s.errBotNameMissing)
    }
    const homeChatId =
      typeof input?.homeChatId === 'string' && input.homeChatId.trim()
        ? input.homeChatId.trim()
        : null
    const res = await backend.openBotHome(botName, homeChatId)
    return toStrictJson({
      opened: Boolean(res.opened),
      mode: res.mode,
      botName
    })
  })

  // Command palette commands
  orca.commands.register('openPanel', async () => {
    const { resolved } = await resolveCurrentLocale()
    const s = getWorkerStrings(resolved.locale)
    try {
      await backend.openPanel(PANEL_ID)
      return s.cmdPanelOpened
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return s.cmdPanelOpenFailed(msg)
    }
  })

  orca.commands.register('refreshStatus', async () => {
    const state = toStrictJson(await buildState({ hostId: LOCAL_HOST_ID, refreshCatalog: true }))
    orca.panels.post('switcher.stateChanged', state)
    const s = getWorkerStrings(state.locale)
    return s.cmdRefreshed(state.bots.length, state.engines.length)
  })

  orca.commands.register('applyPreset', async (args) => {
    const query = extractPresetQuery(args)
    return applyPresetByQuery(query)
  })

  // Keep status bar fresh on worker boot without blocking activation.
  void (async () => {
    try {
      const { resolved } = await resolveCurrentLocale()
      const [{ bots }, allPresets] = await Promise.all([
        backend.listBots(resolved.locale),
        loadAllPresets()
      ])
      await updateStatusBar(bots, filterPresetsForHost(allPresets, LOCAL_HOST_ID), resolved.locale)
    } catch (error) {
      orca.log(
        `Initial status bar sync skipped: ${error instanceof Error ? error.message : String(error)}`
      )
    }
  })()
}

export default function activate(orca: OrcaWorkerApi): void {
  activateWithBackend(orca, createOrcaBackend())
}
