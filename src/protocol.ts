// Shared types and panel <-> worker RPC contract for ModelDeck.

import type { LocaleSource, UiLocale } from './i18n.ts'

export type BotConfig = {
  agent: string
  model: string
  effort: string
}

export type BotSoulSource = 'soul_md' | 'specialty' | 'none'

export type BotTodayTokensStatus = 'ok' | 'unavailable'

export type BotTodayTokens = {
  total: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  calls: number
  sources: string[]
  status: BotTodayTokensStatus
}

export type BotInfo = {
  id: string
  name: string
  tag: string
  paused: boolean
  specialty: string
  folder: string | null
  avatarDataUrl: string | null
  avatarEmoji: string | null
  soulTitle: string | null
  soulSummary: string
  soulSource: BotSoulSource
  homeChatId: string | null
  chatsCount: number
  sidebarOrder: number
  todayTokens: BotTodayTokens
  current: BotConfig
}

export type EffortOption = {
  value: string
  label: string
  description?: string
}

export type ModelCatalogEntry = {
  id: string
  label: string
  description?: string
  isDefault: boolean
  efforts: EffortOption[]
  defaultEffort?: string
}

export type EngineCatalogEntry = {
  id: string
  name: string
  isDefault: boolean
  models: ModelCatalogEntry[]
  unavailable?: boolean
  error?: string
}

export type UsageWindow = {
  id: string
  label: string
  shortLabel: string
  usedPercent: number
  remainingPercent: number
  windowMinutes: number | null
  resetsAt: number | null
  resetDescription: string | null
}

export type EngineUsage = {
  agentId: string
  provider: string
  status: 'ok' | 'unavailable'
  planType: string | null
  accountLabel: string | null
  primary: UsageWindow | null
  windows: UsageWindow[]
  updatedAt: number
  error: string | null
}

export type Preset = {
  id: string
  name: string
  builtin: boolean
  entries: Record<string, BotConfig>
}

export type SwitchItemResult = {
  botName: string
  ok: boolean
  previous: BotConfig
  target: BotConfig
  skipped?: boolean
  error?: string
}

export type SwitchSummary = {
  total: number
  succeeded: number
  failed: number
  skipped: number
  results: SwitchItemResult[]
  presetName?: string
}

export type SwitcherState = {
  bots: BotInfo[]
  engines: EngineCatalogEntry[]
  usage: Record<string, EngineUsage>
  presets: Preset[]
  warnings: string[]
  locale: UiLocale
  localeSource: LocaleSource
  orcaUiLanguage: string | null
  refreshedAt: number
}

declare module 'orca' {
  interface PluginRequests {
    'switcher.getState': {
      input: { refreshCatalog?: boolean; locale?: string } | undefined
      output: SwitcherState
    }
    'switcher.refreshCatalog': {
      input: { locale?: string } | undefined
      output: {
        engines: EngineCatalogEntry[]
        usage: Record<string, EngineUsage>
        warnings: string[]
        refreshedAt: number
      }
    }
    'switcher.applyChanges': {
      input: {
        changes: Record<string, BotConfig>
        presetName?: string
        locale?: string
      }
      output: {
        summary: SwitchSummary
        state: SwitcherState
      }
    }
    'switcher.savePreset': {
      input: {
        name: string
        entries: Record<string, BotConfig>
        overwrite?: boolean
        locale?: string
      }
      output: {
        preset: Preset
        presets: Preset[]
      }
    }
    'switcher.deletePreset': {
      input: { id: string; locale?: string }
      output: { presets: Preset[] }
    }
    'switcher.openBotHome': {
      input: { botName: string; homeChatId?: string | null; locale?: string }
      output: { opened: boolean; mode: 'home_chat' | 'new_window'; botName: string }
    }
  }

  interface PluginPanelEvents {
    'switcher.stateChanged': SwitcherState
  }
}
