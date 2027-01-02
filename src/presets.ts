import { getWorkerStrings, type UiLocale } from './i18n.ts'
import type { BotConfig, BotInfo, Preset } from './protocol.ts'

export const PRESETS_STORAGE_KEY = 'model-deck.presets.v1'
export const REMOTE_APPLIED_STORAGE_KEY = 'model-deck.remote-applied.v1'

export function cloneBotConfig(cfg: BotConfig): BotConfig {
  return {
    agent: String(cfg.agent || '').trim(),
    model: String(cfg.model || '').trim(),
    effort: String(cfg.effort || '').trim()
  }
}

function setOwnProp<T>(obj: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  })
}

function getOwnProp<T>(obj: Record<string, T> | null | undefined, key: string): T | undefined {
  if (!obj || typeof obj !== 'object') return undefined
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined
}

export function clonePreset(preset: Preset): Preset {
  const entries: Record<string, BotConfig> = {}
  for (const [botName, cfg] of Object.entries(preset.entries)) {
    setOwnProp(entries, botName, cloneBotConfig(cfg))
  }
  const cloned: Preset = {
    id: preset.id,
    name: preset.name,
    builtin: false,
    entries
  }
  if (typeof preset.hostId === 'string' && preset.hostId.trim() && preset.hostId.trim() !== 'local') {
    cloned.hostId = preset.hostId.trim()
  }
  return cloned
}

export function sameBotConfig(a: BotConfig | undefined, b: BotConfig | undefined): boolean {
  if (!a || !b) return false
  return a.agent === b.agent && a.model === b.model && (a.effort || '') === (b.effort || '')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeEntries(raw: unknown): Record<string, BotConfig> {
  const entries: Record<string, BotConfig> = {}
  if (!isRecord(raw)) return entries
  for (const [botName, val] of Object.entries(raw)) {
    if (!isRecord(val)) continue
    const agent = typeof val.agent === 'string' ? val.agent.trim() : ''
    const model = typeof val.model === 'string' ? val.model.trim() : ''
    const effort = typeof val.effort === 'string' ? val.effort.trim() : ''
    if (!agent) continue
    setOwnProp(entries, botName, { agent, model, effort })
  }
  return entries
}

export function normalizeStoredPresets(stored: unknown): Preset[] {
  const presets: Preset[] = []
  const seenIds = new Set<string>()

  if (Array.isArray(stored)) {
    for (const item of stored) {
      if (!isRecord(item)) continue
      const id = typeof item.id === 'string' ? item.id.trim() : ''
      const name = typeof item.name === 'string' ? item.name.trim() : ''
      if (!id || !name || seenIds.has(id)) continue
      const entries = normalizeEntries(item.entries)
      if (Object.keys(entries).length === 0) continue
      seenIds.add(id)
      const hostId =
        typeof item.hostId === 'string' && item.hostId.trim() && item.hostId.trim() !== 'local'
          ? item.hostId.trim()
          : undefined
      const preset: Preset = {
        id,
        name,
        builtin: false,
        entries
      }
      if (hostId) preset.hostId = hostId
      presets.push(preset)
    }
  }

  return presets
}

export function filterPresetsForHost(presets: readonly Preset[], hostId: string): Preset[] {
  const normalizedHostId = hostId.trim() || 'local'
  return presets.filter((p) => {
    const presetHost = typeof p.hostId === 'string' && p.hostId.trim() ? p.hostId.trim() : 'local'
    return presetHost === normalizedHostId
  })
}

export function sortBots(bots: BotInfo[]): BotInfo[] {
  return [...bots].sort((a, b) => {
    if (a.sidebarOrder !== b.sidebarOrder) return a.sidebarOrder - b.sidebarOrder
    return a.name.localeCompare(b.name)
  })
}

export function findMatchingPreset(bots: readonly BotInfo[], presets: readonly Preset[]): Preset | null {
  if (bots.length === 0) return null
  for (const preset of presets) {
    const matchedAll = bots.every((bot) => {
      const entry = getOwnProp(preset.entries, bot.name)
      return entry !== undefined && sameBotConfig(bot.current, entry)
    })
    if (matchedAll) return preset
  }
  return null
}

export function summarizeStatusBar(
  bots: readonly BotInfo[],
  presets: readonly Preset[],
  locale: UiLocale = 'en'
): {
  text: string
  tone: 'neutral' | 'accent'
  tooltip: string
} {
  const s = getWorkerStrings(locale)
  if (bots.length === 0) {
    return {
      text: s.brand,
      tone: 'neutral',
      tooltip: s.statusNoBotsTooltip
    }
  }

  const matched = findMatchingPreset(bots, presets)
  const counts = new Map<string, number>()
  for (const bot of bots) {
    const aid = bot.current.agent || 'unknown'
    counts.set(aid, (counts.get(aid) ?? 0) + 1)
  }

  const abbr = (agentId: string): string => {
    if (agentId === 'antigravity') return 'G'
    if (agentId === 'codex') return 'C'
    if (agentId === 'claude') return 'L'
    if (agentId === 'pi') return 'P'
    return (agentId.charAt(0) || 'A').toUpperCase()
  }

  const summaryParts = [...counts.entries()].map(([aid, count]) => `${count}${abbr(aid)}`)
  const compactCounts = summaryParts.join('·')

  if (matched) {
    const text = `${matched.name} (${compactCounts})`.slice(0, 64)
    return {
      text,
      tone: 'neutral',
      tooltip: s.statusActiveTooltip(matched.name, bots.length).slice(0, 256)
    }
  }

  const prefix = counts.size > 1 ? s.statusHybridPrefix : s.statusCustomPrefix
  const label = `${prefix} ${compactCounts}`
  return {
    text: label.slice(0, 64),
    tone: 'accent',
    tooltip: s.statusCustomTooltip(label, bots.length).slice(0, 256)
  }
}
