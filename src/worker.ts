import type { OrcaWorkerApi } from 'orca/worker'
import type { JsonValue } from 'orca/host'
import {
  getWorkerStrings,
  resolveWorkerLocale,
  type ResolvedLocale,
  type UiLocale
} from './i18n.ts'
import { createOrcaBackend, type OrcaBackend } from './orca-backend.ts'
import {
  PRESETS_STORAGE_KEY,
  cloneBotConfig,
  clonePreset,
  normalizeStoredPresets,
  sameBotConfig,
  summarizeStatusBar
} from './presets.ts'
import type {
  BotConfig,
  BotInfo,
  EngineCatalogEntry,
  EngineUsage,
  Preset,
  SwitchItemResult,
  SwitchSummary,
  SwitcherState
} from './protocol.ts'

const STATUS_BAR_ITEM_ID = 'model-deck-status'
const PANEL_ID = 'deck'
const LOCALE_STORAGE_KEY = 'model-deck.locale.v1'

function makeCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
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
  let cachedEngines: EngineCatalogEntry[] | null = null
  let cachedCatalogWarnings: string[] = []
  let cachedUsage: Record<string, EngineUsage> | null = null
  let cachedUsageWarnings: string[] = []
  let cachedFrameLocale: string | null = null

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

  async function loadPresets(): Promise<Preset[]> {
    const raw = await orca.storage.get(PRESETS_STORAGE_KEY)
    return normalizeStoredPresets(raw)
  }

  async function savePresets(presets: Preset[]): Promise<Preset[]> {
    const normalized = normalizeStoredPresets(presets)
    await orca.storage.set(PRESETS_STORAGE_KEY, normalized as unknown as JsonValue)
    return normalized
  }

  async function refreshCatalogAndUsage(locale: UiLocale): Promise<{
    engines: EngineCatalogEntry[]
    usage: Record<string, EngineUsage>
    warnings: string[]
    refreshedAt: number
  }> {
    const [catalogRes, usageRes] = await Promise.all([
      backend.listCatalog(locale),
      backend.listUsage(locale)
    ])
    cachedEngines = catalogRes.engines
    cachedCatalogWarnings = catalogRes.warnings
    cachedUsage = usageRes.usage
    cachedUsageWarnings = usageRes.warnings
    return {
      engines: catalogRes.engines,
      usage: usageRes.usage,
      warnings: [...catalogRes.warnings, ...usageRes.warnings],
      refreshedAt: Date.now()
    }
  }

  async function updateStatusBar(
    bots: readonly BotInfo[],
    presets: readonly Preset[],
    locale: UiLocale
  ): Promise<void> {
    if (!orca.host.has('statusBar.update')) return
    const status = summarizeStatusBar(bots, presets, locale)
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
    refreshCatalog?: boolean
    locale?: string | null
  }): Promise<SwitcherState> {
    const { resolved, orcaUiLanguage } = await resolveCurrentLocale(options?.locale)
    const locale = resolved.locale
    const needCatalog = Boolean(options?.refreshCatalog) || cachedEngines === null
    const [botsRes, presets, catalogBundle, usageRes] = await Promise.all([
      backend.listBots(locale),
      loadPresets(),
      needCatalog ? backend.listCatalog(locale) : Promise.resolve(null),
      backend.listUsage(locale)
    ])

    if (catalogBundle) {
      cachedEngines = catalogBundle.engines
      cachedCatalogWarnings = catalogBundle.warnings
    }
    cachedUsage = usageRes.usage
    cachedUsageWarnings = usageRes.warnings

    const state: SwitcherState = {
      bots: botsRes.bots,
      engines: cachedEngines ?? [],
      usage: cachedUsage ?? {},
      presets,
      warnings: [...botsRes.warnings, ...cachedCatalogWarnings, ...cachedUsageWarnings],
      locale,
      localeSource: resolved.source,
      orcaUiLanguage,
      refreshedAt: Date.now()
    }

    await updateStatusBar(state.bots, state.presets, locale)
    return state
  }

  async function applyChanges(
    changes: Record<string, BotConfig>,
    presetName?: string,
    frameLocale?: string | null
  ): Promise<{ summary: SwitchSummary; state: SwitcherState }> {
    const { resolved } = await resolveCurrentLocale(frameLocale)
    const locale = resolved.locale
    const s = getWorkerStrings(locale)
    const { bots: currentBots } = await backend.listBots(locale)
    const currentByName = new Map(currentBots.map((bot) => [bot.name, bot]))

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

      if (sameBotConfig(existing.current, target)) {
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
        await backend.setBotConfig(botName, target, existing.current)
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
        orca.log(`orca bot set failed for ${botName}: ${msg}`)
        results.push({
          botName,
          ok: false,
          previous: cloneBotConfig(existing.current),
          target,
          error: msg
        })
      }
    }

    const summary: SwitchSummary = {
      total: Object.keys(changes).length,
      succeeded,
      failed,
      skipped,
      results,
      ...(typeof presetName === 'string' && presetName.trim() ? { presetName: presetName.trim() } : {})
    }

    const state = toStrictJson(await buildState({ refreshCatalog: false, locale: frameLocale }))
    orca.panels.post('switcher.stateChanged', state)
    return toStrictJson({ summary, state })
  }

  async function applyPresetByQuery(query: string): Promise<string> {
    const { resolved } = await resolveCurrentLocale()
    const locale = resolved.locale
    const s = getWorkerStrings(locale)
    const [presets, { bots }] = await Promise.all([loadPresets(), backend.listBots(locale)])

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
      const state = toStrictJson(await buildState({ refreshCatalog: false }))
      orca.panels.post('switcher.stateChanged', state)
    } else {
      const { summary } = await applyChanges(changes, preset.name)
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
        refreshCatalog: Boolean(input?.refreshCatalog),
        locale: input?.locale
      })
    )
  })

  orca.panels.handle('switcher.refreshCatalog', async (input) => {
    const { resolved } = await resolveCurrentLocale(input?.locale)
    return toStrictJson(await refreshCatalogAndUsage(resolved.locale))
  })

  orca.panels.handle('switcher.applyChanges', async (input) => {
    const { resolved } = await resolveCurrentLocale(input?.locale)
    const s = getWorkerStrings(resolved.locale)
    if (!input || typeof input.changes !== 'object' || input.changes === null) {
      throw makeCodedError('invalid_params', s.errInvalidChanges)
    }
    return toStrictJson(await applyChanges(input.changes, input.presetName, input.locale))
  })

  orca.panels.handle('switcher.savePreset', async (input) => {
    const { resolved } = await resolveCurrentLocale(input?.locale)
    const s = getWorkerStrings(resolved.locale)
    const name = typeof input?.name === 'string' ? input.name.trim() : ''
    if (!name) {
      throw makeCodedError('invalid_params', s.errPresetNameEmpty)
    }
    if (name.length > 32) {
      throw makeCodedError('invalid_params', s.errPresetNameTooLong)
    }

    const presets = await loadPresets()
    const existing = presets.find((p) => p.name.toLowerCase() === name.toLowerCase())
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
    let nextPresets: Preset[]
    if (existing) {
      saved = {
        id: existing.id,
        name,
        builtin: false,
        entries
      }
      nextPresets = presets.map((p) => (p.id === existing.id ? saved : p))
    } else {
      saved = {
        id: `preset-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name,
        builtin: false,
        entries
      }
      nextPresets = [...presets, saved]
    }

    const stored = await savePresets(nextPresets)
    const state = toStrictJson(await buildState({ refreshCatalog: false, locale: input?.locale }))
    orca.panels.post('switcher.stateChanged', state)
    return toStrictJson({ preset: clonePreset(saved), presets: stored })
  })

  orca.panels.handle('switcher.deletePreset', async (input) => {
    const { resolved } = await resolveCurrentLocale(input?.locale)
    const s = getWorkerStrings(resolved.locale)
    const id = typeof input?.id === 'string' ? input.id.trim() : ''
    if (!id) {
      throw makeCodedError('invalid_params', s.errPresetIdMissing)
    }
    const presets = await loadPresets()
    const target = presets.find((p) => p.id === id)
    if (!target) {
      return toStrictJson({ presets })
    }
    const next = await savePresets(presets.filter((p) => p.id !== id))
    const state = toStrictJson(await buildState({ refreshCatalog: false, locale: input?.locale }))
    orca.panels.post('switcher.stateChanged', state)
    return toStrictJson({ presets: next })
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
    const state = toStrictJson(await buildState({ refreshCatalog: true }))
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
      const [{ bots }, presets] = await Promise.all([
        backend.listBots(resolved.locale),
        loadPresets()
      ])
      await updateStatusBar(bots, presets, resolved.locale)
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
