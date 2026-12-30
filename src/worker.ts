import type { OrcaWorkerApi } from 'orca/worker'
import type { JsonValue } from 'orca/host'
import { createOrcaBackend, type OrcaBackend } from './orca-backend.ts'
import {
  BUILTIN_PRESET_IDS,
  PRESETS_STORAGE_KEY,
  cloneBotConfig,
  clonePreset,
  createBuiltinPresets,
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

const STATUS_BAR_ITEM_ID = 'bot-model-status'
const PANEL_ID = 'switcher'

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

export function activateWithBackend(orca: OrcaWorkerApi, backend: OrcaBackend): void {
  let cachedEngines: EngineCatalogEntry[] | null = null
  let cachedCatalogWarnings: string[] = []
  let cachedUsage: Record<string, EngineUsage> | null = null
  let cachedUsageWarnings: string[] = []

  async function loadPresets(): Promise<Preset[]> {
    const raw = await orca.storage.get(PRESETS_STORAGE_KEY)
    const normalized = normalizeStoredPresets(raw)
    if (raw === null) {
      await orca.storage.set(PRESETS_STORAGE_KEY, normalized as unknown as JsonValue)
    }
    return normalized
  }

  async function savePresets(presets: Preset[]): Promise<Preset[]> {
    const normalized = normalizeStoredPresets(presets)
    await orca.storage.set(PRESETS_STORAGE_KEY, normalized as unknown as JsonValue)
    return normalized
  }

  async function refreshCatalogAndUsage(): Promise<{
    engines: EngineCatalogEntry[]
    usage: Record<string, EngineUsage>
    warnings: string[]
    refreshedAt: number
  }> {
    const [catalogRes, usageRes] = await Promise.all([backend.listCatalog(), backend.listUsage()])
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

  async function updateStatusBar(bots: readonly BotInfo[], presets: readonly Preset[]): Promise<void> {
    if (!orca.host.has('statusBar.update')) return
    const status = summarizeStatusBar(bots, presets)
    try {
      await orca.host.call('statusBar.update', {
        id: STATUS_BAR_ITEM_ID,
        text: status.text,
        icon: 'bot',
        tone: status.tone,
        tooltip: status.tooltip
      })
    } catch (error) {
      orca.log(`statusBar.update failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function buildState(options?: { refreshCatalog?: boolean }): Promise<SwitcherState> {
    const needCatalog = Boolean(options?.refreshCatalog) || cachedEngines === null
    const [botsRes, presets, catalogBundle, usageRes] = await Promise.all([
      backend.listBots(),
      loadPresets(),
      needCatalog ? backend.listCatalog() : Promise.resolve(null),
      backend.listUsage()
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
      refreshedAt: Date.now()
    }

    await updateStatusBar(state.bots, state.presets)
    return state
  }

  async function applyChanges(
    changes: Record<string, BotConfig>,
    presetName?: string
  ): Promise<{ summary: SwitchSummary; state: SwitcherState }> {
    const { bots: currentBots } = await backend.listBots()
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
          error: '未在本机找到该 Bot，已跳过'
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
          error: '目标引擎不能为空'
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

    const state = toStrictJson(await buildState({ refreshCatalog: false }))
    orca.panels.post('switcher.stateChanged', state)
    return toStrictJson({ summary, state })
  }

  async function applyPresetById(presetId: string): Promise<string> {
    const [presets, { bots }] = await Promise.all([loadPresets(), backend.listBots()])
    const preset = presets.find((p) => p.id === presetId)
    if (!preset) {
      throw makeCodedError('invalid_params', `未找到预设：${presetId}`)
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
          ? `全部匹配 Bot 已是「${preset.name}」（跳过未收录 Bot：${skippedNewBots.join('、')}）`
          : `全部 ${bots.length} 个 Bot 已处于「${preset.name}」配置，无需切换`
      const state = toStrictJson(await buildState({ refreshCatalog: false }))
      orca.panels.post('switcher.stateChanged', state)
    } else {
      const { summary } = await applyChanges(changes, preset.name)
      const parts: string[] = []
      parts.push(`「${preset.name}」切换完成：成功 ${summary.succeeded} 项`)
      if (summary.failed > 0) parts.push(`失败 ${summary.failed} 项`)
      if (skippedNewBots.length > 0) parts.push(`跳过未收录 ${skippedNewBots.length} 项（${skippedNewBots.join('、')}）`)
      if (summary.failed > 0) {
        const failedDetails = summary.results
          .filter((r) => !r.ok && !r.skipped)
          .map((r) => `${r.botName}: ${r.error ?? '失败'}`)
          .join('；')
        parts.push(`失败详情：${failedDetails}`)
      }
      message = parts.join('，')
    }

    if (orca.host.has('notifications.show') && orca.grantedCapabilities.includes('notifications:show')) {
      try {
        await orca.host.call('notifications.show', {
          title: 'Bot 模型切换器',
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
    return toStrictJson(await buildState({ refreshCatalog: Boolean(input?.refreshCatalog) }))
  })

  orca.panels.handle('switcher.refreshCatalog', async () => {
    return toStrictJson(await refreshCatalogAndUsage())
  })

  orca.panels.handle('switcher.applyChanges', async (input) => {
    if (!input || typeof input.changes !== 'object' || input.changes === null) {
      throw makeCodedError('invalid_params', '缺少有效的变更配置')
    }
    return toStrictJson(await applyChanges(input.changes, input.presetName))
  })

  orca.panels.handle('switcher.savePreset', async (input) => {
    const name = typeof input?.name === 'string' ? input.name.trim() : ''
    if (!name) {
      throw makeCodedError('invalid_params', '方案名称不能为空')
    }
    if (name.length > 32) {
      throw makeCodedError('invalid_params', '方案名称不能超过 32 个字符')
    }

    const presets = await loadPresets()
    const existing = presets.find((p) => p.name.toLowerCase() === name.toLowerCase())
    if (existing?.builtin) {
      throw makeCodedError('invalid_params', `内置方案「${existing.name}」受保护，不可覆盖`)
    }
    if (existing && !input.overwrite) {
      throw makeCodedError('conflict', `已存在同名方案「${existing.name}」`)
    }

    const entries: Record<string, BotConfig> = {}
    for (const [botName, cfg] of Object.entries(input.entries || {})) {
      if (!cfg?.agent) continue
      entries[botName] = cloneBotConfig(cfg)
    }
    if (Object.keys(entries).length === 0) {
      throw makeCodedError('invalid_params', '方案内容不能为空')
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
        id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name,
        builtin: false,
        entries
      }
      nextPresets = [...presets, saved]
    }

    const stored = await savePresets(nextPresets)
    const state = toStrictJson(await buildState({ refreshCatalog: false }))
    orca.panels.post('switcher.stateChanged', state)
    return toStrictJson({ preset: clonePreset(saved), presets: stored })
  })

  orca.panels.handle('switcher.deletePreset', async (input) => {
    const id = typeof input?.id === 'string' ? input.id.trim() : ''
    if (!id) {
      throw makeCodedError('invalid_params', '缺少方案 ID')
    }
    const presets = await loadPresets()
    const target = presets.find((p) => p.id === id)
    if (!target) {
      return toStrictJson({ presets })
    }
    if (target.builtin) {
      throw makeCodedError('invalid_params', `内置方案「${target.name}」受保护，不可删除`)
    }
    const next = await savePresets(presets.filter((p) => p.id !== id))
    const state = toStrictJson(await buildState({ refreshCatalog: false }))
    orca.panels.post('switcher.stateChanged', state)
    return toStrictJson({ presets: next })
  })

  orca.panels.handle('switcher.restoreBuiltins', async () => {
    const existing = await loadPresets()
    const customOnly = existing.filter((p) => !p.builtin)
    const restored = await savePresets([...createBuiltinPresets(), ...customOnly])
    const state = toStrictJson(await buildState({ refreshCatalog: false }))
    orca.panels.post('switcher.stateChanged', state)
    return toStrictJson({ presets: restored })
  })

  orca.panels.handle('switcher.openBotHome', async (input) => {
    const botName = typeof input?.botName === 'string' ? input.botName.trim() : ''
    if (!botName) {
      throw makeCodedError('invalid_params', '缺少 Bot 名称')
    }
    const homeChatId = typeof input?.homeChatId === 'string' && input.homeChatId.trim()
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
    try {
      await backend.openPanel(PANEL_ID)
      return '已打开 Bot 模型切换器面板'
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return `打开面板失败（请先打开任意工作区窗口）：${msg}`
    }
  })

  orca.commands.register('switchGeminiStandard', async () => {
    return applyPresetById(BUILTIN_PRESET_IDS.GEMINI)
  })

  orca.commands.register('switchCodexStandard', async () => {
    return applyPresetById(BUILTIN_PRESET_IDS.CODEX)
  })

  // Keep status bar fresh on worker boot without blocking activation.
  void (async () => {
    try {
      const [{ bots }, presets] = await Promise.all([backend.listBots(), loadPresets()])
      await updateStatusBar(bots, presets)
    } catch (error) {
      orca.log(`Initial status bar sync skipped: ${error instanceof Error ? error.message : String(error)}`)
    }
  })()
}

export default function activate(orca: OrcaWorkerApi): void {
  activateWithBackend(orca, createOrcaBackend())
}
