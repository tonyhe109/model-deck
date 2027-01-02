// Shared types and panel <-> worker RPC contract for ModelDeck.

import type { LocaleSource, UiLocale } from './i18n.ts'

export type BotConfig = {
  agent: string
  model: string
  effort: string
}

export type HostKind = 'local' | 'remote'

export type HostSource = 'local' | 'environment' | 'paired_server' | 'client'

export type HostSummary = {
  id: string
  label: string
  kind: HostKind
  environmentSelector: string | null
  source: HostSource
  botCount: number
  online: boolean
  writable: boolean
}

export type RemoteAppliedRecord = {
  agent: string
  model: string
  effort: string
  appliedAt: number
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

export type BotAutomationOverrides = {
  count: number
  names: string[]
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
  automationOverrides?: BotAutomationOverrides
  hostId?: string
  hostKind?: HostKind
  configReadable?: boolean
  lastApplied?: RemoteAppliedRecord | null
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
  hostId?: string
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
  hostId?: string
}

export type PluginInstallKind = 'marketplace' | 'git' | 'local' | 'unknown'

export type UpdateInfo = {
  currentVersion: string
  latestVersion: string | null
  updateAvailable: boolean
  releaseNotes: string | null
  releaseUrl: string
  lastCheckedAt: number | null
  installKind: PluginInstallKind
  pluginKey: string | null
}

export type UpdateActionStatus =
  | 'updated'
  | 'up_to_date'
  | 'approval_required'
  | 'local_install'
  | 'error'

export type UpdateActionResult = {
  status: UpdateActionStatus
  pluginKey: string | null
  currentVersion: string
  latestVersion: string | null
  message: string
}

export type SwitcherState = {
  hosts: HostSummary[]
  activeHostId: string
  activeHost: HostSummary
  bots: BotInfo[]
  engines: EngineCatalogEntry[]
  catalogFallback: boolean
  usage: Record<string, EngineUsage>
  presets: Preset[]
  warnings: string[]
  locale: UiLocale
  localeSource: LocaleSource
  orcaUiLanguage: string | null
  updateInfo: UpdateInfo
  refreshedAt: number
}

declare module 'orca' {
  interface PluginRequests {
    'switcher.getState': {
      input: { hostId?: string; refreshCatalog?: boolean; locale?: string } | undefined
      output: SwitcherState
    }
    'switcher.refreshCatalog': {
      input: { hostId?: string; locale?: string } | undefined
      output: {
        engines: EngineCatalogEntry[]
        catalogFallback: boolean
        usage: Record<string, EngineUsage>
        warnings: string[]
        refreshedAt: number
      }
    }
    'switcher.applyChanges': {
      input: {
        hostId?: string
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
        hostId?: string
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
      input: { hostId?: string; id: string; locale?: string }
      output: { presets: Preset[] }
    }
    'switcher.openBotHome': {
      input: { botName: string; homeChatId?: string | null; locale?: string }
      output: { opened: boolean; mode: 'home_chat' | 'new_window'; botName: string }
    }
    'switcher.checkUpdate': {
      input: { force?: boolean; locale?: string } | undefined
      output: UpdateInfo
    }
    'switcher.performUpdate': {
      input: { locale?: string } | undefined
      output: UpdateActionResult
    }
  }

  interface PluginPanelEvents {
    'switcher.stateChanged': SwitcherState
    'switcher.updateInfo': UpdateInfo
  }
}
