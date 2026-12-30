import type { BotConfig, BotInfo, Preset } from './protocol.ts'

export const PRESETS_STORAGE_KEY = 'bot-model-switcher.presets.v1'

export const KNOWN_BOT_ORDER: readonly string[] = [
  '托尼-麦克',
  'team - leader',
  'team - product',
  'team - ui ux',
  'team - architect',
  'team- data',
  'team - dev',
  'team - qa',
  'team - ops'
]

export const KNOWN_BOT_TAGS: Readonly<Record<string, string>> = {
  '托尼-麦克': '总调度',
  'team - leader': '产研总控',
  'team - product': '产品',
  'team - ui ux': 'UI/UX',
  'team - architect': '架构',
  'team- data': '数据',
  'team - dev': '研发',
  'team - qa': 'QA',
  'team - ops': '运维'
}

export const BUILTIN_PRESET_IDS = {
  GEMINI: 'gemini-std',
  CODEX: 'codex-std'
} as const

export function createBuiltinPresets(): Preset[] {
  return [
    {
      id: BUILTIN_PRESET_IDS.GEMINI,
      name: 'Gemini 标准',
      builtin: true,
      entries: {
        '托尼-麦克': { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' },
        'team - leader': { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' },
        'team - product': { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' },
        'team - ui ux': { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' },
        'team - architect': { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' },
        'team- data': { agent: 'antigravity', model: 'gemini-helium', effort: 'medium' },
        'team - dev': { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' },
        'team - qa': { agent: 'antigravity', model: 'gemini-helium', effort: 'high' },
        'team - ops': { agent: 'antigravity', model: 'gemini-helium', effort: 'high' }
      }
    },
    {
      id: BUILTIN_PRESET_IDS.CODEX,
      name: 'Codex 标准',
      builtin: true,
      entries: {
        '托尼-麦克': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
        'team - leader': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
        'team - product': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
        'team - ui ux': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' },
        'team - architect': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
        'team- data': { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium' },
        'team - dev': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
        'team - qa': { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
        'team - ops': { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }
      }
    }
  ]
}

export function cloneBotConfig(cfg: BotConfig): BotConfig {
  return {
    agent: String(cfg.agent || '').trim(),
    model: String(cfg.model || '').trim(),
    effort: String(cfg.effort || '').trim()
  }
}

export function clonePreset(preset: Preset): Preset {
  const entries: Record<string, BotConfig> = {}
  for (const [botName, cfg] of Object.entries(preset.entries)) {
    entries[botName] = cloneBotConfig(cfg)
  }
  return {
    id: preset.id,
    name: preset.name,
    builtin: preset.builtin,
    entries
  }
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
    entries[botName] = { agent, model, effort }
  }
  return entries
}

export function normalizeStoredPresets(stored: unknown): Preset[] {
  const builtins = createBuiltinPresets()
  const builtinIds = new Set(builtins.map((p) => p.id))
  const custom: Preset[] = []

  if (Array.isArray(stored)) {
    for (const item of stored) {
      if (!isRecord(item)) continue
      const id = typeof item.id === 'string' ? item.id.trim() : ''
      const name = typeof item.name === 'string' ? item.name.trim() : ''
      if (!id || !name || builtinIds.has(id)) continue
      const entries = normalizeEntries(item.entries)
      custom.push({
        id,
        name,
        builtin: false,
        entries
      })
    }
  }

  return [...builtins, ...custom]
}

export function sortBots(bots: BotInfo[]): BotInfo[] {
  const rankMap = new Map<string, number>(KNOWN_BOT_ORDER.map((name, idx) => [name, idx]))
  return [...bots].sort((a, b) => {
    const ra = rankMap.get(a.name)
    const rb = rankMap.get(b.name)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    if (a.sidebarOrder !== b.sidebarOrder) return a.sidebarOrder - b.sidebarOrder
    return a.name.localeCompare(b.name)
  })
}

export function findMatchingPreset(bots: readonly BotInfo[], presets: readonly Preset[]): Preset | null {
  if (bots.length === 0) return null
  for (const preset of presets) {
    const matchedAll = bots.every((bot) => {
      const entry = preset.entries[bot.name]
      return entry !== undefined && sameBotConfig(bot.current, entry)
    })
    if (matchedAll) return preset
  }
  return null
}

export function summarizeStatusBar(bots: readonly BotInfo[], presets: readonly Preset[]): {
  text: string
  tone: 'neutral' | 'accent'
  tooltip: string
} {
  if (bots.length === 0) {
    return {
      text: 'Bots: 0',
      tone: 'neutral',
      tooltip: 'Bot 模型切换器：未检测到本机 Bot，点击打开面板'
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
      tooltip: `Bot 模型切换器 · 当前生效：${matched.name}（${bots.length} 个 Bot）· 点击打开面板`.slice(0, 256)
    }
  }

  const label = counts.size > 1 ? `混搭 ${compactCounts}` : `自定义 ${compactCounts}`
  return {
    text: label.slice(0, 64),
    tone: 'accent',
    tooltip: `Bot 模型切换器 · 当前配置：${label}（${bots.length} 个 Bot）· 点击打开面板`.slice(0, 256)
  }
}
