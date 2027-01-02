import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  buildSessionToBotMap,
  clearBotTokenFileCache,
  collectBotTodayTokens,
  createEmptyBotTodayTokens,
  makeNativeSessionKey,
  parseAgyTranscriptContent,
  parseClaudeJsonlContent,
  parseCodexRolloutContent,
  parsePiJsonlContent
} from './bot-tokens.ts'
import { normalizeLocaleTag, resolveWorkerLocale } from './i18n.ts'
import {
  extractOneLineSoulSummary,
  formatCompactTokens,
  getEffortMeta,
  HOVER_CARD_CLOSE_DELAY_MS,
  HOVER_CARD_OPEN_DELAY_MS,
  stripModelBrandPrefix
} from './model-display.ts'
import {
  buildAgentModelsArgs,
  buildBotSetArgs,
  buildRemoteBotInfo,
  computeBotAutomationOverrides,
  createOrcaBackend,
  extractBotListLaunch,
  loadBotAvatar,
  LOCAL_HOST_ID,
  normalizeModelCatalog,
  parseAccountListUsage,
  parseMultiHostDiscovery,
  parseSoulMarkdown,
  readBotSoul,
  readOrcaUiLanguageFromDb,
  readProfileBotLaunchesFromDb,
  resolveOrcaAppDataDir,
  resolveOrcaBin,
  resolveSqliteBin,
  type OrcaBackend
} from './orca-backend.ts'
import {
  PRESETS_STORAGE_KEY,
  REMOTE_APPLIED_STORAGE_KEY,
  filterPresetsForHost,
  normalizeStoredPresets,
  sortBots,
  summarizeStatusBar
} from './presets.ts'
import type { BotConfig, BotInfo, EngineCatalogEntry, EngineUsage, HostSummary } from './protocol.ts'
import {
  compareSemver,
  fetchLatestReleaseFromGitHub,
  isNewerVersion,
  isUpdateCacheFresh,
  parseInstalledModelDeckPlugin,
  parseSemver,
  PLUGIN_VERSION,
  UPDATE_CACHE_STORAGE_KEY,
  UPDATE_CHECK_TTL_MS,
  type RemoteReleaseInfo,
  type UpdateFetchLike
} from './update-checker.ts'
import { activateWithBackend, toStrictJson } from './worker.ts'

function assertStrictJsonValue(value: unknown, path = 'root'): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return
  }
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${path} must be a finite number, got ${String(value)}`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertStrictJsonValue(item, `${path}[${idx}]`))
    return
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      assert.notEqual(
        entry,
        undefined,
        `${path}.${key} must not be undefined (Orca rejects non-JSON RPC answers)`
      )
      assertStrictJsonValue(entry, `${path}.${key}`)
    }
    return
  }
  assert.fail(`${path} is not a valid JSON value (type: ${typeof value})`)
}

const SAMPLE_BOT_SPECS: ReadonlyArray<{ name: string; cfg: BotConfig }> = [
  { name: 'lead-bot', cfg: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' } },
  { name: 'dev-bot', cfg: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' } },
  { name: 'qa-bot', cfg: { agent: 'codex', model: 'gpt-6.3-astra', effort: 'medium' } },
  { name: 'ops-bot', cfg: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' } }
]

function createSampleBots(overrides?: Partial<Record<string, BotConfig>>): BotInfo[] {
  return SAMPLE_BOT_SPECS.map(({ name, cfg }, idx) => ({
    id: `bot-${idx + 1}`,
    name,
    tag: '',
    paused: false,
    specialty: `${name} specialty`,
    folder: `folder-${idx + 1}`,
    avatarDataUrl: null,
    avatarEmoji: null,
    soulTitle: `${name} SOUL`,
    soulSummary: `${name} handles automated workflows.`,
    soulSource: 'soul_md',
    homeChatId: `home-chat-${idx + 1}`,
    chatsCount: 3,
    sidebarOrder: idx,
    todayTokens: {
      total: (idx + 1) * 150_000,
      input: (idx + 1) * 140_000,
      output: (idx + 1) * 10_000,
      cacheRead: (idx + 1) * 100_000,
      cacheWrite: 0,
      calls: idx + 1,
      sources: [cfg.agent],
      status: 'ok'
    },
    current: overrides?.[name] ? { ...overrides[name]! } : { ...cfg }
  }))
}

function createSampleCatalog(): EngineCatalogEntry[] {
  return [
    {
      id: 'antigravity',
      name: 'Antigravity',
      isDefault: true,
      models: [
        {
          id: 'gemini-4-neon',
          label: 'Gemini Neon',
          isDefault: true,
          efforts: [
            { value: 'low', label: 'Low' },
            { value: 'medium', label: 'Medium' },
            { value: 'high', label: 'High' },
            { value: 'xhigh', label: 'Extra' }
          ]
        },
        {
          id: 'gemini-helium',
          label: 'Gemini Helium',
          isDefault: false,
          efforts: [
            { value: 'low', label: 'Low' },
            { value: 'medium', label: 'Medium' },
            { value: 'high', label: 'High' },
            { value: 'xhigh', label: 'XHigh' }
          ]
        }
      ]
    },
    {
      id: 'codex',
      name: 'Codex',
      isDefault: false,
      models: [
        {
          id: 'gpt-6.3-astra',
          label: 'GPT-6.3-Astra',
          isDefault: true,
          efforts: [
            { value: 'low', label: 'Low' },
            { value: 'medium', label: 'Medium' },
            { value: 'high', label: 'High' },
            { value: 'xhigh', label: 'Extra high' },
            { value: 'max', label: 'Max' }
          ]
        },
        {
          id: 'gpt-6.2-sol',
          label: 'GPT-6.2-Sol',
          isDefault: false,
          efforts: [
            { value: 'low', label: 'Low' },
            { value: 'medium', label: 'Medium' },
            { value: 'high', label: 'High' }
          ]
        }
      ]
    },
    {
      id: 'pi',
      name: 'Pi',
      isDefault: false,
      models: [
        {
          id: 'google/gemini-2.5-flash',
          label: 'Gemini 2.5 Flash',
          isDefault: false,
          efforts: [
            { value: 'off', label: 'off' },
            { value: 'low', label: 'low' },
            { value: 'medium', label: 'medium' },
            { value: 'high', label: 'high' }
          ]
        }
      ]
    }
  ]
}

function createSampleUsage(): Record<string, EngineUsage> {
  return {
    antigravity: {
      agentId: 'antigravity',
      provider: 'antigravity',
      status: 'ok',
      planType: null,
      accountLabel: 'user@example.com',
      primary: {
        id: 'gemini-weekly',
        label: 'Gemini Weekly',
        shortLabel: 'Gemini 7d',
        usedPercent: 15,
        remainingPercent: 85,
        windowMinutes: 10080,
        resetsAt: Date.now() + 2 * 86400_000 + 6 * 3600_000,
        resetDescription: null
      },
      windows: [
        {
          id: 'gemini-weekly',
          label: 'Gemini Weekly',
          shortLabel: 'Gemini 7d',
          usedPercent: 15,
          remainingPercent: 85,
          windowMinutes: 10080,
          resetsAt: Date.now() + 2 * 86400_000 + 6 * 3600_000,
          resetDescription: null
        }
      ],
      updatedAt: Date.now(),
      error: null
    },
    codex: {
      agentId: 'codex',
      provider: 'codex',
      status: 'ok',
      planType: 'Prolite',
      accountLabel: 'codex@example.com',
      primary: {
        id: 'weekly',
        label: 'Weekly Quota',
        shortLabel: '7d',
        usedPercent: 9,
        remainingPercent: 91,
        windowMinutes: 10080,
        resetsAt: Date.now() + 6 * 86400_000 + 21 * 3600_000,
        resetDescription: 'Wed 10:04 AM'
      },
      windows: [
        {
          id: 'weekly',
          label: 'Weekly Quota',
          shortLabel: '7d',
          usedPercent: 9,
          remainingPercent: 91,
          windowMinutes: 10080,
          resetsAt: Date.now() + 6 * 86400_000 + 21 * 3600_000,
          resetDescription: 'Wed 10:04 AM'
        }
      ],
      updatedAt: Date.now(),
      error: null
    }
  }
}

function createFakeBackend(options?: {
  bots?: BotInfo[]
  failOnBot?: string
  catalog?: EngineCatalogEntry[]
  usage?: Record<string, EngineUsage>
  orcaUiLanguage?: string | null
}) {
  const bots = options?.bots ?? createSampleBots()
  const setCalls: Array<{ botName: string; target: BotConfig; previous?: BotConfig }> = []
  const openedPanels: string[] = []
  const openedBotHomes: Array<{ botName: string; homeChatId?: string | null }> = []
  let catalogCalls = 0

  const backend: OrcaBackend = {
    async readOrcaUiLanguage() {
      return options?.orcaUiLanguage ?? 'en-US'
    },
    async listBots() {
      return {
        bots: sortBots(bots.map((b) => ({ ...b, current: { ...b.current } }))),
        warnings: []
      }
    },
    async listCatalog() {
      catalogCalls += 1
      return {
        engines: options?.catalog ?? createSampleCatalog(),
        warnings: []
      }
    },
    async listUsage() {
      return {
        usage: options?.usage ?? createSampleUsage(),
        warnings: []
      }
    },
    async setBotConfig(botName, target, previous) {
      setCalls.push({ botName, target: { ...target }, previous: previous ? { ...previous } : undefined })
      if (options?.failOnBot === botName) {
        throw new Error(`simulated CLI failure for ${botName}`)
      }
      const found = bots.find((b) => b.name === botName)
      if (!found) throw new Error(`Bot not found: ${botName}`)
      found.current = { ...target }
    },
    async openBotHome(botName, homeChatId) {
      openedBotHomes.push({ botName, homeChatId })
      return { opened: true, mode: homeChatId ? 'home_chat' : 'new_window' }
    },
    async openPanel(panelId) {
      openedPanels.push(panelId)
    }
  }

  return { backend, bots, setCalls, openedPanels, openedBotHomes, getCatalogCalls: () => catalogCalls }
}

test('fresh install starts with zero hardcoded presets and normalizes saved presets cleanly', () => {
  assert.deepEqual(normalizeStoredPresets(null), [])
  assert.deepEqual(normalizeStoredPresets([]), [])

  const normalized = normalizeStoredPresets([
    {
      id: 'preset-1',
      name: 'Hybrid Sprint',
      entries: {
        'lead-bot': { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' },
        'dev-bot': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' }
      }
    },
    { id: 'empty-preset', name: 'Invalid Empty', entries: {} }
  ])
  assert.equal(normalized.length, 1)
  assert.equal(normalized[0]!.builtin, false)
  assert.equal(normalized[0]!.name, 'Hybrid Sprint')
})

test('locale resolution prioritizes Orca frame locale, Orca explicit UI language, cached frame, then system fallback', () => {
  assert.equal(normalizeLocaleTag('zh-CN'), 'zh')
  assert.equal(normalizeLocaleTag('zh-Hans'), 'zh')
  assert.equal(normalizeLocaleTag('en-US'), 'en')
  assert.equal(normalizeLocaleTag('ja-JP'), 'en')

  const fromFrame = resolveWorkerLocale({
    frameLocale: 'zh-CN',
    orcaSettingLocale: 'en-US',
    systemLocale: 'en-US'
  })
  assert.deepEqual(fromFrame, { locale: 'zh', source: 'orca_frame', rawTag: 'zh-CN' })

  const fromSetting = resolveWorkerLocale({
    frameLocale: null,
    orcaSettingLocale: 'zh-CN',
    cachedFrameLocale: 'en-US',
    systemLocale: 'en-US'
  })
  assert.deepEqual(fromSetting, { locale: 'zh', source: 'orca_settings', rawTag: 'zh-CN' })

  // When Orca setting is "system", cached frame locale takes precedence over process env
  const fromCached = resolveWorkerLocale({
    frameLocale: null,
    orcaSettingLocale: 'system',
    cachedFrameLocale: 'en-GB',
    systemLocale: 'zh-CN'
  })
  assert.deepEqual(fromCached, { locale: 'en', source: 'cached_frame', rawTag: 'en-GB' })

  const fromSystem = resolveWorkerLocale({
    frameLocale: null,
    orcaSettingLocale: 'system',
    cachedFrameLocale: null,
    systemLocale: 'zh-CN'
  })
  assert.deepEqual(fromSystem, { locale: 'zh', source: 'system', rawTag: 'zh-CN' })
})

test('summarizeStatusBar supports both English and Chinese cleanly', () => {
  const bots = createSampleBots()
  const en = summarizeStatusBar(bots, [], 'en')
  assert.match(en.text, /^Hybrid 2G·2C$/)
  assert.match(en.tooltip, /^ModelDeck · Active: Hybrid 2G·2C \(4 bots\)/)

  const zh = summarizeStatusBar(bots, [], 'zh')
  assert.match(zh.text, /^混搭 2G·2C$/)
  assert.match(zh.tooltip, /^ModelDeck · 当前配置：混搭 2G·2C（4 个 Bot）/)

  const emptyEn = summarizeStatusBar([], [], 'en')
  assert.equal(emptyEn.text, 'ModelDeck')
  assert.match(emptyEn.tooltip, /No local bots detected/)
})

test('parseAccountListUsage extracts real antigravity & codex usage with bilingual labels and ignores unavailable providers', () => {
  const payload = {
    rateLimits: {
      antigravity: {
        provider: 'antigravity',
        status: 'ok',
        updatedAt: 1798605013405,
        buckets: [
          {
            id: 'gemini-weekly',
            name: 'Gemini Models · Weekly',
            usedPercent: 15,
            windowMinutes: 10080,
            resetsAt: 1798802827000,
            resetDescription: null
          },
          {
            id: 'gemini-5h',
            name: 'Gemini Models · Five Hour',
            usedPercent: 2,
            windowMinutes: 300,
            resetsAt: 1798619198000,
            resetDescription: null
          }
        ],
        usageMetadata: { account: { email: 'user@example.com' } }
      },
      codex: {
        provider: 'codex',
        status: 'ok',
        planType: 'prolite',
        updatedAt: 1798605007156,
        weekly: {
          usedPercent: 9,
          windowMinutes: 10080,
          resetsAt: 1799201077000,
          resetDescription: 'Wed 10:04 AM'
        }
      },
      claude: {
        provider: 'claude',
        status: 'unavailable',
        weekly: null,
        session: null
      }
    }
  }

  const parsedEn = parseAccountListUsage(payload, 'en')
  assert.equal(Object.keys(parsedEn).length, 2)
  assert.equal(parsedEn.antigravity?.primary?.usedPercent, 15)
  assert.equal(parsedEn.antigravity?.primary?.remainingPercent, 85)
  assert.equal(parsedEn.antigravity?.primary?.shortLabel, 'Gemini 7d')
  assert.equal(parsedEn.antigravity?.windows.length, 2)
  assert.equal(parsedEn.codex?.planType, 'Prolite')
  assert.equal(parsedEn.codex?.primary?.label, 'Weekly Quota')
  assert.equal(parsedEn.claude, undefined)

  const parsedZh = parseAccountListUsage(payload, 'zh')
  assert.equal(parsedZh.antigravity?.primary?.shortLabel, 'Gemini 周')
  assert.equal(parsedZh.codex?.primary?.label, '周额度')
})

test('buildBotSetArgs builds safe CLI arguments without shell interpolation', () => {
  assert.deepEqual(
    buildBotSetArgs('design-bot', { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' }),
    ['bot', 'set', '--bot', 'design-bot', '--agent', 'codex', '--model', 'gpt-6.3-astra', '--effort', 'high', '--json']
  )

  assert.deepEqual(
    buildBotSetArgs(
      'dev-bot',
      { agent: 'antigravity', model: 'gemini-pro-orchestrator-neon', effort: '' },
      { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }
    ),
    ['bot', 'set', '--bot', 'dev-bot', '--agent', 'antigravity', '--model', 'gemini-pro-orchestrator-neon', '--json']
  )

  assert.deepEqual(
    buildBotSetArgs(
      'dev-bot',
      { agent: 'antigravity', model: 'gemini-4-neon', effort: '' },
      { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }
    ),
    ['bot', 'set', '--bot', 'dev-bot', '--agent', 'antigravity', '--model', 'gemini-4-neon', '--effort', 'default', '--json']
  )
})

test('worker loads initial state with empty presets, caches catalog, and syncs frame locale', async () => {
  const fake = createFakeBackend()
  const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
  const worker = await mountWorker(
    { default: (orca) => activateWithBackend(orca, fake.backend) },
    { host }
  )

  const state = await worker.request('switcher.getState', { locale: 'en-US' })
  assert.equal(state.bots.length, 4)
  assert.equal(state.engines.length, 3)
  assert.equal(state.presets.length, 0)
  assert.equal(state.locale, 'en')
  assert.equal(state.localeSource, 'orca_frame')
  assert.equal(state.usage.antigravity?.primary?.usedPercent, 15)
  assert.equal(state.usage.codex?.primary?.usedPercent, 9)
  assert.equal(fake.getCatalogCalls(), 1)

  // Second getState reuses cached catalog and adapts to zh-CN frame locale
  const zhState = await worker.request('switcher.getState', { locale: 'zh-CN' })
  assert.equal(zhState.locale, 'zh')
  assert.equal(fake.getCatalogCalls(), 1)

  // Explicit refreshCatalog queries backend again
  const refreshed = await worker.request('switcher.refreshCatalog', { locale: 'en-US' })
  assert.equal(refreshed.engines.length, 3)
  assert.equal(fake.getCatalogCalls(), 2)
  assert.equal(worker.refusals.length, 0)
  await worker.deactivate()
})

test('applyChanges only writes modified bots and continues when a single bot fails', async () => {
  const fake = createFakeBackend({ failOnBot: 'qa-bot' })
  const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
  const worker = await mountWorker(
    { default: (orca) => activateWithBackend(orca, fake.backend) },
    { host }
  )

  const { summary, state } = await worker.request('switcher.applyChanges', {
    locale: 'en-US',
    changes: {
      // Unchanged -> skipped without calling setBotConfig
      'lead-bot': { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' },
      // Changed -> succeeds
      'dev-bot': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' },
      // Changed -> fails simulated error, must not abort remaining bots
      'qa-bot': { agent: 'antigravity', model: 'gemini-helium', effort: 'high' },
      // Changed -> still executes and succeeds after qa-bot fails
      'ops-bot': { agent: 'antigravity', model: 'gemini-helium', effort: 'medium' }
    }
  })

  assert.equal(summary.succeeded, 2)
  assert.equal(summary.failed, 1)
  assert.equal(summary.skipped, 1)
  assert.equal(fake.setCalls.length, 3)

  const devBot = state.bots.find((b) => b.name === 'dev-bot')!
  const qaBot = state.bots.find((b) => b.name === 'qa-bot')!
  const opsBot = state.bots.find((b) => b.name === 'ops-bot')!
  assert.deepEqual(devBot.current, { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' })
  assert.deepEqual(qaBot.current, { agent: 'codex', model: 'gpt-6.3-astra', effort: 'medium' })
  assert.deepEqual(opsBot.current, { agent: 'antigravity', model: 'gemini-helium', effort: 'medium' })
  assert.equal(worker.posts.some((p) => p.event === 'switcher.stateChanged'), true)
  await worker.deactivate()
})

test('user presets support save, duplicate conflict, overwrite, and delete', async () => {
  const fake = createFakeBackend()
  const host = mockHost({ capabilities: ['storage:own'] })
  const worker = await mountWorker(
    { default: (orca) => activateWithBackend(orca, fake.backend) },
    { host }
  )

  const hybridEntries = {
    'lead-bot': { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' },
    'dev-bot': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' }
  }

  const saved = await worker.request('switcher.savePreset', {
    name: 'Hybrid Sprint',
    entries: hybridEntries,
    locale: 'en-US'
  })
  assert.equal(saved.presets.length, 1)
  assert.equal(saved.preset.builtin, false)

  // Duplicate without overwrite rejects with conflict
  await assert.rejects(
    () => worker.request('switcher.savePreset', { name: 'Hybrid Sprint', entries: hybridEntries, locale: 'en-US' }),
    (err: unknown) => (err as { code?: string })?.code === 'conflict'
  )

  // Overwrite updates in place
  const updated = await worker.request('switcher.savePreset', {
    name: 'Hybrid Sprint',
    entries: { ...hybridEntries, 'qa-bot': { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' } },
    overwrite: true,
    locale: 'en-US'
  })
  assert.equal(updated.presets.length, 1)
  assert.equal(updated.preset.id, saved.preset.id)
  assert.equal(Array.isArray(host.data().storage[PRESETS_STORAGE_KEY]), true)

  // Delete cleanly returns to empty list
  const afterDel = await worker.request('switcher.deletePreset', { id: saved.preset.id, locale: 'en-US' })
  assert.equal(afterDel.presets.length, 0)
  await worker.deactivate()
})

test('generic commands open panel, refresh status, and apply saved presets dynamically', async () => {
  const bots = [
    ...createSampleBots(),
    {
      id: 'bot-extra',
      name: 'docs-bot',
      tag: '',
      paused: false,
      specialty: 'documentation',
      folder: null,
      avatarDataUrl: null,
      avatarEmoji: null,
      soulTitle: null,
      soulSummary: 'Writes user documentation.',
      soulSource: 'specialty' as const,
      homeChatId: null,
      chatsCount: 0,
      sidebarOrder: 99,
      todayTokens: createEmptyBotTodayTokens('ok'),
      current: { agent: 'pi', model: 'google/gemini-2.5-flash', effort: 'medium' }
    }
  ]
  const fake = createFakeBackend({ bots, orcaUiLanguage: 'en-US' })
  const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
  const worker = await mountWorker(
    { default: (orca) => activateWithBackend(orca, fake.backend) },
    {
      host,
      commands: ['openPanel', 'refreshStatus', 'applyPreset']
    }
  )

  // Open panel command calls backend.openPanel('deck')
  const openMsg = await worker.command('openPanel')
  assert.match(String(openMsg), /Opened ModelDeck panel/)
  assert.deepEqual(fake.openedPanels, ['deck'])

  // Refresh status command syncs bots + catalog
  const refreshMsg = await worker.command('refreshStatus')
  assert.match(String(refreshMsg), /5 bots/)
  assert.match(String(refreshMsg), /3 engines/)

  // Calling applyPreset with no saved presets opens panel and guides user
  const emptyApplyMsg = await worker.command('applyPreset')
  assert.match(String(emptyApplyMsg), /No saved presets yet/)

  // Save a custom preset covering 4 bots (leaving docs-bot unlisted)
  await worker.request('switcher.savePreset', {
    name: 'All Codex',
    locale: 'en-US',
    entries: {
      'lead-bot': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
      'dev-bot': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' },
      'qa-bot': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
      'ops-bot': { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }
    }
  })

  // Calling applyPreset with preset name applies only changed bots and skips unlisted docs-bot
  const appliedMsg = await worker.command('applyPreset', { name: 'All Codex' })
  assert.match(String(appliedMsg), /Switched to "All Codex": 2 succeeded/)
  assert.match(String(appliedMsg), /docs-bot/)
  assert.equal(fake.setCalls.length, 2)
  assert.equal(host.callsOf('notifications.show').length, 1)

  // Unlisted docs-bot stays untouched
  const extraBot = fake.bots.find((b) => b.name === 'docs-bot')!
  assert.deepEqual(extraBot.current, { agent: 'pi', model: 'google/gemini-2.5-flash', effort: 'medium' })
  assert.equal(worker.refusals.length, 0)
  await worker.deactivate()
})

test('normalizeModelCatalog omits absent optional fields so RPC answers stay strict JSON', () => {
  const normalized = normalizeModelCatalog([
    {
      id: 'gemini-4-neon',
      label: 'Gemini Neon',
      isDefault: true,
      efforts: [
        { value: 'low', label: 'Low' },
        { value: 'high', label: 'High', description: 'Deeper reasoning' },
        'medium'
      ]
    },
    {
      id: 'gpt-6.3-astra',
      label: 'GPT-6.3 Astra',
      description: 'Default Codex model',
      defaultEffort: 'medium',
      isDefault: false,
      efforts: [{ value: 'medium', label: 'Medium', description: null }]
    }
  ])

  assert.equal(normalized.length, 2)
  assertStrictJsonValue(normalized, 'catalog')
  assert.equal('description' in normalized[0]!, false)
  assert.equal('defaultEffort' in normalized[0]!, false)
  assert.equal('description' in normalized[0]!.efforts[0]!, false)
  assert.equal(normalized[0]!.efforts[1]!.description, 'Deeper reasoning')
  assert.equal(normalized[1]!.description, 'Default Codex model')
  assert.equal(normalized[1]!.defaultEffort, 'medium')
  assert.equal('description' in normalized[1]!.efforts[0]!, false)
})

test('worker RPC responses and panel posts never contain undefined own properties', async () => {
  const catalogWithUndefined: EngineCatalogEntry[] = [
    {
      id: 'antigravity',
      name: 'Antigravity',
      isDefault: true,
      models: [
        {
          id: 'gemini-4-neon',
          label: 'Gemini Neon',
          description: undefined,
          defaultEffort: undefined,
          isDefault: true,
          efforts: [{ value: 'medium', label: 'Medium', description: undefined }]
        }
      ]
    }
  ]

  const fake = createFakeBackend({ catalog: catalogWithUndefined })
  const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
  const worker = await mountWorker(
    { default: (orca) => activateWithBackend(orca, fake.backend) },
    { host }
  )

  const state = await worker.request('switcher.getState', { refreshCatalog: true, locale: 'en-US' })
  assertStrictJsonValue(state, 'getState')

  const refreshed = await worker.request('switcher.refreshCatalog', { locale: 'en-US' })
  assertStrictJsonValue(refreshed, 'refreshCatalog')

  const appliedCustom = await worker.request('switcher.applyChanges', {
    locale: 'en-US',
    changes: {
      'dev-bot': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' }
    }
  })
  assertStrictJsonValue(appliedCustom, 'applyChanges(custom)')
  assert.equal('presetName' in appliedCustom.summary, false)

  const appliedPreset = await worker.request('switcher.applyChanges', {
    locale: 'en-US',
    changes: {
      'dev-bot': { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }
    },
    presetName: 'Balanced Mix'
  })
  assertStrictJsonValue(appliedPreset, 'applyChanges(preset)')
  assert.equal(appliedPreset.summary.presetName, 'Balanced Mix')

  const saved = await worker.request('switcher.savePreset', {
    name: 'Test Deck',
    locale: 'en-US',
    entries: {
      'dev-bot': { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }
    }
  })
  assertStrictJsonValue(saved, 'savePreset')

  const deleted = await worker.request('switcher.deletePreset', { id: saved.preset.id, locale: 'en-US' })
  assertStrictJsonValue(deleted, 'deletePreset')

  assert.ok(worker.posts.length > 0)
  for (const [idx, post] of worker.posts.entries()) {
    assertStrictJsonValue(post.payload, `posts[${idx}]`)
  }
  assert.equal(worker.refusals.length, 0)
  await worker.deactivate()
})

test('toStrictJson strips undefined keys and normalizes non-finite numbers', () => {
  const sanitized = toStrictJson({
    a: 1,
    b: undefined,
    c: Number.NaN,
    d: Number.POSITIVE_INFINITY,
    nested: { ok: true, missing: undefined },
    arr: [1, undefined, Number.NEGATIVE_INFINITY]
  })
  assertStrictJsonValue(sanitized, 'sanitized')
  assert.equal('b' in sanitized, false)
  assert.equal(sanitized.c, null)
  assert.equal(sanitized.d, null)
  assert.equal('missing' in sanitized.nested, false)
  assert.deepEqual(sanitized.arr, [1, null, null])
})

test('resolveOrcaBin and resolveOrcaAppDataDir respect Orca runtime env vars', () => {
  const prevPath = process.env.ORCA_CLI_PATH
  const prevCmd = process.env.ORCA_CLI_COMMAND
  const prevAppDir = process.env.ORCA_APP_DATA_DIR
  const prevUserData = process.env.ORCA_USER_DATA_PATH
  try {
    delete process.env.ORCA_CLI_PATH
    process.env.ORCA_CLI_COMMAND = '/custom/bin/orca'
    assert.equal(resolveOrcaBin(), '/custom/bin/orca')

    process.env.ORCA_CLI_PATH = '/override/bin/orca'
    assert.equal(resolveOrcaBin(), '/override/bin/orca')

    delete process.env.ORCA_APP_DATA_DIR
    process.env.ORCA_USER_DATA_PATH = '/tmp/orca-user-data'
    assert.equal(resolveOrcaAppDataDir(), '/tmp/orca-user-data')

    process.env.ORCA_APP_DATA_DIR = '/tmp/orca-app-data'
    assert.equal(resolveOrcaAppDataDir(), '/tmp/orca-app-data')
  } finally {
    if (prevPath === undefined) delete process.env.ORCA_CLI_PATH
    else process.env.ORCA_CLI_PATH = prevPath
    if (prevCmd === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = prevCmd
    if (prevAppDir === undefined) delete process.env.ORCA_APP_DATA_DIR
    else process.env.ORCA_APP_DATA_DIR = prevAppDir
    if (prevUserData === undefined) delete process.env.ORCA_USER_DATA_PATH
    else process.env.ORCA_USER_DATA_PATH = prevUserData
  }
})

test('readOrcaUiLanguageFromDb reads settings.uiLanguage read-only and handles missing DB gracefully', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'modeldeck-lang-test-'))
  try {
    const missing = await readOrcaUiLanguageFromDb(join(tempRoot, 'missing.db'))
    assert.equal(missing, null)

    const dbPath = join(tempRoot, 'profile-state.db')
    execFileSync(resolveSqliteBin(), [
      dbPath,
      `CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT NOT NULL);
       INSERT INTO profile_state_documents VALUES ('settings', '{"uiLanguage":"zh-CN"}');`
    ])
    const detected = await readOrcaUiLanguageFromDb(dbPath)
    assert.equal(detected, 'zh-CN')
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('parseSoulMarkdown and readBotSoul extract concise one-sentence positioning with specialty fallback and path safety', () => {
  const parsed = parseSoulMarkdown(
    '# lead-bot · Delivery Lead\n\nCoordinates **release milestones** and verifies quality. Secondary sentence should not overflow the quick card.\n\n## Responsibilities\n- Break down milestones\n- Verify test evidence\n',
    'fallback specialty'
  )
  assert.equal(parsed.source, 'soul_md')
  assert.equal(parsed.title, 'lead-bot · Delivery Lead')
  assert.equal(parsed.summary, 'Coordinates release milestones and verifies quality.')
  assert.equal(parsed.summary.includes('Break down milestones'), false)

  const longSentence = extractOneLineSoulSummary(
    '# ops-bot\n\nResponsible for production deployments, database verification, rollout health monitoring, incident escalation, and automated post-release checks across all services.',
    '',
    62
  )
  assert.equal(longSentence.source, 'soul_md')
  assert.ok(longSentence.summary.length <= 62, 'one-liner must respect max char budget')
  assert.ok(longSentence.summary.endsWith('…'), 'truncated one-liner should end with ellipsis')

  const fallback = parseSoulMarkdown('', 'Handles **precise** fallback. Ignore extra details.')
  assert.equal(fallback.source, 'specialty')
  assert.equal(fallback.title, null)
  assert.equal(fallback.summary, 'Handles precise fallback.')

  const tempRoot = mkdtempSync(join(tmpdir(), 'modeldeck-soul-test-'))
  try {
    mkdirSync(join(tempRoot, 'demo-bot'), { recursive: true })
    writeFileSync(join(tempRoot, 'demo-bot', 'SOUL.md'), '# Demo Bot\n\nValidates concise SOUL summary extraction. Second sentence omitted.')

    const fromDisk = readBotSoul('demo-bot', 'unused', tempRoot)
    assert.equal(fromDisk.source, 'soul_md')
    assert.equal(fromDisk.title, 'Demo Bot')
    assert.equal(fromDisk.summary, 'Validates concise SOUL summary extraction.')

    // Path traversal folder must be rejected and safely fall back
    const unsafe = readBotSoul('../etc', 'safe fallback', tempRoot)
    assert.equal(unsafe.source, 'specialty')
    assert.equal(unsafe.summary, 'safe fallback')
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('loadBotAvatar encodes upload PNG, bundled mascot, emoji, and cleanly falls back when missing', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'modeldeck-avatar-test-'))
  const botsDir = join(tempRoot, 'bots')
  const mascotDir = join(tempRoot, 'mascots')
  const tinyPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64'
  )
  try {
    mkdirSync(join(botsDir, 'alpha'), { recursive: true })
    mkdirSync(mascotDir, { recursive: true })
    writeFileSync(join(botsDir, 'alpha', 'avatar.png'), tinyPng)
    writeFileSync(join(mascotDir, 'E1-abc123.webp'), Buffer.from('RIFFxxxxWEBP', 'utf8'))
    writeFileSync(join(mascotDir, 'E1-rim-skip.webp'), Buffer.from('RIFFrim', 'utf8'))

    const uploaded = await loadBotAvatar('alpha', 'upload:deadbeef', { botsDir, mascotAssetsDir: mascotDir })
    assert.equal(uploaded.emoji, null)
    assert.ok(uploaded.dataUrl?.startsWith('data:image/png;base64,'), 'upload avatar must be PNG data URI')

    const mascot = await loadBotAvatar('ops', 'mascot:E1', { botsDir, mascotAssetsDir: mascotDir })
    assert.equal(mascot.emoji, null)
    assert.ok(mascot.dataUrl?.startsWith('data:image/webp;base64,'), 'mascot avatar must load non-rim webp')

    const emoji = await loadBotAvatar('ops', '🦊', { botsDir, mascotAssetsDir: mascotDir })
    assert.equal(emoji.dataUrl, null)
    assert.equal(emoji.emoji, '🦊')

    const missing = await loadBotAvatar('missing-bot', 'upload:none', { botsDir, mascotAssetsDir: mascotDir })
    assert.deepEqual(missing, { dataUrl: null, emoji: null })
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('switcher.openBotHome routes bot home jump requests and validates params', async () => {
  const fake = createFakeBackend()
  const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
  const worker = await mountWorker(
    { default: (orca) => activateWithBackend(orca, fake.backend) },
    { host }
  )

  const res = await worker.request('switcher.openBotHome', {
    botName: 'ops-bot',
    homeChatId: 'home-chat-4',
    locale: 'en-US'
  })
  assertStrictJsonValue(res, 'openBotHome')
  assert.deepEqual(res, { opened: true, mode: 'home_chat', botName: 'ops-bot' })
  assert.deepEqual(fake.openedBotHomes, [{ botName: 'ops-bot', homeChatId: 'home-chat-4' }])

  await assert.rejects(
    () => worker.request('switcher.openBotHome', { botName: '   ', locale: 'en-US' }),
    (err: unknown) => (err as { code?: string })?.code === 'invalid_params'
  )

  assert.equal(worker.refusals.length, 0)
  await worker.deactivate()
})

test('stripModelBrandPrefix strips redundant engine prefixes while preserving unclear or non-prefixed names', () => {
  assert.equal(stripModelBrandPrefix('Gemini Neon'), 'Neon')
  assert.equal(stripModelBrandPrefix('Gemini Carbon'), 'Carbon')
  assert.equal(stripModelBrandPrefix('Gemini Helium'), 'Helium')
  assert.equal(stripModelBrandPrefix('Gemini Hydrogen'), 'Hydrogen')
  assert.equal(stripModelBrandPrefix('GPT-6.3 Astra'), '6.3 Astra')
  assert.equal(stripModelBrandPrefix('GPT-6.3-Astra'), '6.3 Astra')
  assert.equal(stripModelBrandPrefix('GPT-6.2 Sol'), '6.2 Sol')
  assert.equal(stripModelBrandPrefix('GPT-6.2-Sol'), '6.2 Sol')
  assert.equal(stripModelBrandPrefix('GPT-6-Sol'), '6 Sol')
  assert.equal(stripModelBrandPrefix('Claude Opus 5.5'), 'Opus 5.5')
  assert.equal(stripModelBrandPrefix('Gemini 2.5 Flash'), '2.5 Flash')
  assert.equal(stripModelBrandPrefix('Orchestrator (Neon)'), 'Orchestrator (Neon)')
  assert.equal(stripModelBrandPrefix('Orchestrator (Carbon)'), 'Orchestrator (Carbon)')
  assert.equal(stripModelBrandPrefix('Gemini'), 'Gemini')
  assert.equal(stripModelBrandPrefix('GPT-4'), 'GPT-4')
  assert.equal(stripModelBrandPrefix(''), '')
})

test('formatCompactTokens formats counts cleanly and handles zero / unavailable', () => {
  assert.equal(formatCompactTokens(0, 'ok'), '0')
  assert.equal(formatCompactTokens(420, 'ok'), '420')
  assert.equal(formatCompactTokens(1_250, 'ok'), '1.3K')
  assert.equal(formatCompactTokens(12_400, 'ok'), '12.4K')
  assert.equal(formatCompactTokens(148_200, 'ok'), '148K')
  assert.equal(formatCompactTokens(1_240_000, 'ok'), '1.2M')
  assert.equal(formatCompactTokens(50_210_424, 'ok'), '50.2M')
  assert.equal(formatCompactTokens(115_320_720, 'ok'), '115M')
  assert.equal(formatCompactTokens(1_250_000_000, 'ok'), '1.25B')
  assert.equal(formatCompactTokens(0, 'unavailable'), '—')
  assert.equal(formatCompactTokens(null, 'ok'), '—')
})

test('buildSessionToBotMap maps direct chats, folder workspaces, and dispatches while excluding ambiguous sessions', () => {
  const bots = [
    {
      id: 'bot-a',
      name: 'dev-bot',
      agent: 'antigravity',
      folderWorkspaceId: 'fw-dev',
      chatSessionId: 'chat-home-dev'
    },
    {
      id: 'bot-b',
      name: 'qa-bot',
      agent: 'codex',
      folderWorkspaceId: 'fw-qa',
      chatSessionId: 'chat-home-qa'
    }
  ]

  const sessionRows = [
    {
      session_id: 'chat-home-dev',
      workspace_id: null,
      provider: 'antigravity',
      handle_chain: JSON.stringify([{ handle: { agent: 'antigravity', nativeId: 'agy-home-1' } }])
    },
    {
      session_id: 'chat-sub-dev',
      workspace_id: 'folder:fw-dev',
      provider: 'antigravity',
      handle_chain: JSON.stringify([{ handle: { agent: 'antigravity', nativeId: 'agy-sub-1' } }])
    },
    {
      session_id: 'worker-qa-1',
      workspace_id: null,
      provider: 'codex',
      handle_chain: JSON.stringify([{ handle: { agent: 'codex', threadId: 'codex-thread-qa' } }])
    },
    {
      session_id: 'worker-dev-child',
      workspace_id: null,
      provider: 'pi',
      handle_chain: JSON.stringify([
        { handle: { agent: 'pi', sessionId: '2026-12-30_11111111-2222-3333-4444-555555555555.jsonl' } }
      ])
    },
    {
      session_id: 'personal-chat',
      workspace_id: null,
      provider: 'antigravity',
      handle_chain: JSON.stringify([{ handle: { agent: 'antigravity', nativeId: 'agy-personal' } }])
    },
    {
      session_id: 'chat-home-qa',
      workspace_id: 'folder:fw-qa',
      provider: 'codex',
      handle_chain: JSON.stringify([{ handle: { agent: 'codex', threadId: 'shared-thread' } }])
    },
    {
      session_id: 'chat-sub-dev-2',
      workspace_id: 'folder:fw-dev',
      provider: 'codex',
      handle_chain: JSON.stringify([{ handle: { agent: 'codex', threadId: 'shared-thread' } }])
    }
  ]

  const botWorkRows = [{ dispatch_id: 'disp-qa', bot_id: 'bot-b' }]
  const dispatchRows = [
    { id: 'disp-qa', assignee_orca_session_id: 'worker-qa-1', creator_orca_session_id: 'personal-chat' },
    { id: 'disp-dev-child', assignee_orca_session_id: 'worker-dev-child', creator_orca_session_id: 'chat-home-dev' }
  ]

  const map = buildSessionToBotMap(bots, sessionRows, botWorkRows, dispatchRows)
  assert.equal(map.get(makeNativeSessionKey('antigravity', 'agy-home-1')), 'bot-a')
  assert.equal(map.get(makeNativeSessionKey('antigravity', 'agy-sub-1')), 'bot-a')
  assert.equal(map.get(makeNativeSessionKey('codex', 'codex-thread-qa')), 'bot-b')
  assert.equal(map.get(makeNativeSessionKey('pi', '11111111-2222-3333-4444-555555555555')), 'bot-a')
  assert.equal(map.get(makeNativeSessionKey('antigravity', 'agy-personal')), undefined)
  assert.equal(map.get(makeNativeSessionKey('codex', 'shared-thread')), undefined)
})

test('token transcript parsers deduplicate steps/pairs and filter strictly to today local window', () => {
  const startMs = Date.parse('2026-12-30T00:00:00Z')
  const endMs = Date.parse('2026-12-30T23:59:59Z')

  const agyJsonl = [
    JSON.stringify({ source: 'MODEL', step_index: 1, created_at: '2026-12-29T23:59:00Z', input_tokens: 9999, output_tokens: 100, cache_read_tokens: 0 }),
    JSON.stringify({ source: 'MODEL', step_index: 2, created_at: '2026-12-30T05:00:00Z', input_tokens: 1000, output_tokens: 50, cache_read_tokens: 4000 }),
    JSON.stringify({ source: 'MODEL', step_index: 2, created_at: '2026-12-30T05:00:02Z', input_tokens: 1000, output_tokens: 200, cache_read_tokens: 4000 }),
    JSON.stringify({ source: 'USER', step_index: 3, created_at: '2026-12-30T05:01:00Z', input_tokens: 500, output_tokens: 50 })
  ].join('\n')
  const agyEvents = parseAgyTranscriptContent(agyJsonl, 'sid-agy', startMs, endMs)
  assert.equal(agyEvents.length, 1)
  assert.equal(agyEvents[0]!.input, 5000)
  assert.equal(agyEvents[0]!.output, 200)
  assert.equal(agyEvents[0]!.cacheRead, 4000)

  const codexJsonl = [
    JSON.stringify({ timestamp: '2026-12-30T01:00:00Z', type: 'session_meta', payload: { id: 'codex-1' } }),
    JSON.stringify({ timestamp: '2026-12-30T01:00:01Z', type: 'turn_context', payload: { turn_id: 'turn-1' } }),
    JSON.stringify({
      timestamp: '2026-12-30T01:00:05Z',
      type: 'token_usage_record',
      payload: {
        turn_id: 'turn-1',
        response_id: 'resp-1',
        usage: { input_tokens: 18301, cached_input_tokens: 11520, cache_write_input_tokens: 0, output_tokens: 185 }
      }
    }),
    JSON.stringify({
      timestamp: '2026-12-30T01:00:05.200Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 18301, cached_input_tokens: 11520, cache_write_input_tokens: 0, output_tokens: 185 },
          last_token_usage: { input_tokens: 18301, cached_input_tokens: 11520, cache_write_input_tokens: 0, output_tokens: 185 }
        }
      }
    }),
    JSON.stringify({
      timestamp: '2026-12-30T01:01:00Z',
      type: 'compacted',
      payload: {
        compaction_response_id: 'resp-compact',
        latest_token_usage_record: {
          response_id: 'resp-compact',
          usage: { input_tokens: 4000, cached_input_tokens: 2000, cache_write_input_tokens: 0, output_tokens: 300 }
        }
      }
    })
  ].join('\n')
  const codexEvents = parseCodexRolloutContent(codexJsonl, 'fallback', startMs, endMs)
  assert.equal(codexEvents.length, 2)
  assert.equal(codexEvents[0]!.sessionId, 'codex-1')
  assert.equal(codexEvents[0]!.input, 18301)
  assert.equal(codexEvents[0]!.output, 185)
  assert.equal(codexEvents[0]!.cacheRead, 11520)
  assert.equal(codexEvents[1]!.input, 4000)
  assert.equal(codexEvents[1]!.output, 300)

  const claudeJsonl = [
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-30T02:00:00Z',
      sessionId: 'cl-1',
      requestId: 'req-1',
      message: { id: 'msg-1', usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 } }
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-30T02:00:02Z',
      sessionId: 'cl-1',
      requestId: 'req-1',
      message: { id: 'msg-1', usage: { input_tokens: 100, output_tokens: 80, cache_read_input_tokens: 500, cache_creation_input_tokens: 50 } }
    })
  ].join('\n')
  const claudeEvents = parseClaudeJsonlContent(claudeJsonl, 'cl-1', startMs, endMs)
  assert.equal(claudeEvents.length, 1)
  assert.equal(claudeEvents[0]!.input, 650)
  assert.equal(claudeEvents[0]!.output, 80)

  const piJsonl = [
    JSON.stringify({ type: 'session', id: 'pi-uuid-1', timestamp: '2026-12-30T03:00:00Z' }),
    JSON.stringify({
      type: 'message',
      id: 'm1',
      timestamp: '2026-12-30T03:01:00Z',
      message: { role: 'assistant', usage: { input: 200, output: 40, cacheRead: 300, cacheWrite: 0 } }
    })
  ].join('\n')
  const piEvents = parsePiJsonlContent(piJsonl, 'fallback', startMs, endMs)
  assert.equal(piEvents.length, 1)
  assert.equal(piEvents[0]!.sessionId, 'pi-uuid-1')
  assert.equal(piEvents[0]!.input, 500)
  assert.equal(piEvents[0]!.output, 40)
})

test('collectBotTodayTokens aggregates AGY + Codex per bot from read-only SQLite and marks unsupported engines unavailable', async () => {
  clearBotTokenFileCache()
  const tempRoot = mkdtempSync(join(tmpdir(), 'modeldeck-tokens-e2e-'))
  const fakeHome = join(tempRoot, 'home')
  const fakeAppData = join(tempRoot, 'orca')
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(fakeAppData, { recursive: true })

  try {
    const sqliteBin = resolveSqliteBin()
    const asdDb = join(fakeAppData, 'agent-session-domain.db')
    const now = new Date()
    const todayIso = now.toISOString()

    const recAgy = JSON.stringify({
      location: { executionHostId: 'local', wslDistro: null, workspaceId: 'folder:fw-1' },
      provider: 'antigravity',
      providerHandleChain: [{ handle: { agent: 'antigravity', nativeId: 'conv-agy-1' } }]
    })
    const recCodex = JSON.stringify({
      location: { executionHostId: 'local', wslDistro: null, workspaceId: 'folder:fw-1' },
      provider: 'codex',
      providerHandleChain: [{ handle: { agent: 'codex', threadId: '11111111-2222-3333-4444-555555555555' } }]
    })

    execFileSync(sqliteBin, [
      asdDb,
      `CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL);
       INSERT INTO agent_session_records VALUES ('s1', '${recAgy.replace(/'/g, "''")}');
       INSERT INTO agent_session_records VALUES ('s2', '${recCodex.replace(/'/g, "''")}');`
    ])

    const agyDir = join(
      fakeAppData,
      'agy-sessions',
      '0123456789abcdef0123456789abcdef',
      'brain',
      'conv-agy-1',
      '.system_generated',
      'logs'
    )
    mkdirSync(agyDir, { recursive: true })
    writeFileSync(
      join(agyDir, 'transcript_full.jsonl'),
      JSON.stringify({
        source: 'MODEL',
        step_index: 1,
        created_at: todayIso,
        input_tokens: 1000,
        cache_read_tokens: 9000,
        output_tokens: 500
      }) + '\n'
    )

    const codexDir = join(fakeHome, '.codex', 'sessions', '2026', '12', '30')
    mkdirSync(codexDir, { recursive: true })
    writeFileSync(
      join(codexDir, 'rollout-2026-12-30T01-00-00-11111111-2222-3333-4444-555555555555.jsonl'),
      [
        JSON.stringify({ timestamp: todayIso, type: 'session_meta', payload: { id: '11111111-2222-3333-4444-555555555555' } }),
        JSON.stringify({
          timestamp: todayIso,
          type: 'token_usage_record',
          payload: {
            response_id: 'r1',
            usage: { input_tokens: 2000, cached_input_tokens: 500, cache_write_input_tokens: 0, output_tokens: 300 }
          }
        })
      ].join('\n') + '\n'
    )

    const { byBotId, warnings } = await collectBotTodayTokens(
      [
        { id: 'bot-1', name: 'dev-bot', agent: 'antigravity', folderWorkspaceId: 'fw-1', chatSessionId: null },
        { id: 'bot-2', name: 'idle-bot', agent: 'antigravity', folderWorkspaceId: 'fw-2', chatSessionId: null },
        { id: 'bot-3', name: 'custom-bot', agent: 'opencode', folderWorkspaceId: 'fw-3', chatSessionId: null }
      ],
      { appDataDir: fakeAppData, homeDir: fakeHome, now, sqliteBin, disableCache: true, locale: 'en' }
    )

    assert.equal(warnings.length, 0)
    const b1 = byBotId.get('bot-1')!
    assert.equal(b1.status, 'ok')
    assert.equal(b1.total, 12800)
    assert.equal(b1.input, 12000)
    assert.equal(b1.output, 800)
    assert.equal(b1.calls, 2)
    assert.deepEqual(b1.sources, ['antigravity', 'codex'])

    const b2 = byBotId.get('bot-2')!
    assert.equal(b2.status, 'ok')
    assert.equal(b2.total, 0)

    const b3 = byBotId.get('bot-3')!
    assert.equal(b3.status, 'unavailable')
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('panel HTML implements ModelDeck v0.3.2 indigo design, version update badge, host selector, quota strip, grouped model filter, token sorting, 4-dot effort scale, and 380ms/150ms buffered quick card', () => {
  const html = readFileSync(join(process.cwd(), 'panel', 'index.html'), 'utf8')
  const manifest = JSON.parse(readFileSync(join(process.cwd(), 'orca-plugin.json'), 'utf8'))

  // Manifest version, marketplace media, & unchanged capabilities
  assert.equal(manifest.version, '0.3.2')
  assert.equal(manifest.cover?.path, 'assets/preview.png')
  assert.equal(manifest.screenshots?.[0]?.path, 'assets/screenshot-filter.png')
  assert.deepEqual(
    manifest.capabilities.map((c: { kind: string }) => c.kind),
    ['storage:own', 'notifications:show']
  )

  // Empty local host guides user to switch to a remote host when remote hosts exist
  assert.match(html, /No local bots yet\. Switch to a remote host to manage its bots\./)
  assert.match(html, /本机暂无 Bot，可切换至远端主机管理/)

  // Version badge, update pill, and update popover RPC hooks
  assert.match(html, /class="verTag"/)
  assert.match(html, /class="verUp"/)
  assert.match(html, /data-action="open-update-pop"/)
  assert.match(html, /data-action="perform-update"/)
  assert.match(html, /switcher\.checkUpdate/)
  assert.match(html, /switcher\.performUpdate/)

  // Indigo/Violet palette + light & dark theme support
  assert.match(html, /--accent:\s*#5849d9/)
  assert.match(html, /--pale:\s*#efedff/)
  assert.match(html, /html\.dark\s*\{/)
  assert.match(html, /prefers-color-scheme:\s*dark/)
  assert.match(html, /window\.orca\.on\('theme'/)

  // Header: brand, host dropdown, search, refresh, bilingual toggle — no offline demo tag
  assert.match(html, /<span>ModelDeck<\/span>/)
  assert.match(html, /data-nav="hosts"/)
  assert.match(html, /id="mainSearchInput"/)
  assert.match(html, /data-action="refresh"/)
  assert.match(html, /data-action="toggle-lang"/)
  assert.match(html, /window\.orca\.locale/)
  assert.equal(/离线演示/.test(html), false)
  assert.equal(/Offline demo/i.test(html), false)

  // Top quota energy strip + full quotas modal + remote write-only strip
  assert.match(html, /id="quotaStrip"/)
  assert.match(html, /class="allQuotas"/)
  assert.match(html, /id="remoteStrip"/)
  assert.match(html, /全部配额/)
  assert.match(html, /All quotas/)

  // Plan row: preset dropdown (preview only), save preset modal, reset, primary switch + confirm modal
  assert.match(html, /data-nav="presets"/)
  assert.match(html, /data-action="apply-preset-preview"/)
  assert.match(html, /data-action="open-save-modal"/)
  assert.match(html, /data-action="open-apply-modal"/)
  assert.match(html, /data-action="confirm-apply"/)
  assert.match(html, /switcher\.applyChanges/)
  assert.match(html, /switcher\.savePreset/)
  assert.match(html, /switcher\.deletePreset/)

  // Bot list toolbar: total today tokens, dynamic engine filters, grouped model filter, batch mode
  assert.match(html, /class="totalTokens"/)
  assert.match(html, /data-nav="models"/)
  assert.match(html, /class="byModel"/)
  assert.match(html, /class="batch"/)
  assert.match(html, /data-action="open-batch-picker"/)

  // Table: clickable token sort, 4-dot semantic effort scale, prefix stripping, arrow/reset, 3-in-1 picker
  assert.match(html, /data-action="toggle-sort"/)
  assert.match(html, /class="effort lv\$\{meta\.level\}"/)
  assert.match(html, /\.lv1 \.on\s*\{\s*background:\s*#78a4e0/)
  assert.match(html, /\.lv2 \.on\s*\{\s*background:\s*#39b49e/)
  assert.match(html, /\.lv3 \.on\s*\{\s*background:\s*#f5aa53/)
  assert.match(html, /\.lv4 \.on\s*\{\s*background:\s*#df7163/)
  assert.match(html, /function stripModelBrandPrefix\(/)
  assert.match(html, /function formatCompactTokens\(/)
  assert.match(html, /data-action="reset-row"/)
  assert.match(html, /data-action="open-picker"/)
  assert.match(html, /id="pickerEffortSlider"/)
  assert.match(html, /function positionFloating\(/)

  // 380ms / 150ms buffered hover quick-peek card + real openBotHome + warning dismissal memory
  assert.match(html, new RegExp(`BOT_CARD_OPEN_DELAY_MS\\s*=\\s*${HOVER_CARD_OPEN_DELAY_MS}`))
  assert.match(html, new RegExp(`BOT_CARD_CLOSE_DELAY_MS\\s*=\\s*${HOVER_CARD_CLOSE_DELAY_MS}`))
  assert.match(html, /function scheduleBotCardOpen\(/)
  assert.match(html, /function scheduleBotCardClose\(/)
  assert.match(html, /class="floating peek"/)
  assert.match(html, /switcher\.openBotHome/)
  assert.match(html, /dismissedWarningKey/)
  assert.match(html, /class="appliedTag"/)
})

test('listCatalog and listUsage silently degrade when pi or other engines fail, time out, or are unsupported', async () => {
  const failureCases = [
    { name: 'not signed in', err: new Error('AgentModelCatalogUnavailableError: the agent is not signed in for this account') },
    { name: 'timeout', err: new Error('Command timed out after 15000ms') },
    { name: 'unsupported probe', err: new Error('pi lists its models only through its chats') }
  ]

  for (const tc of failureCases) {
    const backend = createOrcaBackend({
      async runJson(args) {
        if (args[0] === 'agent' && args[1] === 'installed') {
          return {
            agents: [
              { id: 'antigravity', name: 'Antigravity', default: true },
              { id: 'codex', name: 'Codex', default: false },
              { id: 'pi', name: 'Pi', default: false },
              { id: 'qwen-code', name: 'Qwen Code', default: false }
            ]
          }
        }
        if (args[0] === 'agent' && args[1] === 'models') {
          const agentId = args[3]
          if (agentId === 'antigravity') {
            return {
              agent: 'antigravity',
              models: [{ id: 'gemini-4-neon', label: 'Gemini Neon', isDefault: true, efforts: ['medium', 'high'] }]
            }
          }
          if (agentId === 'codex') {
            return {
              agent: 'codex',
              models: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', isDefault: true, efforts: ['medium', 'high'] }]
            }
          }
          if (agentId === 'pi') {
            throw tc.err
          }
          if (agentId === 'qwen-code') {
            return { agent: 'qwen-code', models: [], unavailable: 'cliMissing' }
          }
        }
        if (args[0] === 'account' && args[1] === 'list') {
          throw new Error(`account list failed (${tc.name})`)
        }
        throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
      }
    })

    const catZh = await backend.listCatalog('zh')
    assert.deepEqual(catZh.warnings, [], `pi ${tc.name} must not emit global catalog warnings`)
    assertStrictJsonValue(catZh, `listCatalog(${tc.name})`)

    const agy = catZh.engines.find((e) => e.id === 'antigravity')
    const codex = catZh.engines.find((e) => e.id === 'codex')
    const pi = catZh.engines.find((e) => e.id === 'pi')
    const qwen = catZh.engines.find((e) => e.id === 'qwen-code')
    assert.equal(agy?.models.length, 1)
    assert.equal(codex?.models.length, 1)
    assert.equal(pi?.models.length, 0)
    assert.equal(pi?.unavailable, true)
    assert.equal(qwen?.models.length, 0)
    assert.equal(qwen?.unavailable, true)

    const usageZh = await backend.listUsage('zh')
    assert.deepEqual(usageZh.usage, {})
    assert.deepEqual(usageZh.warnings, [], `account list failure (${tc.name}) must not emit global warnings`)
  }
})

test('worker never emits global warnings or desktop notifications when pi catalog or account usage fails across repeated refreshes', async () => {
  const realBackend = createOrcaBackend({
    async runJson(args) {
      if (args[0] === 'agent' && args[1] === 'installed') {
        return {
          agents: [
            { id: 'antigravity', name: 'Antigravity', default: true },
            { id: 'pi', name: 'Pi', default: false }
          ]
        }
      }
      if (args[0] === 'agent' && args[1] === 'models') {
        if (args[3] === 'pi') {
          throw new Error('the agent is not signed in for this account')
        }
        return {
          agent: 'antigravity',
          models: [{ id: 'gemini-4-neon', label: 'Gemini Neon', isDefault: true, efforts: ['medium', 'high'] }]
        }
      }
      if (args[0] === 'account' && args[1] === 'list') {
        throw new Error('account list unavailable')
      }
      throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
    }
  })

  const fake = createFakeBackend()
  const hybridBackend: OrcaBackend = {
    ...fake.backend,
    listCatalog: (locale) => realBackend.listCatalog(locale),
    listUsage: (locale) => realBackend.listUsage(locale)
  }

  const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
  const worker = await mountWorker(
    { default: (orca) => activateWithBackend(orca, hybridBackend) },
    { host, commands: ['openPanel', 'refreshStatus', 'applyPreset'] }
  )

  // Initial open + repeated getState + catalog refresh + bot switch + refreshStatus command
  const s1 = await worker.request('switcher.getState', { locale: 'zh-CN' })
  assert.deepEqual(s1.warnings, [])
  assertStrictJsonValue(s1, 's1')
  const piEng = s1.engines.find((e) => e.id === 'pi')
  assert.equal(piEng?.unavailable, true)
  assert.equal(piEng?.models.length, 0)

  const s2 = await worker.request('switcher.getState', { locale: 'zh-CN' })
  assert.deepEqual(s2.warnings, [])

  const refreshed = await worker.request('switcher.refreshCatalog', { locale: 'zh-CN' })
  assert.deepEqual(refreshed.warnings, [])

  const switched = await worker.request('switcher.applyChanges', {
    locale: 'zh-CN',
    changes: {
      'dev-bot': { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }
    }
  })
  assert.deepEqual(switched.state.warnings, [])

  await worker.command('refreshStatus')

  // Zero desktop notifications across all state refreshes and switches
  assert.equal(host.callsOf('notifications.show').length, 0)
  assert.equal(worker.refusals.length, 0)
  await worker.deactivate()
})

test('worker buildState ignores non-fatal catalog/usage warnings even if a custom backend returns them', async () => {
  const fake = createFakeBackend()
  const noisyBackend: OrcaBackend = {
    ...fake.backend,
    async listCatalog() {
      return {
        engines: createSampleCatalog(),
        warnings: ['Failed to load model catalog for Pi: not signed in']
      }
    },
    async listUsage() {
      return {
        usage: {},
        warnings: ['Failed to fetch live engine quotas']
      }
    }
  }

  const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
  const worker = await mountWorker(
    { default: (orca) => activateWithBackend(orca, noisyBackend) },
    { host }
  )

  const state = await worker.request('switcher.getState', { locale: 'zh-CN' })
  assert.deepEqual(state.warnings, [])
  assert.equal(host.callsOf('notifications.show').length, 0)
  await worker.deactivate()
})

test('parseMultiHostDiscovery separates local bots from paired environments, clients, and unreachable servers strictly', () => {
  const discovered = parseMultiHostDiscovery({
    localMachineName: 'Workstation-A.local',
    botListResult: {
      bots: [
        { id: 'local-1', name: 'lead-bot', agent: 'antigravity', paused: false },
        { id: 'local-2', name: 'dev-bot', agent: 'codex', paused: false },
        // Guard: if a CLI payload ever includes an inline remote marker, it must never enter localRawBots
        { id: 'inline-r1', name: 'edge-bot', on: 'linux-server', agent: 'codex' }
      ],
      unreachable: ['offline-node'],
      clients: [
        {
          name: 'Laptop-B',
          onClient: 'client-uuid-1',
          bots: [
            { id: 'c-bot-1', name: 'design-bot' },
            { id: 'c-bot-2', name: 'qa-bot' }
          ]
        }
      ]
    },
    environmentListResult: {
      environments: [
        { id: 'mac-mini-id', name: 'Mac mini', online: true },
        { id: 'linux-server', name: 'Linux Server', online: true }
      ]
    },
    hostListResult: {
      hosts: [
        { kind: 'local', id: 'local', name: 'this machine', machineName: 'Workstation-A', selector: '--host local' },
        { kind: 'ssh', id: 'ssh-box', name: 'SSH Box', selector: '--host ssh:ssh-box' }
      ]
    }
  })

  // Local bots must strictly contain ONLY the 2 local bots
  assert.equal(discovered.localHost.id, LOCAL_HOST_ID)
  assert.equal(discovered.localHost.kind, 'local')
  assert.equal(discovered.localHost.label, 'Workstation-A')
  assert.equal(discovered.localHost.environmentSelector, null)
  assert.equal(discovered.localHost.writable, true)
  assert.deepEqual(
    discovered.localRawBots.map((b) => b.name),
    ['lead-bot', 'dev-bot']
  )

  // SSH-only host must not be added as an Orca bot server
  assert.equal(discovered.hosts.some((h) => h.label === 'SSH Box'), false)

  const macMini = discovered.hosts.find((h) => h.label === 'Mac mini')
  assert.ok(macMini)
  assert.equal(macMini!.kind, 'remote')
  assert.equal(macMini!.environmentSelector, 'mac-mini-id')
  assert.equal(macMini!.writable, true)
  assert.equal(macMini!.online, true)

  const linuxSrv = discovered.hosts.find((h) => h.label === 'Linux Server')
  assert.ok(linuxSrv)
  assert.equal(linuxSrv!.environmentSelector, 'linux-server')
  assert.equal(linuxSrv!.botCount, 1)

  const offlineNode = discovered.hosts.find((h) => h.label === 'offline-node')
  assert.ok(offlineNode)
  assert.equal(offlineNode!.online, false)

  const clientHost = discovered.hosts.find((h) => h.label === 'Laptop-B')
  assert.ok(clientHost)
  assert.equal(clientHost!.kind, 'remote')
  assert.equal(clientHost!.source, 'client')
  assert.equal(clientHost!.environmentSelector, null)
  assert.equal(clientHost!.writable, false)
  assert.equal(clientHost!.botCount, 2)
})

test('buildRemoteBotInfo and remote buildState strictly isolate remote bots from local profile-state.db and tokens', () => {
  const remoteBot = buildRemoteBotInfo(
    { id: 'r-1', name: 'lead-bot', agent: 'antigravity', paused: false, specialty: 'Remote coordinator.' },
    'env:mac-mini',
    0
  )
  assert.equal(remoteBot.hostId, 'env:mac-mini')
  assert.equal(remoteBot.hostKind, 'remote')
  assert.equal(remoteBot.configReadable, false)
  // Must never fabricate a default/local model or local token count
  assert.deepEqual(remoteBot.current, { agent: '', model: '', effort: '' })
  assert.equal(remoteBot.todayTokens.status, 'unavailable')
  assert.equal(remoteBot.folder, null)
  assert.equal(remoteBot.homeChatId, null)
  assert.equal(remoteBot.avatarDataUrl, null)
  assert.equal(remoteBot.lastApplied, null)
})

test('buildBotSetArgs and buildAgentModelsArgs attach --environment only for remote hosts', () => {
  assert.deepEqual(
    buildBotSetArgs(
      'ops-bot',
      { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' },
      undefined,
      'mac-mini'
    ),
    [
      'bot',
      'set',
      '--environment',
      'mac-mini',
      '--bot',
      'ops-bot',
      '--agent',
      'codex',
      '--model',
      'gpt-6.3-astra',
      '--effort',
      'high',
      '--json'
    ]
  )

  // Local selector must never add --environment
  assert.deepEqual(
    buildBotSetArgs(
      'ops-bot',
      { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' },
      undefined,
      'local'
    ),
    [
      'bot',
      'set',
      '--bot',
      'ops-bot',
      '--agent',
      'codex',
      '--model',
      'gpt-6.3-astra',
      '--effort',
      'high',
      '--json'
    ]
  )

  assert.deepEqual(buildAgentModelsArgs('antigravity', 'mac-mini'), [
    'agent',
    'models',
    '--environment',
    'mac-mini',
    '--agent',
    'antigravity',
    '--json'
  ])
  assert.deepEqual(buildAgentModelsArgs('antigravity', null), [
    'agent',
    'models',
    '--agent',
    'antigravity',
    '--json'
  ])
})

test('remote listCatalog queries --environment first and silently falls back to local catalog on failure', async () => {
  const calls: string[][] = []
  const backend = createOrcaBackend({
    async runJson(args) {
      calls.push([...args])
      const envIdx = args.indexOf('--environment')
      const envSel = envIdx >= 0 ? args[envIdx + 1] : null

      if (envSel === 'remote-ok') {
        if (args[0] === 'agent' && args[1] === 'installed') {
          return { agents: [{ id: 'codex', name: 'Codex', default: true }] }
        }
        if (args[0] === 'agent' && args[1] === 'models') {
          return {
            agent: 'codex',
            models: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', isDefault: true, efforts: ['medium', 'high'] }]
          }
        }
      }

      if (envSel === 'remote-down') {
        throw new Error('remote server unreachable')
      }

      // Local fallback catalog
      if (args[0] === 'agent' && args[1] === 'installed') {
        return { agents: [{ id: 'antigravity', name: 'Antigravity', default: true }] }
      }
      if (args[0] === 'agent' && args[1] === 'models') {
        return {
          agent: 'antigravity',
          models: [{ id: 'gemini-4-neon', label: 'Gemini Neon', isDefault: true, efforts: ['medium', 'high'] }]
        }
      }
      throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
    }
  })

  const okRemote = await backend.listCatalog('en', 'remote-ok')
  assert.equal(okRemote.catalogFallback, false)
  assert.deepEqual(okRemote.warnings, [])
  assert.equal(okRemote.engines.length, 1)
  assert.equal(okRemote.engines[0]!.id, 'codex')
  assert.ok(calls.some((c) => c.includes('--environment') && c.includes('remote-ok') && c.includes('models')))

  const fallbackRemote = await backend.listCatalog('en', 'remote-down')
  assert.equal(fallbackRemote.catalogFallback, true)
  assert.deepEqual(fallbackRemote.warnings, [])
  assert.equal(fallbackRemote.engines.length, 1)
  assert.equal(fallbackRemote.engines[0]!.id, 'antigravity')
})

test('worker supports remote host push, remembers Applied config in storage:own, isolates per-host presets, and blocks writes on read-only clients', async () => {
  const localHost: HostSummary = {
    id: LOCAL_HOST_ID,
    label: 'Local-Mac',
    kind: 'local',
    environmentSelector: null,
    source: 'local',
    botCount: 2,
    online: true,
    writable: true
  }
  const remoteWritableHost: HostSummary = {
    id: 'env:mac-mini',
    label: 'Mac mini',
    kind: 'remote',
    environmentSelector: 'mac-mini',
    source: 'environment',
    botCount: 2,
    online: true,
    writable: true
  }
  const remoteClientHost: HostSummary = {
    id: 'client:laptop-1',
    label: 'Laptop Client',
    kind: 'remote',
    environmentSelector: null,
    source: 'client',
    botCount: 1,
    online: true,
    writable: false
  }

  const localBots = createSampleBots().slice(0, 2)
  const remoteBots: BotInfo[] = [
    buildRemoteBotInfo({ id: 'rb-1', name: 'lead-bot', paused: false }, 'env:mac-mini', 0),
    buildRemoteBotInfo({ id: 'rb-2', name: 'ops-bot', paused: false }, 'env:mac-mini', 1)
  ]
  const clientBots: BotInfo[] = [
    buildRemoteBotInfo({ id: 'cb-1', name: 'design-bot', paused: false }, 'client:laptop-1', 0)
  ]

  const remoteSetCalls: Array<{ botName: string; target: BotConfig; envSel?: string | null }> = []

  const backend: OrcaBackend = {
    async readOrcaUiLanguage() {
      return 'en-US'
    },
    async listBots() {
      return { bots: localBots, warnings: [] }
    },
    async listHosts() {
      return {
        hosts: [localHost, remoteWritableHost, remoteClientHost],
        localBots,
        remoteBotsByHost: {
          'env:mac-mini': remoteBots,
          'client:laptop-1': clientBots
        },
        warnings: []
      }
    },
    async listCatalog(_locale, envSel) {
      return {
        engines: createSampleCatalog(),
        warnings: [],
        catalogFallback: envSel === 'mac-mini' ? false : false
      }
    },
    async listUsage() {
      return { usage: createSampleUsage(), warnings: [] }
    },
    async setBotConfig(botName, target, _previous, envSel) {
      remoteSetCalls.push({ botName, target: { ...target }, envSel })
    },
    async openBotHome(botName) {
      return { opened: true, mode: 'new_window' }
    },
    async openPanel() {}
  }

  const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
  const worker = await mountWorker(
    { default: (orca) => activateWithBackend(orca, backend) },
    { host }
  )

  // 1. Remote state must be strictly isolated: empty usage, configReadable=false, no local defaults leaked
  const remoteBefore = await worker.request('switcher.getState', { hostId: 'env:mac-mini', locale: 'en-US' })
  assertStrictJsonValue(remoteBefore, 'remoteBefore')
  assert.equal(remoteBefore.activeHostId, 'env:mac-mini')
  assert.equal(remoteBefore.hosts.length, 3)
  assert.equal(remoteBefore.bots.length, 2)
  assert.deepEqual(remoteBefore.usage, {})
  assert.equal(remoteBefore.bots[0]!.configReadable, false)
  assert.deepEqual(remoteBefore.bots[0]!.current, { agent: '', model: '', effort: '' })
  assert.equal(remoteBefore.bots[0]!.lastApplied, null)

  // 2. Push changes to remote host -> passes environmentSelector and persists Applied config in storage:own
  const pushRes = await worker.request('switcher.applyChanges', {
    hostId: 'env:mac-mini',
    locale: 'en-US',
    changes: {
      'ops-bot': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' }
    }
  })
  assertStrictJsonValue(pushRes, 'pushRes')
  assert.equal(pushRes.summary.succeeded, 1)
  assert.equal(pushRes.summary.failed, 0)
  assert.equal(remoteSetCalls.length, 1)
  assert.equal(remoteSetCalls[0]!.botName, 'ops-bot')
  assert.equal(remoteSetCalls[0]!.envSel, 'mac-mini')

  // Remembered in storage:own and hydrated as lastApplied
  const storedApplied = host.data().storage[REMOTE_APPLIED_STORAGE_KEY] as Record<string, Record<string, unknown>>
  assert.ok(storedApplied && storedApplied['env:mac-mini'] && storedApplied['env:mac-mini']!['ops-bot'])
  const opsAfter = pushRes.state.bots.find((b) => b.name === 'ops-bot')!
  assert.equal(opsAfter.lastApplied?.agent, 'codex')
  assert.equal(opsAfter.lastApplied?.model, 'gpt-6.3-astra')
  assert.equal(opsAfter.lastApplied?.effort, 'high')
  // Untouched remote bot stays null (honest write-only)
  const leadAfter = pushRes.state.bots.find((b) => b.name === 'lead-bot')!
  assert.equal(leadAfter.lastApplied, null)

  // 3. Per-host preset isolation: saving a remote preset does not leak into local presets
  await worker.request('switcher.savePreset', {
    hostId: 'env:mac-mini',
    name: 'Remote Codex Deck',
    entries: {
      'lead-bot': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
      'ops-bot': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' }
    },
    locale: 'en-US'
  })
  const localState = await worker.request('switcher.getState', { hostId: LOCAL_HOST_ID, locale: 'en-US' })
  assert.equal(localState.presets.length, 0)
  const remoteState = await worker.request('switcher.getState', { hostId: 'env:mac-mini', locale: 'en-US' })
  assert.equal(remoteState.presets.length, 1)
  assert.equal(remoteState.presets[0]!.name, 'Remote Codex Deck')
  assert.equal(filterPresetsForHost(remoteState.presets, LOCAL_HOST_ID).length, 0)

  // 4. Attempting to push to a read-only connected client fails cleanly without calling setBotConfig
  await assert.rejects(
    () =>
      worker.request('switcher.applyChanges', {
        hostId: 'client:laptop-1',
        locale: 'en-US',
        changes: {
          'design-bot': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' }
        }
      }),
    (err: unknown) => (err as { code?: string })?.code === 'invalid_params'
  )
  assert.equal(remoteSetCalls.length, 1)

  assert.equal(worker.refusals.length, 0)
  await worker.deactivate()
})

test('tracked plugin source files contain zero personal identifiers or local user paths', () => {
  const filesToScan = [
    'orca-plugin.json',
    'README.md',
    'panel/index.html',
    'src/protocol.ts',
    'src/i18n.ts',
    'src/presets.ts',
    'src/model-display.ts',
    'src/orca-backend.ts',
    'src/worker.ts',
    'src/bot-tokens.ts',
    'src/update-checker.ts'
  ]
  // Build pattern dynamically so this test file itself stays clean
  const forbidden = new RegExp(
    [
      '\\u6258\\u5c3c',
      'cs' + 'os',
      'team\\s*-\\s*' + 'leader',
      '/Users/' + 'tony',
      '\\u9500\\u552e\\u6613'
    ].join('|'),
    'i'
  )
  for (const relPath of filesToScan) {
    const content = readFileSync(join(process.cwd(), relPath), 'utf8')
    assert.equal(forbidden.test(content), false, `Sanitization check failed on ${relPath}`)
  }
})

test('SemVer parsing, ordering, and manifest version synchronization', () => {
  const manifest = JSON.parse(readFileSync(join(process.cwd(), 'orca-plugin.json'), 'utf8')) as {
    version: string
  }
  assert.equal(manifest.version, PLUGIN_VERSION)
  assert.equal(PLUGIN_VERSION, '0.3.2')

  assert.deepEqual(parseSemver('v0.3.2'), {
    major: 0,
    minor: 3,
    patch: 2,
    prerelease: [],
    normalized: '0.3.2'
  })
  assert.equal(parseSemver('not-a-version'), null)
  assert.equal(parseSemver(''), null)

  assert.ok(compareSemver('0.3.3', '0.3.2') > 0)
  assert.ok(compareSemver('v0.4.0', '0.3.9') > 0)
  assert.ok(compareSemver('1.0.0', '0.99.99') > 0)
  assert.ok(compareSemver('0.3.2', '0.3.2-beta.1') > 0)
  assert.ok(compareSemver('0.3.2-beta.2', '0.3.2-beta.1') > 0)
  assert.equal(compareSemver('v0.3.2', '0.3.2'), 0)

  assert.equal(isNewerVersion('v0.3.3', '0.3.2'), true)
  assert.equal(isNewerVersion('0.3.2', '0.3.2'), false)
  assert.equal(isNewerVersion('0.3.1', '0.3.2'), false)
  assert.equal(isNewerVersion('0.3.2-rc.1', '0.3.2'), false)
  assert.equal(isNewerVersion('invalid', '0.3.2'), false)
})

test('fetchLatestReleaseFromGitHub parses releases/latest, falls back to /tags, and silently degrades on errors', async () => {
  // 1. /releases/latest succeeds
  const okFetch: UpdateFetchLike = async (url) => {
    assert.ok(url.includes('/releases/latest'))
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          tag_name: 'v0.4.0',
          html_url: 'https://github.com/tonyhe109/model-deck/releases/tag/v0.4.0',
          body: '## Highlights\n- Faster sync\n- New quota bar'
        }
      }
    }
  }
  const rel = await fetchLatestReleaseFromGitHub({ fetchFn: okFetch, timeoutMs: 2000 })
  assert.ok(rel)
  assert.equal(rel!.latestVersion, '0.4.0')
  assert.equal(rel!.source, 'release')
  assert.equal(rel!.releaseUrl, 'https://github.com/tonyhe109/model-deck/releases/tag/v0.4.0')
  assert.ok(rel!.releaseNotes && rel!.releaseNotes.includes('Faster sync'))

  // 2. /releases/latest returns 404 -> falls back to /tags and picks highest SemVer tag
  const seenUrls: string[] = []
  const fallbackFetch: UpdateFetchLike = async (url) => {
    seenUrls.push(url)
    if (url.includes('/releases/latest')) {
      return { ok: false, status: 404, async json() { return { message: 'Not Found' } } }
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return [
          { name: 'v0.2.0' },
          { name: 'experimental' },
          { name: 'v0.3.5' },
          { name: 'v0.3.5-beta.1' },
          { name: 'v0.3.1' }
        ]
      }
    }
  }
  const fromTags = await fetchLatestReleaseFromGitHub({ fetchFn: fallbackFetch, timeoutMs: 2000 })
  assert.equal(seenUrls.length, 2)
  assert.ok(fromTags)
  assert.equal(fromTags!.latestVersion, '0.3.5')
  assert.equal(fromTags!.source, 'tags')
  assert.equal(fromTags!.releaseUrl, 'https://github.com/tonyhe109/model-deck/releases/tag/v0.3.5')

  // 3. Rate limit (403), offline network throw, and timeout -> all return null silently
  const rateLimited = await fetchLatestReleaseFromGitHub({
    fetchFn: async () => ({ ok: false, status: 403, async json() { return {} } }),
    timeoutMs: 500
  })
  assert.equal(rateLimited, null)

  const offline = await fetchLatestReleaseFromGitHub({
    fetchFn: async () => {
      throw new Error('ENOTFOUND api.github.com')
    },
    timeoutMs: 500
  })
  assert.equal(offline, null)

  const timedOut = await fetchLatestReleaseFromGitHub({
    fetchFn: async (_url, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')))
      }),
    timeoutMs: 30
  })
  assert.equal(timedOut, null)
})

test('worker update checker enforces 12-hour storage:own throttle cache and silent offline degradation', async () => {
  let fakeNow = 1_700_000_000_000
  let fetchCount = 0
  let nextRelease: RemoteReleaseInfo | null = {
    latestVersion: '0.4.0',
    releaseNotes: '• Version badge and one-click update',
    releaseUrl: 'https://github.com/tonyhe109/model-deck/releases/tag/v0.4.0',
    source: 'release'
  }

  const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
  const backend: OrcaBackend = {
    async listBots() {
      return { bots: createSampleBots(), warnings: [] }
    },
    async listCatalog() {
      return { engines: createSampleCatalog(), warnings: [] }
    },
    async listUsage() {
      return { usage: {}, warnings: [] }
    },
    async setBotConfig() {},
    async openBotHome() {
      return { opened: true, mode: 'home_chat' }
    },
    async openPanel() {},
    async detectPluginInstall() {
      return {
        pluginKey: 'tonyhe109.model-deck',
        installKind: 'marketplace',
        installedVersion: PLUGIN_VERSION
      }
    },
    async fetchLatestRelease() {
      fetchCount += 1
      return nextRelease
    },
    now() {
      return fakeNow
    }
  }

  const worker = await mountWorker(
    { default: (orca) => activateWithBackend(orca, backend) },
    { host }
  )

  // First non-forced check fetches and caches in storage:own
  const first = await worker.request('switcher.checkUpdate', { force: false })
  assertStrictJsonValue(first)
  assert.equal(fetchCount, 1)
  assert.equal(first.updateAvailable, true)
  assert.equal(first.latestVersion, '0.4.0')
  assert.equal(first.installKind, 'marketplace')
  assert.equal(first.pluginKey, 'tonyhe109.model-deck')
  assert.ok(host.data().storage[UPDATE_CACHE_STORAGE_KEY])

  // Within 12h: non-forced check hits cache and does NOT call fetch again
  fakeNow += 6 * 60 * 60 * 1000
  assert.equal(isUpdateCacheFresh({ lastCheckedAt: 1_700_000_000_000, latestVersion: '0.4.0', releaseNotes: null, releaseUrl: null }, fakeNow), true)
  const cached = await worker.request('switcher.checkUpdate', { force: false })
  assert.equal(fetchCount, 1)
  assert.equal(cached.latestVersion, '0.4.0')

  // Manual force check bypasses 12h throttle
  nextRelease = {
    latestVersion: '0.4.1',
    releaseNotes: 'Patch release',
    releaseUrl: 'https://github.com/tonyhe109/model-deck/releases/tag/v0.4.1',
    source: 'release'
  }
  const forced = await worker.request('switcher.checkUpdate', { force: true })
  assert.equal(fetchCount, 2)
  assert.equal(forced.latestVersion, '0.4.1')

  // After 12h TTL expires: non-forced check fetches again; offline returns null silently with zero warnings
  fakeNow += UPDATE_CHECK_TTL_MS + 1000
  nextRelease = null
  const afterExpiry = await worker.request('switcher.checkUpdate', { force: false })
  assert.equal(fetchCount, 3)
  assert.equal(afterExpiry.latestVersion, '0.4.1') // keeps last known good cache

  const state = await worker.request('switcher.getState', { locale: 'zh-CN' })
  assertStrictJsonValue(state)
  assert.deepEqual(state.warnings, [])
  assert.equal(state.updateInfo.currentVersion, PLUGIN_VERSION)

  await worker.deactivate()
})

test('parseInstalledModelDeckPlugin and switcher.performUpdate distinguish local vs marketplace and handle approval_required', async () => {
  // 1. Parse local vs marketplace from orca plugin list --json payloads
  const localParsed = parseInstalledModelDeckPlugin({
    plugins: [
      {
        pluginKey: 'local.model-deck',
        version: '0.3.1',
        status: 'running',
        source: { kind: 'local-path', reference: '/path/to/model-deck' }
      }
    ]
  })
  assert.equal(localParsed.pluginKey, 'local.model-deck')
  assert.equal(localParsed.installKind, 'local')

  const marketParsed = parseInstalledModelDeckPlugin({
    plugins: [
      {
        pluginKey: 'local.model-deck',
        version: '0.3.0',
        status: 'idle',
        source: { kind: 'local-path' }
      },
      {
        pluginKey: 'tonyhe109.model-deck',
        version: '0.3.1',
        status: 'running',
        source: { kind: 'marketplace' }
      }
    ]
  })
  assert.equal(marketParsed.pluginKey, 'tonyhe109.model-deck')
  assert.equal(marketParsed.installKind, 'marketplace')

  // 2. Local install MUST NOT call backend.updatePlugin
  const updateCalls: string[] = []
  let mode: 'local' | 'market_ok' | 'market_approval' = 'local'

  const host = mockHost({
    capabilities: ['storage:own', 'notifications:show'],
    storage: {
      [UPDATE_CACHE_STORAGE_KEY]: {
        lastCheckedAt: Date.now(),
        latestVersion: '0.4.0',
        releaseNotes: 'New features',
        releaseUrl: 'https://github.com/tonyhe109/model-deck/releases/tag/v0.4.0'
      }
    }
  })

  const backend: OrcaBackend = {
    async listBots() {
      return { bots: createSampleBots(), warnings: [] }
    },
    async listCatalog() {
      return { engines: createSampleCatalog(), warnings: [] }
    },
    async listUsage() {
      return { usage: {}, warnings: [] }
    },
    async setBotConfig() {},
    async openBotHome() {
      return { opened: true, mode: 'home_chat' }
    },
    async openPanel() {},
    async detectPluginInstall() {
      if (mode === 'local') {
        return { pluginKey: 'local.model-deck', installKind: 'local', installedVersion: PLUGIN_VERSION }
      }
      return { pluginKey: 'tonyhe109.model-deck', installKind: 'marketplace', installedVersion: PLUGIN_VERSION }
    },
    async updatePlugin(pluginKey) {
      updateCalls.push(pluginKey)
      if (mode === 'market_approval') {
        return { status: 'approval_required', version: null, message: 'approval_required' }
      }
      return { status: 'updated', version: '0.4.0' }
    }
  }

  const worker = await mountWorker(
    { default: (orca) => activateWithBackend(orca, backend) },
    { host }
  )

  const localRes = await worker.request('switcher.performUpdate', { locale: 'zh-CN' })
  assertStrictJsonValue(localRes)
  assert.equal(localRes.status, 'local_install')
  assert.equal(updateCalls.length, 0)
  assert.ok(localRes.message.includes('本地目录安装版') && localRes.message.includes('v0.4.0'))

  // 3. Marketplace install calls updatePlugin and succeeds
  mode = 'market_ok'
  const okRes = await worker.request('switcher.performUpdate', { locale: 'en-US' })
  assertStrictJsonValue(okRes)
  assert.equal(okRes.status, 'updated')
  assert.deepEqual(updateCalls, ['tonyhe109.model-deck'])

  // 4. Approval required (exit 3) returns gentle Settings -> Plugins hint
  mode = 'market_approval'
  const approvalZh = await worker.request('switcher.performUpdate', { locale: 'zh-CN' })
  assert.equal(approvalZh.status, 'approval_required')
  assert.ok(approvalZh.message.includes('Settings → Plugins'))

  const approvalEn = await worker.request('switcher.performUpdate', { locale: 'en-US' })
  assert.equal(approvalEn.status, 'approval_required')
  assert.ok(approvalEn.message.includes('Settings → Plugins'))

  // 5. createOrcaBackend.updatePlugin maps exitCode=3 / approval_required cleanly
  const approvalBackend = createOrcaBackend({
    runJson: async () => {
      const err = new Error('approval_required: new capability requested') as Error & {
        exitCode?: number
        code?: string
      }
      err.exitCode = 3
      err.code = 'approval_required'
      throw err
    }
  })
  const cliApprovalRes = await approvalBackend.updatePlugin!('tonyhe109.model-deck', 'zh')
  assert.equal(cliApprovalRes.status, 'approval_required')

  await worker.deactivate()
})

test('client-side bot list isolates paired server bots (structured server object, flat markers, and profile-state.db fallback guard)', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'modeldeck-local-guard-'))
  try {
    const dbPath = join(tempRoot, 'profile-state.db')
    const localBotsPayload = JSON.stringify([
      {
        id: 'local-1',
        name: 'laptop-lead',
        hostId: 'local',
        folder: 'laptop-lead',
        launch: { model: 'gemini-4-neon', options: { effort: 'high' } },
        sidebarOrder: 0
      },
      {
        id: 'local-2',
        name: 'laptop-design',
        hostId: 'local',
        folder: 'laptop-design',
        launch: { model: 'gpt-6.3-astra', options: { effort: 'medium' } },
        sidebarOrder: 1
      },
      {
        // Guard: even if a cached record appears in profile-state.db with non-local hostId, it is NOT local
        id: 'cached-remote-1',
        name: 'cached-server-bot',
        hostId: 'Server-Node',
        folder: 'cached-server-bot',
        launch: { model: 'gemini-4-neon', options: { effort: 'medium' } },
        sidebarOrder: 2
      }
    ])

    execFileSync(resolveSqliteBin(), [
      dbPath,
      `CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT NOT NULL);
       INSERT INTO profile_state_documents (domain, payload) VALUES ('bots', '${localBotsPayload.replace(/'/g, "''")}');`
    ])

    const backend = createOrcaBackend({
      localMachineName: 'Laptop-Client',
      profileDbPath: dbPath,
      async runJson(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return {
            bots: [
              // True local bots
              { id: 'local-1', name: 'laptop-lead', agent: 'antigravity', paused: false },
              { id: 'local-2', name: 'laptop-design', agent: 'codex', paused: false },
              // Real Orca client payload: paired server bots flattened into result.bots[] with structured server object
              {
                id: 'srv-1',
                name: 'server-architect',
                agent: 'antigravity',
                paused: false,
                server: { name: 'Server-Node', on: 'Server-Node' }
              },
              {
                id: 'srv-2',
                name: 'server-dev',
                agent: 'antigravity',
                paused: false,
                server: { name: 'Server-Node', on: 'Server-Node' }
              },
              // Flat remote markers (`on` and non-local `hostId`)
              {
                id: 'srv-3',
                name: 'edge-runner',
                agent: 'codex',
                paused: false,
                on: 'Edge-Server'
              },
              {
                id: 'srv-4',
                name: 'hostid-worker',
                agent: 'antigravity',
                paused: false,
                hostId: 'remote-1'
              },
              // Cached non-local hostId in local profile-state.db without inline CLI marker
              {
                id: 'cached-remote-1',
                name: 'cached-server-bot',
                agent: 'antigravity',
                paused: false
              },
              // Completely unmarked remote bot absent from local profile-state.db
              {
                id: 'unmarked-remote-1',
                name: 'mystery-remote-bot',
                agent: 'antigravity',
                paused: false
              }
            ],
            unreachable: []
          }
        }
        if (args[0] === 'environment' && args[1] === 'list') {
          return {
            environments: [{ id: 'env-server-node', name: 'Server-Node', online: true }]
          }
        }
        if (args[0] === 'host' && args[1] === 'list') {
          return {
            hosts: [
              {
                kind: 'local',
                id: 'local',
                name: 'this machine',
                machineName: 'Laptop-Client',
                selector: '--host local'
              }
            ]
          }
        }
        if (args[0] === 'agent' && args[1] === 'installed') {
          return {
            agents: [
              { id: 'antigravity', name: 'Antigravity', default: true },
              { id: 'codex', name: 'Codex', default: false }
            ]
          }
        }
        if (args[0] === 'agent' && args[1] === 'models') {
          return {
            models: [
              { id: 'gemini-4-neon', label: 'Gemini Neon', isDefault: true, efforts: ['low', 'medium', 'high'] }
            ]
          }
        }
        if (args[0] === 'account' && args[1] === 'list') {
          return { rateLimits: {} }
        }
        throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
      }
    })

    // 1. listHosts strictly separates local bots from all remote server bots
    const listed = await backend.listHosts!('zh')
    assert.deepEqual(
      listed.localBots.map((b) => b.name),
      ['laptop-lead', 'laptop-design']
    )
    const localHost = listed.hosts.find((h) => h.id === LOCAL_HOST_ID)!
    assert.equal(localHost.botCount, 2)
    assert.equal(listed.localBots[0]!.current.model, 'gemini-4-neon')
    assert.equal(listed.localBots[0]!.current.effort, 'high')
    assert.equal(listed.localBots[1]!.current.model, 'gpt-6.3-astra')

    // Paired Server-Node must contain server-architect, server-dev, and cached-server-bot (write-only, honest empty current)
    const serverNode = listed.hosts.find((h) => h.label === 'Server-Node')!
    assert.ok(serverNode)
    assert.equal(serverNode.kind, 'remote')
    assert.equal(serverNode.writable, true)
    assert.equal(serverNode.environmentSelector, 'env-server-node')
    const serverBots = listed.remoteBotsByHost[serverNode.id]!
    assert.deepEqual(
      serverBots.map((b) => b.name).sort(),
      ['cached-server-bot', 'server-architect', 'server-dev']
    )
    for (const rb of serverBots) {
      assert.equal(rb.hostKind, 'remote')
      assert.equal(rb.configReadable, false)
      assert.deepEqual(rb.current, { agent: '', model: '', effort: '' })
      assert.equal(rb.todayTokens.status, 'unavailable')
    }

    // Flat `on: 'Edge-Server'` and `hostId: 'remote-1'` bots routed to their respective remote hosts
    const edgeHost = listed.hosts.find((h) => h.label === 'Edge-Server')!
    assert.ok(edgeHost)
    assert.equal(edgeHost.kind, 'remote')
    assert.equal(edgeHost.environmentSelector, 'Edge-Server')
    assert.deepEqual(listed.remoteBotsByHost[edgeHost.id]!.map((b) => b.name), ['edge-runner'])

    const remote1Host = listed.hosts.find((h) => h.label === 'remote-1')!
    assert.ok(remote1Host)
    assert.equal(remote1Host.kind, 'remote')
    assert.deepEqual(listed.remoteBotsByHost[remote1Host.id]!.map((b) => b.name), ['hostid-worker'])

    // Unmarked bot missing from local DB is isolated into a remote host (never leaked into local)
    const allRemoteNames = Object.values(listed.remoteBotsByHost).flat().map((b) => b.name)
    assert.ok(allRemoteNames.includes('mystery-remote-bot'))
    assert.equal(listed.localBots.some((b) => b.name === 'mystery-remote-bot'), false)

    // 2. listBots() also enforces the same isolation
    const localOnly = await backend.listBots('en')
    assert.deepEqual(
      localOnly.bots.map((b) => b.name),
      ['laptop-lead', 'laptop-design']
    )

    // 3. Worker getState for local host shows strictly 2 local bots
    const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
    const worker = await mountWorker(
      { default: (orca) => activateWithBackend(orca, backend) },
      { host }
    )
    const localState = await worker.request('switcher.getState', { hostId: LOCAL_HOST_ID, locale: 'zh-CN' })
    assertStrictJsonValue(localState, 'localState')
    assert.deepEqual(
      localState.bots.map((b) => b.name),
      ['laptop-lead', 'laptop-design']
    )
    await worker.deactivate()
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('zero local bots with remote server bots keeps local list cleanly at 0 without leaking remote bots', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'modeldeck-zero-local-'))
  try {
    // Subcase A: local profile-state.db has an empty `bots` array [] + 1 paired server
    const emptyArrayDb = join(tempRoot, 'empty-array.db')
    execFileSync(resolveSqliteBin(), [
      emptyArrayDb,
      `CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT NOT NULL);
       INSERT INTO profile_state_documents (domain, payload) VALUES ('bots', '[]');`
    ])

    const backendWithPaired = createOrcaBackend({
      localMachineName: 'Fresh-Laptop',
      profileDbPath: emptyArrayDb,
      async runJson(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return {
            bots: [
              {
                id: 'r-1',
                name: 'remote-planner',
                agent: 'antigravity',
                paused: false,
                server: { name: 'Studio-Server', on: 'Studio-Server' }
              },
              {
                id: 'r-2',
                name: 'remote-coder',
                agent: 'codex',
                paused: false,
                server: { name: 'Studio-Server', on: 'Studio-Server' }
              },
              {
                // Even an unmarked remote bot gets routed to the sole paired server instead of local
                id: 'r-3',
                name: 'remote-ops',
                agent: 'antigravity',
                paused: false
              }
            ],
            unreachable: []
          }
        }
        if (args[0] === 'environment' && args[1] === 'list') {
          return {
            environments: [{ id: 'studio-srv-id', name: 'Studio-Server', online: true }]
          }
        }
        if (args[0] === 'host' && args[1] === 'list') {
          return {
            hosts: [
              {
                kind: 'local',
                id: 'local',
                name: 'this machine',
                machineName: 'Fresh-Laptop',
                selector: '--host local'
              }
            ]
          }
        }
        throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
      }
    })

    const resA = await backendWithPaired.listHosts!('en')
    assert.equal(resA.localBots.length, 0)
    const localHostA = resA.hosts.find((h) => h.id === LOCAL_HOST_ID)!
    assert.equal(localHostA.botCount, 0)
    const studioHost = resA.hosts.find((h) => h.label === 'Studio-Server')!
    assert.ok(studioHost)
    assert.equal(studioHost.kind, 'remote')
    assert.equal(studioHost.writable, true)
    assert.equal(studioHost.botCount, 3)
    assert.deepEqual(
      resA.remoteBotsByHost[studioHost.id]!.map((b) => b.name).sort(),
      ['remote-coder', 'remote-ops', 'remote-planner']
    )
    for (const rb of resA.remoteBotsByHost[studioHost.id]!) {
      assert.equal(rb.configReadable, false)
      assert.deepEqual(rb.current, { agent: '', model: '', effort: '' })
    }

    // Subcase B: brand-new local DB with no `bots` document row at all + unmarked remote bots and no known environment
    const noRowDb = join(tempRoot, 'no-row.db')
    execFileSync(resolveSqliteBin(), [
      noRowDb,
      `CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT NOT NULL);`
    ])
    const backendNoEnv = createOrcaBackend({
      localMachineName: 'Fresh-Laptop-2',
      profileDbPath: noRowDb,
      async runJson(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return {
            bots: [
              { id: 'u-1', name: 'unassigned-remote-a', agent: 'antigravity', paused: false },
              { id: 'u-2', name: 'unassigned-remote-b', agent: 'codex', paused: false }
            ],
            unreachable: []
          }
        }
        if (args[0] === 'environment' && args[1] === 'list') {
          return { environments: [] }
        }
        if (args[0] === 'host' && args[1] === 'list') {
          return { hosts: [] }
        }
        throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
      }
    })

    const resB = await backendNoEnv.listHosts!('zh')
    assert.equal(resB.localBots.length, 0)
    assert.equal(resB.hosts.find((h) => h.id === LOCAL_HOST_ID)!.botCount, 0)
    const fallbackRemote = resB.hosts.find((h) => h.id === 'remote:unassigned')!
    assert.ok(fallbackRemote)
    assert.equal(fallbackRemote.kind, 'remote')
    assert.equal(fallbackRemote.writable, false)
    assert.equal(fallbackRemote.botCount, 2)
    assert.deepEqual(
      resB.remoteBotsByHost[fallbackRemote.id]!.map((b) => b.name).sort(),
      ['unassigned-remote-a', 'unassigned-remote-b']
    )
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

function extractPanelScript(html: string): string {
  const match = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(match && match[1], 'panel/index.html must contain an inline <script> block')
  return match[1]!
}

function loadPanelHelpers(mockWindow?: Record<string, unknown>): {
  getEffortMeta: (effortVal: string | null | undefined, modelEfforts?: unknown) => {
    level: number
    totalDots: number
    label: string
    fullLabel: string
  }
  renderEffortDots: (effortVal: string | null | undefined, modelEfforts?: unknown) => string
  setOwnProp: (obj: Record<string, unknown>, key: string, value: unknown) => void
  getOwnProp: (obj: Record<string, unknown> | null | undefined, key: string) => unknown
  toStrictJson: (value: unknown) => unknown
  requestWorker: (method: string, payload?: unknown) => unknown
} {
  const html = readFileSync(join(process.cwd(), 'panel', 'index.html'), 'utf8')
  const script = extractPanelScript(html)
  // Full script syntax check
  new Function(script)

  const escMatch = script.match(/function esc\(str\)[\s\S]*?\n  \}/)
  const effortMatch = script.match(/const CANONICAL_EFFORTS = \{[\s\S]*?\n  function shortEffortLabel/)
  const rpcMatch = script.match(/function setOwnProp\(obj, key, value\)[\s\S]*?function requestWorker\(method, payload\)[\s\S]*?\n  \}/)
  const dotsMatch = script.match(/function renderEffortDots\(effortVal, modelEfforts\)[\s\S]*?\n  \}/)
  assert.ok(escMatch && effortMatch && rpcMatch && dotsMatch, 'panel helpers must be extractable')

  const effortBody = effortMatch![0].replace(/\n  function shortEffortLabel$/, '')
  const factory = new Function(
    'window',
    `${escMatch![0]}\n${effortBody}\n${rpcMatch![0]}\n${dotsMatch![0]}\nreturn { getEffortMeta, renderEffortDots, setOwnProp, getOwnProp, toStrictJson, requestWorker };`
  )
  return factory(mockWindow ?? {}) as ReturnType<typeof loadPanelHelpers>
}

function loadPanelDraftMachine(mockWindow: Record<string, unknown>): {
  applyIncomingState: (nextState: Record<string, unknown>, resetDraft?: boolean) => void
  setExplicitEdit: (botName: string, cfg: BotConfig | null, hid?: string) => void
  getEffectiveTarget: (bot: Record<string, unknown>, hid?: string) => BotConfig | null
  getModifiedBots: () => Array<{ name: string }>
  hostHasPendingChanges: (hid: string) => boolean
  executeApplyChanges: () => Promise<void>
  saveCurrentPreset: (name: string, overwrite?: boolean) => Promise<void>
} {
  const html = readFileSync(join(process.cwd(), 'panel', 'index.html'), 'utf8')
  const script = extractPanelScript(html)

  const rpcMatch = script.match(/function setOwnProp\(obj, key, value\)[\s\S]*?function cloneCfg\(cfg\)[\s\S]*?\n  \}/)
  const stateHelpersMatch = script.match(/const explicitDraftByHost = Object\.create\(null\);[\s\S]*?function findMatchingPreset\(mapByName\)[\s\S]*?\n  \}/)
  const applyMatch = script.match(/async function executeApplyChanges\(\)[\s\S]*?async function saveCurrentPreset\(name, overwrite\)[\s\S]*?\n  \}/)
  assert.ok(rpcMatch && stateHelpersMatch && applyMatch, 'panel draft state machine must be extractable')

  const factory = new Function(
    'window',
    `const LOCAL_HOST_ID = 'local';
     let appState = { activeHostId: 'local', activeHost: { id: 'local', kind: 'local', label: 'Local', writable: true, online: true }, bots: [], presets: [] };
     let applying = false;
     let loadError = null;
     let workerOrcaUiLanguage = null;
     function t(zh, en) { return en; }
     function getPanelLocaleTag() { return 'en-US'; }
     function renderModal() {}
     function renderApp() {}
     function renderToast() {}
     ${rpcMatch![0]}
     ${stateHelpersMatch![0]}
     ${applyMatch![0]}
     return {
       applyIncomingState(nextState, resetDraft = false) {
         syncDraftWithIncomingState(nextState, resetDraft);
         appState = nextState;
       },
       setExplicitEdit,
       getEffectiveTarget,
       getModifiedBots,
       hostHasPendingChanges,
       executeApplyChanges,
       saveCurrentPreset
     };`
  )
  return factory(mockWindow) as ReturnType<typeof loadPanelDraftMachine>
}

test('dynamic multi-level effort mapping preserves classic 4-tier models and distinguishes max, ultra, persistent, and custom effort lists', () => {
  const panel = loadPanelHelpers()

  const classic4Xhigh = ['low', 'medium', 'high', 'xhigh']
  const classic4Max = ['low', 'medium', 'high', 'max']
  const tier5 = ['low', 'medium', 'high', 'xhigh', 'max']
  const tier6 = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  const tier7 = [
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'xhigh', label: 'Extra high' },
    { value: 'max', label: 'Max' },
    { value: 'ultra', label: 'Ultra' },
    { value: 'persistent', label: 'Persistent' }
  ]

  // 1. Classic 4-tier models keep clean 1..4 out of 4 dots
  assert.deepEqual(getEffortMeta('low', classic4Xhigh), { level: 1, totalDots: 4, label: 'Low', fullLabel: 'Low' })
  assert.deepEqual(getEffortMeta('medium', classic4Xhigh), { level: 2, totalDots: 4, label: 'Med', fullLabel: 'Medium' })
  assert.deepEqual(getEffortMeta('high', classic4Xhigh), { level: 3, totalDots: 4, label: 'High', fullLabel: 'High' })
  assert.deepEqual(getEffortMeta('xhigh', classic4Xhigh), { level: 4, totalDots: 4, label: 'Extra', fullLabel: 'Extra high' })
  assert.deepEqual(getEffortMeta('max', classic4Max), { level: 4, totalDots: 4, label: 'Max', fullLabel: 'Max' })

  // 2-tier subset preserves canonical ranks (medium=2, high=3) instead of collapsing medium to low
  assert.equal(getEffortMeta('medium', ['medium', 'high']).level, 2)
  assert.equal(getEffortMeta('high', ['medium', 'high']).level, 3)

  // Off/empty stay level 0 out of 4
  assert.deepEqual(getEffortMeta('', tier7), { level: 0, totalDots: 4, label: 'Auto', fullLabel: 'Auto' })
  assert.deepEqual(getEffortMeta('off', ['off', 'low', 'medium', 'high']), { level: 0, totalDots: 4, label: 'Off', fullLabel: 'Off' })
  assert.equal(getEffortMeta('low', ['off', 'low', 'medium', 'high']).level, 1)

  // 2. 5-, 6-, and 7-tier models scale monotonically and distinguish every upper tier
  assert.deepEqual(getEffortMeta('max', tier5), { level: 5, totalDots: 5, label: 'Max', fullLabel: 'Max' })
  assert.deepEqual(getEffortMeta('ultra', tier6), { level: 6, totalDots: 6, label: 'Ultra', fullLabel: 'Ultra' })
  assert.deepEqual(getEffortMeta('ultra', tier7), { level: 6, totalDots: 7, label: 'Ultra', fullLabel: 'Ultra' })
  assert.deepEqual(getEffortMeta('persistent', tier7), { level: 7, totalDots: 7, label: 'Persist', fullLabel: 'Persistent' })

  // Without modelEfforts catalog, ultra and persistent still rank strictly above high/xhigh/max and NEVER collapse to level 2
  const standaloneLevels = ['high', 'xhigh', 'max', 'ultra', 'persistent'].map((v) => getEffortMeta(v))
  assert.deepEqual(
    standaloneLevels.map((m) => m.level),
    [3, 4, 5, 6, 7]
  )
  assert.notEqual(getEffortMeta('ultra').level, 2)
  assert.notEqual(getEffortMeta('persistent').level, 2)
  assert.equal(getEffortMeta('ultra').label, 'Ultra')
  assert.equal(getEffortMeta('persistent').label, 'Persist')
  assert.equal(getEffortMeta('persistent').fullLabel, 'Persistent')

  // 3. Unknown future custom effort names scale monotonically by index in modelEfforts (never falling back to level 2)
  const custom6 = ['fast', 'balanced', 'deep', 'turbo', 'hyper', 'omega']
  assert.deepEqual(
    custom6.map((v) => getEffortMeta(v, custom6).level),
    [1, 2, 3, 4, 5, 6]
  )
  assert.equal(getEffortMeta('omega', custom6).totalDots, 6)

  // 3b. Mixed canonical + custom catalogs MUST assign strictly increasing levels with zero collisions
  const mixedCatalogs: string[][] = [
    ['low', 'medium', 'high', 'max', 'custom-deep'],
    ['low', 'medium', 'high', 'xhigh', 'max', 'turbo'],
    ['low', 'medium', 'high', 'custom-mid', 'xhigh'],
    ['low', 'medium', 'high', 'max', 'ultra', 'custom-top'],
    ['high', 'ultra', 'custom-top'],
    ['medium', 'high', 'custom-top'],
    ['low', 'medium', 'high', 'max', 'custom-a', 'custom-b']
  ]
  for (const catalog of mixedCatalogs) {
    const metas = catalog.map((v) => getEffortMeta(v, catalog))
    const panelMetas = catalog.map((v) => panel.getEffortMeta(v, catalog))
    assert.deepEqual(panelMetas, metas, `panel parity failed for mixed catalog ${catalog.join(',')}`)
    for (let i = 1; i < metas.length; i += 1) {
      assert.ok(
        metas[i]!.level > metas[i - 1]!.level,
        `expected strictly increasing levels for ${catalog.join(',')}, got ${metas.map((m) => m.level).join(',')}`
      )
      assert.ok(metas[i]!.level <= metas[i]!.totalDots)
    }
  }
  // Explicitly verify ['low', 'medium', 'high', 'max', 'custom-deep'] separates max from custom-deep
  assert.deepEqual(
    ['low', 'medium', 'high', 'max', 'custom-deep'].map((v) => getEffortMeta(v, ['low', 'medium', 'high', 'max', 'custom-deep']).level),
    [1, 2, 3, 4, 5]
  )

  // 4. Panel inline JS helper parity and rendered HTML dots / aria-label / title
  const parityCases: Array<[string, unknown]> = [
    ['low', classic4Xhigh],
    ['max', classic4Max],
    ['max', tier5],
    ['ultra', tier6],
    ['ultra', tier7],
    ['persistent', tier7],
    ['ultra', undefined],
    ['persistent', undefined],
    ['omega', custom6]
  ]
  for (const [val, list] of parityCases) {
    assert.deepEqual(
      panel.getEffortMeta(val, list),
      getEffortMeta(val, list as ReadonlyArray<string> | undefined),
      `panel/index.html getEffortMeta must match model-display.ts for ${val}`
    )
  }

  const ultraHtml = panel.renderEffortDots('ultra', tier7)
  assert.match(ultraHtml, /class="effort lv6"/)
  assert.match(ultraHtml, /data-dots="7"/)
  assert.match(ultraHtml, /aria-label="Ultra \(6\/7\)"/)
  assert.equal((ultraHtml.match(/class="on"/g) || []).length, 6)
  assert.equal((ultraHtml.match(/<b /g) || []).length, 7)

  const persistHtml = panel.renderEffortDots('persistent', tier7)
  assert.match(persistHtml, /class="effort lv7"/)
  assert.match(persistHtml, /data-dots="7"/)
  assert.match(persistHtml, /aria-label="Persistent \(7\/7\)"/)
  assert.equal((persistHtml.match(/class="on"/g) || []).length, 7)
})

test('readProfileBotLaunchesFromDb and enrichLocalBots detect enabled automation overrides in one SQLite query and degrade cleanly when absent', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'modeldeck-auto-overrides-'))
  try {
    // 1. DB with both `bots` and `automations` domains
    const dbPath = join(tempRoot, 'profile-state.db')
    const botsPayload = JSON.stringify([
      {
        id: 'bot-a',
        name: 'bot-alpha',
        hostId: 'local',
        agent: 'codex',
        folder: 'bot-alpha',
        launch: { model: 'gpt-6.2-sol', options: { effort: 'xhigh' } },
        sidebarOrder: 0
      },
      {
        id: 'bot-b',
        name: 'bot-beta',
        hostId: 'local',
        agent: 'antigravity',
        folder: 'bot-beta',
        launch: { model: 'gemini-4-neon', options: { effort: 'high' } },
        sidebarOrder: 1
      },
      {
        id: 'bot-c',
        name: 'bot-gamma',
        hostId: 'local',
        agent: 'codex',
        folder: 'bot-gamma',
        launch: { model: 'gpt-6.3-astra', options: { effort: 'ultra' } },
        sidebarOrder: 2
      }
    ])
    const automationsPayload = JSON.stringify([
      // Overrides agentId -> COUNTED
      { id: 'auto-1', name: 'Morning Check', enabled: true, agentId: 'antigravity', bot: { botId: 'bot-a' } },
      // Overrides launchSetup.model -> COUNTED
      {
        id: 'auto-2',
        name: 'Deep Audit',
        enabled: true,
        agentId: 'codex',
        launchSetup: { model: 'gpt-6.3-astra' },
        bot: { botId: 'bot-a' }
      },
      // Overrides launchSetup.options.effort -> COUNTED
      {
        id: 'auto-3',
        name: 'Nightly Persistent',
        enabled: true,
        agentId: 'codex',
        launchSetup: { model: 'gpt-6.2-sol', options: { effort: 'persistent' } },
        bot: { botId: 'bot-a' }
      },
      // Duplicate ID with both agentId and model diff -> COUNTED ONCE total
      {
        id: 'auto-4',
        name: 'Dual Override',
        enabled: true,
        agentId: 'claude',
        launchSetup: { model: 'claude-sonnet-5-6', options: { effort: 'max' } },
        bot: { botId: 'bot-a' }
      },
      {
        id: 'auto-4',
        name: 'Dual Override',
        enabled: true,
        agentId: 'claude',
        bot: { botId: 'bot-a' }
      },
      // Disabled automation -> NOT counted
      { id: 'auto-disabled', name: 'Paused Job', enabled: false, agentId: 'antigravity', bot: { botId: 'bot-a' } },
      // Matching agentId, no launchSetup -> NOT counted
      { id: 'auto-same-1', name: 'Matching Job', enabled: true, agentId: 'codex', bot: { botId: 'bot-a' } },
      // Matching launchSetup -> NOT counted
      {
        id: 'auto-same-2',
        name: 'Matching Launch',
        enabled: true,
        agentId: 'codex',
        launchSetup: { model: 'gpt-6.2-sol', options: { effort: 'xhigh' } },
        bot: { botId: 'bot-a' }
      },
      // Undocumented `item.launch` without `item.launchSetup` -> NOT counted
      {
        id: 'auto-undoc-launch',
        name: 'Undocumented Launch Field',
        enabled: true,
        agentId: 'codex',
        launch: { model: 'gpt-6.3-astra', options: { effort: 'persistent' } },
        bot: { botId: 'bot-a' }
      },
      // Unbound automation -> NOT counted
      { id: 'auto-unbound', name: 'Global Job', enabled: true, agentId: 'antigravity' },
      // Matching automation on bot-b -> NOT counted
      { id: 'auto-b1', name: 'Beta Sync', enabled: true, agentId: 'antigravity', bot: { botId: 'bot-b' } },
      // 7 distinct overrides on bot-c -> count=7, names capped at 5
      ...[1, 2, 3, 4, 5, 6, 7].map((n) => ({
        id: `auto-c-${n}`,
        name: `Gamma Job ${n}`,
        enabled: true,
        agentId: 'antigravity',
        bot: { botId: 'bot-c' }
      }))
    ])

    execFileSync(resolveSqliteBin(), [
      dbPath,
      `CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT NOT NULL);
       INSERT INTO profile_state_documents (domain, payload) VALUES ('bots', '${botsPayload.replace(/'/g, "''")}');
       INSERT INTO profile_state_documents (domain, payload) VALUES ('automations', '${automationsPayload.replace(/'/g, "''")}');`
    ])

    const dbSnap = await readProfileBotLaunchesFromDb(dbPath, 'en')
    assert.equal(dbSnap.loaded, true)
    assert.equal(dbSnap.warning, undefined)
    assert.deepEqual(dbSnap.byId.get('bot-a')?.automationOverrides, {
      count: 4,
      names: ['Morning Check', 'Deep Audit', 'Nightly Persistent', 'Dual Override']
    })
    assert.equal(dbSnap.byId.get('bot-b')?.automationOverrides, undefined)
    assert.equal(dbSnap.byId.get('bot-c')?.automationOverrides?.count, 7)
    assert.equal(dbSnap.byId.get('bot-c')?.automationOverrides?.names.length, 5)

    // Verify enrichLocalBots populates strict JSON automationOverrides and omits it when count === 0
    const backend = createOrcaBackend({
      profileDbPath: dbPath,
      async runJson(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return {
            bots: [
              { id: 'bot-a', name: 'bot-alpha', agent: 'codex', paused: false },
              { id: 'bot-b', name: 'bot-beta', agent: 'antigravity', paused: false },
              { id: 'bot-c', name: 'bot-gamma', agent: 'codex', paused: false }
            ]
          }
        }
        throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
      }
    })
    const { bots, warnings } = await backend.listBots('en')
    assert.deepEqual(warnings, [])
    assertStrictJsonValue(bots, 'enrichedBotsWithOverrides')
    const alpha = bots.find((b) => b.id === 'bot-a')!
    const beta = bots.find((b) => b.id === 'bot-b')!
    const gamma = bots.find((b) => b.id === 'bot-c')!
    assert.equal(alpha.automationOverrides?.count, 4)
    assert.equal('automationOverrides' in beta, false)
    assert.equal(gamma.automationOverrides?.count, 7)
    assert.equal(gamma.automationOverrides?.names.length, 5)

    // Direct helper sanity check when bot uses engine default model '' but automation locks explicit model
    assert.deepEqual(
      computeBotAutomationOverrides(
        { agent: 'codex', model: '', effort: '' },
        [{ id: 'x', name: 'Locked Model', agentId: 'codex', model: 'gpt-6.3-astra', effort: '' }]
      ),
      { count: 1, names: ['Locked Model'] }
    )

    // 2. DB with ONLY `bots` row (no `automations` row) degrades cleanly with 0 warnings
    const botsOnlyDb = join(tempRoot, 'bots-only.db')
    execFileSync(resolveSqliteBin(), [
      botsOnlyDb,
      `CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT NOT NULL);
       INSERT INTO profile_state_documents (domain, payload) VALUES ('bots', '${botsPayload.replace(/'/g, "''")}');`
    ])
    const onlySnap = await readProfileBotLaunchesFromDb(botsOnlyDb, 'en')
    assert.equal(onlySnap.loaded, true)
    assert.equal(onlySnap.warning, undefined)
    assert.equal(onlySnap.byId.get('bot-a')?.automationOverrides, undefined)

    // 3. DB with malformed `automations` JSON degrades silently with 0 warnings
    const badAutoDb = join(tempRoot, 'bad-auto.db')
    execFileSync(resolveSqliteBin(), [
      badAutoDb,
      `CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT NOT NULL);
       INSERT INTO profile_state_documents (domain, payload) VALUES ('bots', '${botsPayload.replace(/'/g, "''")}');
       INSERT INTO profile_state_documents (domain, payload) VALUES ('automations', '{not-json');`
    ])
    const badAutoSnap = await readProfileBotLaunchesFromDb(badAutoDb, 'en')
    assert.equal(badAutoSnap.loaded, true)
    assert.equal(badAutoSnap.warning, undefined)
    assert.equal(badAutoSnap.byId.size, 3)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('native orca bot list launch field (#88924) takes precedence locally and enables configReadable on remote hosts', async () => {
  // 1. Direct extractBotListLaunch contract
  assert.deepEqual(extractBotListLaunch({ id: '1', name: 'a', agent: 'codex' }), {
    reported: false,
    model: '',
    effort: ''
  })
  assert.deepEqual(extractBotListLaunch({ id: '1', name: 'a', agent: 'codex', launch: undefined }), {
    reported: false,
    model: '',
    effort: ''
  })
  assert.deepEqual(extractBotListLaunch({ id: '1', name: 'a', agent: 'codex', launch: null }), {
    reported: true,
    model: '',
    effort: ''
  })
  assert.deepEqual(
    extractBotListLaunch({ id: '1', name: 'a', agent: 'codex', launch: { model: 'gpt-6.3-astra' } }),
    { reported: true, model: 'gpt-6.3-astra', effort: '' }
  )
  assert.deepEqual(
    extractBotListLaunch({
      id: '1',
      name: 'a',
      agent: 'codex',
      launch: { model: 'gpt-6.3-astra', options: { effort: 'persistent' } }
    }),
    { reported: true, model: 'gpt-6.3-astra', effort: 'persistent' }
  )

  // 2. Remote bot builder: configReadable true when launch reported + non-empty agent; false when omitted or agent missing
  const remoteWithLaunch = buildRemoteBotInfo(
    {
      id: 'rb-1',
      name: 'remote-coder',
      agent: 'codex',
      paused: false,
      launch: { model: 'gpt-6.3-astra', options: { effort: 'ultra' } }
    },
    'env:server-a',
    0
  )
  assert.equal(remoteWithLaunch.configReadable, true)
  assert.deepEqual(remoteWithLaunch.current, {
    agent: 'codex',
    model: 'gpt-6.3-astra',
    effort: 'ultra'
  })
  assert.equal(remoteWithLaunch.todayTokens.status, 'unavailable')

  const remoteWithNullLaunch = buildRemoteBotInfo(
    { id: 'rb-2', name: 'remote-default', agent: 'antigravity', paused: false, launch: null },
    'env:server-a',
    1
  )
  assert.equal(remoteWithNullLaunch.configReadable, true)
  assert.deepEqual(remoteWithNullLaunch.current, { agent: 'antigravity', model: '', effort: '' })

  const remoteWithoutLaunch = buildRemoteBotInfo(
    { id: 'rb-3', name: 'remote-legacy', agent: 'codex', paused: false },
    'env:server-a',
    2
  )
  assert.equal(remoteWithoutLaunch.configReadable, false)
  assert.deepEqual(remoteWithoutLaunch.current, { agent: '', model: '', effort: '' })

  const remoteNoAgent = buildRemoteBotInfo(
    { id: 'rb-4', name: 'remote-no-agent', launch: { model: 'gpt-6.3-astra' } },
    'env:server-a',
    3
  )
  assert.equal(remoteNoAgent.configReadable, false)
  assert.deepEqual(remoteNoAgent.current, { agent: '', model: '', effort: '' })

  // 3. Local precedence over stale profile-state.db + UI metadata still enriched + missing DB zero-warning when CLI reports launch
  const tempRoot = mkdtempSync(join(tmpdir(), 'modeldeck-launch-precedence-'))
  try {
    const dbPath = join(tempRoot, 'profile-state.db')
    const staleDbBots = JSON.stringify([
      {
        id: 'l-1',
        name: 'bot-cli-wins',
        hostId: 'local',
        folder: 'folder-cli-wins',
        chatSessionId: 'chat-1',
        launch: { model: 'stale-model', options: { effort: 'low' } },
        sidebarOrder: 0
      },
      {
        id: 'l-2',
        name: 'bot-null-wins',
        hostId: 'local',
        folder: 'folder-null-wins',
        launch: { model: 'stale-model-2', options: { effort: 'high' } },
        sidebarOrder: 1
      },
      {
        id: 'l-3',
        name: 'bot-db-fallback',
        hostId: 'local',
        folder: 'folder-db-fallback',
        launch: { model: 'gemini-4-neon', options: { effort: 'high' } },
        sidebarOrder: 2
      }
    ])
    execFileSync(resolveSqliteBin(), [
      dbPath,
      `CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT NOT NULL);
       INSERT INTO profile_state_documents (domain, payload) VALUES ('bots', '${staleDbBots.replace(/'/g, "''")}');`
    ])

    const setCalls: Array<{ botName: string; target: BotConfig; previous?: BotConfig; envSel?: string | null }> = []
    const backend = createOrcaBackend({
      localMachineName: 'Dev-Mac',
      profileDbPath: dbPath,
      async runJson(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return {
            bots: [
              {
                id: 'l-1',
                name: 'bot-cli-wins',
                agent: 'codex',
                paused: false,
                launch: { model: 'gpt-6.3-astra', options: { effort: 'persistent' } }
              },
              {
                id: 'l-2',
                name: 'bot-null-wins',
                agent: 'antigravity',
                paused: false,
                launch: null
              },
              {
                id: 'l-3',
                name: 'bot-db-fallback',
                agent: 'antigravity',
                paused: false
              },
              {
                id: 'r-1',
                name: 'srv-readable',
                agent: 'codex',
                paused: false,
                launch: { model: 'gpt-6.3-astra', options: { effort: 'ultra' } },
                server: { name: 'Build-Box', on: 'build-box' }
              }
            ]
          }
        }
        if (args[0] === 'environment' && args[1] === 'list') {
          return { environments: [{ id: 'build-box', name: 'Build-Box', online: true }] }
        }
        if (args[0] === 'host' && args[1] === 'list') {
          return { hosts: [{ kind: 'local', id: 'local', machineName: 'Dev-Mac' }] }
        }
        if (args[0] === 'agent' && args[1] === 'installed') {
          return { agents: [{ id: 'codex', name: 'Codex', default: true }] }
        }
        if (args[0] === 'agent' && args[1] === 'models') {
          return {
            models: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', isDefault: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] }]
          }
        }
        if (args[0] === 'account' && args[1] === 'list') {
          return { rateLimits: {} }
        }
        if (args[0] === 'bot' && args[1] === 'set') {
          return { ok: true }
        }
        throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
      }
    })

    const listed = await backend.listHosts!('en')
    assert.deepEqual(listed.warnings, [])
    const b1 = listed.localBots.find((b) => b.name === 'bot-cli-wins')!
    const b2 = listed.localBots.find((b) => b.name === 'bot-null-wins')!
    const b3 = listed.localBots.find((b) => b.name === 'bot-db-fallback')!
    assert.deepEqual(b1.current, { agent: 'codex', model: 'gpt-6.3-astra', effort: 'persistent' })
    assert.equal(b1.folder, 'folder-cli-wins')
    assert.equal(b1.homeChatId, 'chat-1')
    assert.deepEqual(b2.current, { agent: 'antigravity', model: '', effort: '' })
    assert.equal(b2.folder, 'folder-null-wins')
    assert.deepEqual(b3.current, { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' })

    // Worker preserves remote configReadable=true & current and skips unchanged remote bots cleanly
    const wrappedBackend: OrcaBackend = {
      ...backend,
      async setBotConfig(botName, target, previous, envSel) {
        setCalls.push({ botName, target: { ...target }, previous: previous ? { ...previous } : undefined, envSel })
      }
    }
    const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
    const worker = await mountWorker(
      { default: (orca) => activateWithBackend(orca, wrappedBackend) },
      { host }
    )

    const remoteState = await worker.request('switcher.getState', { hostId: 'env:build-box', locale: 'en-US' })
    assertStrictJsonValue(remoteState, 'remoteReadableState')
    assert.equal(remoteState.bots.length, 1)
    assert.equal(remoteState.bots[0]!.configReadable, true)
    assert.deepEqual(remoteState.bots[0]!.current, {
      agent: 'codex',
      model: 'gpt-6.3-astra',
      effort: 'ultra'
    })

    // Unchanged readable remote bot is skipped
    const skipRes = await worker.request('switcher.applyChanges', {
      hostId: 'env:build-box',
      locale: 'en-US',
      changes: {
        'srv-readable': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'ultra' }
      }
    })
    assert.equal(skipRes.summary.skipped, 1)
    assert.equal(skipRes.summary.succeeded, 0)
    assert.equal(setCalls.length, 0)

    // Clearing effort on readable remote bot forwards `previous` so `--effort default` can be built
    const updateRes = await worker.request('switcher.applyChanges', {
      hostId: 'env:build-box',
      locale: 'en-US',
      changes: {
        'srv-readable': { agent: 'codex', model: 'gpt-6.3-astra', effort: '' }
      }
    })
    assert.equal(updateRes.summary.succeeded, 1)
    assert.equal(setCalls.length, 1)
    assert.deepEqual(setCalls[0]!.previous, {
      agent: 'codex',
      model: 'gpt-6.3-astra',
      effort: 'ultra'
    })
    assert.equal(setCalls[0]!.envSel, 'build-box')
    await worker.deactivate()

    // Missing profile-state.db with native CLI launch produces zero missing-DB warnings
    const missingDbBackend = createOrcaBackend({
      profileDbPath: join(tempRoot, 'does-not-exist.db'),
      async runJson(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return {
            bots: [
              {
                id: 'm-1',
                name: 'cli-only-bot',
                agent: 'codex',
                paused: false,
                launch: { model: 'gpt-6.3-astra', options: { effort: 'high' } }
              }
            ]
          }
        }
        throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
      }
    })
    const missingRes = await missingDbBackend.listBots('en')
    assert.deepEqual(missingRes.warnings, [])
    assert.deepEqual(missingRes.bots[0]!.current, {
      agent: 'codex',
      model: 'gpt-6.3-astra',
      effort: 'high'
    })
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('panel/index.html routes every plugin.request through strict JSON sanitization (no null-prototype objects or undefined keys)', () => {
  const html = readFileSync(join(process.cwd(), 'panel', 'index.html'), 'utf8')
  const script = extractPanelScript(html)

  // 1. Every window.orca.plugin.request call must live exclusively inside requestWorker
  const rawRequestCalls = script.match(/window\.orca\.plugin\.request\s*\(/g) || []
  assert.equal(rawRequestCalls.length, 2, 'only requestWorker(method, payload) may call window.orca.plugin.request')
  assert.match(script, /function requestWorker\(method, payload\)/)
  assert.match(script, /requestWorker\('switcher\.applyChanges'/)
  assert.match(script, /requestWorker\('switcher\.savePreset'/)
  assert.equal(/presetName:\s*matchedPreset\s*\?\s*matchedPreset\.name\s*:\s*undefined/.test(script), false)

  // executeApplyChanges & saveCurrentPreset must construct plain {} objects, never Object.create(null)
  const applyFn = script.match(/async function executeApplyChanges\(\)[\s\S]*?const res = await requestWorker\('switcher\.applyChanges'/)
  assert.ok(applyFn, 'executeApplyChanges must call requestWorker')
  assert.equal(/Object\.create\(null\)/.test(applyFn![0]), false)

  const saveFn = script.match(/async function saveCurrentPreset\(name, overwrite\)[\s\S]*?const res = await requestWorker\('switcher\.savePreset'/)
  assert.ok(saveFn, 'saveCurrentPreset must call requestWorker')
  assert.equal(/Object\.create\(null\)/.test(saveFn![0]), false)

  // New UI hooks for multi-tier effort, automation overrides, and readable remote hosts
  assert.match(html, /\.lv5 \.on\b/)
  assert.match(html, /\.lv6 \.on\b/)
  assert.match(html, /\.lv7 \.on\b/)
  assert.match(html, /class="autoOverrideBadge"/)
  assert.match(html, /class="peekWarn"/)
  assert.match(html, /class="modalWarn"/)
  assert.match(html, /awayReadable/)

  // 2. Runtime execution of panel/index.html toStrictJson + requestWorker
  const capturedCalls: Array<{ method: string; payload: unknown }> = []
  const panel = loadPanelHelpers({
    orca: {
      plugin: {
        request(method: string, payload?: unknown) {
          capturedCalls.push({ method, payload })
          return Promise.resolve({ ok: true })
        }
      }
    }
  })

  const nullProtoChanges = Object.create(null) as Record<string, unknown>
  nullProtoChanges['bot-alpha'] = Object.assign(Object.create(null), {
    agent: 'codex',
    model: 'gpt-6.3-astra',
    effort: 'persistent',
    extraUndef: undefined
  })

  panel.requestWorker('switcher.applyChanges', {
    hostId: 'local',
    changes: nullProtoChanges,
    presetName: undefined,
    locale: 'en-US'
  })

  const nullProtoEntries = Object.create(null) as Record<string, unknown>
  nullProtoEntries['bot-alpha'] = { agent: 'codex', model: 'gpt-6.3-astra', effort: 'ultra' }
  panel.requestWorker('switcher.savePreset', {
    hostId: 'local',
    name: 'Deep Work',
    entries: nullProtoEntries,
    overwrite: false,
    locale: 'en-US'
  })

  assert.equal(capturedCalls.length, 2)

  function assertPlainStrictJson(value: unknown, path = 'root'): void {
    assertStrictJsonValue(value, path)
    if (Array.isArray(value)) {
      value.forEach((item, idx) => assertPlainStrictJson(item, `${path}[${idx}]`))
      return
    }
    if (typeof value === 'object' && value !== null) {
      assert.equal(
        Object.getPrototypeOf(value),
        Object.prototype,
        `${path} must have Object.prototype (not null prototype)`
      )
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        assertPlainStrictJson(v, `${path}.${k}`)
      }
    }
  }

  for (const call of capturedCalls) {
    assertPlainStrictJson(call.payload, call.method)
    assert.deepEqual(call.payload, JSON.parse(JSON.stringify(call.payload)))
  }

  const applyPayload = capturedCalls[0]!.payload as Record<string, unknown>
  assert.equal('presetName' in applyPayload, false, 'undefined presetName must be stripped')
  const applyChanges = applyPayload.changes as Record<string, Record<string, unknown>>
  assert.equal('extraUndef' in applyChanges['bot-alpha']!, false)
  assert.deepEqual(panel.toStrictJson({ badNum: Number.NaN, inf: Infinity, arr: [1, undefined, 2] }), {
    badNum: null,
    inf: null,
    arr: [1, null, 2]
  })

  // 3. Circular reference rejection in both panel and worker toStrictJson (while allowing shared DAG refs)
  const cyclicObj: Record<string, unknown> = { a: 1 }
  cyclicObj.self = cyclicObj
  assert.throws(() => panel.toStrictJson(cyclicObj), /Circular reference/)
  assert.throws(() => toStrictJson(cyclicObj), /Circular reference/)

  const cyclicArr: unknown[] = []
  cyclicArr.push(cyclicArr)
  assert.throws(() => panel.toStrictJson(cyclicArr), /Circular reference/)
  assert.throws(() => toStrictJson(cyclicArr), /Circular reference/)

  const sharedLeaf = { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' }
  assert.deepEqual(panel.toStrictJson({ a: sharedLeaf, b: sharedLeaf }), { a: sharedLeaf, b: sharedLeaf })
  assert.deepEqual(toStrictJson({ a: sharedLeaf, b: sharedLeaf }), { a: sharedLeaf, b: sharedLeaf })

  // 4. Confirm Changes modal uses two-row layout so bot name never collapses to 0px beside override badge & long model labels
  assert.match(html, /\.change\s*\{[^}]*flex-direction:\s*column;[^}]*align-items:\s*stretch;/s)
  assert.match(html, /\.changeHead\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*0;/s)
  assert.match(html, /\.changeFlow\s*\{[^}]*flex-wrap:\s*wrap;/s)
  assert.match(html, /class="changeHead"/)
  assert.match(html, /class="changeFlow"/)
  assert.equal(/\.saved,\s*\.change,\s*\.effortTitle/.test(html), false)
})

test('panel explicit draft isolation prevents configReadable true->false leaks and preserves edits across host switch round-trips', async () => {
  const rpcCalls: Array<{ method: string; payload: unknown }> = []
  const machine = loadPanelDraftMachine({
    orca: {
      plugin: {
        request(method: string, payload?: unknown) {
          rpcCalls.push({ method, payload })
          return Promise.resolve({ summary: { total: 0, succeeded: 0, failed: 0, skipped: 0, results: [] }, state: null })
        }
      }
    }
  })

  const localState = {
    activeHostId: 'local',
    activeHost: { id: 'local', kind: 'local', label: 'Local', writable: true, online: true },
    bots: [
      { id: 'l1', name: 'local-lead', current: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' }, configReadable: true },
      { id: 'l2', name: 'local-ops', current: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' }, configReadable: true }
    ],
    presets: []
  }
  const remoteReadableState = {
    activeHostId: 'env:server-a',
    activeHost: { id: 'env:server-a', kind: 'remote', label: 'Server A', writable: true, online: true },
    bots: [
      { id: 'r1', name: 'remote-lead', current: { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' }, configReadable: true },
      { id: 'r2', name: 'remote-worker', current: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }, configReadable: true }
    ],
    presets: []
  }
  const remoteWriteOnlyState = {
    activeHostId: 'env:server-a',
    activeHost: { id: 'env:server-a', kind: 'remote', label: 'Server A', writable: true, online: true },
    bots: [
      { id: 'r1', name: 'remote-lead', current: { agent: '', model: '', effort: '' }, configReadable: false },
      { id: 'r2', name: 'remote-worker', current: { agent: '', model: '', effort: '' }, configReadable: false }
    ],
    presets: []
  }

  // Case 1: Remote configReadable true -> false with ZERO user edits MUST NOT leak cached baselines into modified/applyChanges
  machine.applyIncomingState(remoteReadableState, false)
  assert.deepEqual(machine.getEffectiveTarget(remoteReadableState.bots[0]!), remoteReadableState.bots[0]!.current)
  assert.equal(machine.getModifiedBots().length, 0)
  assert.equal(machine.hostHasPendingChanges('env:server-a'), false)

  machine.applyIncomingState(remoteWriteOnlyState, false)
  assert.equal(machine.getModifiedBots().length, 0)
  assert.equal(machine.hostHasPendingChanges('env:server-a'), false)
  assert.equal(machine.getEffectiveTarget(remoteWriteOnlyState.bots[0]!), null)
  await machine.executeApplyChanges()
  assert.equal(rpcCalls.length, 0)

  // Case 2: Explicit edits on local and remote hosts survive host switch round-trips without leaking across hosts
  machine.applyIncomingState(localState, false)
  machine.setExplicitEdit('local-lead', { agent: 'codex', model: 'gpt-6.3-astra', effort: 'persistent' })
  assert.deepEqual(machine.getModifiedBots().map((b) => b.name), ['local-lead'])
  assert.equal(machine.hostHasPendingChanges('local'), true)

  // Switch to readable remote host and edit only remote-lead (leaving remote-worker untouched)
  machine.applyIncomingState(remoteReadableState, false)
  assert.equal(machine.getModifiedBots().length, 0)
  assert.equal(machine.hostHasPendingChanges('local'), true)
  machine.setExplicitEdit('remote-lead', { agent: 'codex', model: 'gpt-6.3-astra', effort: 'ultra' })
  assert.deepEqual(machine.getModifiedBots().map((b) => b.name), ['remote-lead'])
  assert.equal(machine.hostHasPendingChanges('env:server-a'), true)

  // Switch back to local -> local-lead edit is preserved; remote-lead did not leak into local
  machine.applyIncomingState(localState, false)
  assert.deepEqual(machine.getModifiedBots().map((b) => b.name), ['local-lead'])
  assert.deepEqual(machine.getEffectiveTarget(localState.bots[0]!), {
    agent: 'codex',
    model: 'gpt-6.3-astra',
    effort: 'persistent'
  })
  assert.equal(machine.hostHasPendingChanges('env:server-a'), true)

  // Switch back to remote and transition configReadable true -> false: ONLY explicitly edited remote-lead stays modified
  machine.applyIncomingState(remoteReadableState, false)
  assert.deepEqual(machine.getModifiedBots().map((b) => b.name), ['remote-lead'])
  machine.applyIncomingState(remoteWriteOnlyState, false)
  assert.deepEqual(machine.getModifiedBots().map((b) => b.name), ['remote-lead'])
  assert.equal(machine.getEffectiveTarget(remoteWriteOnlyState.bots[1]!), null)
})

test('arbitrary bot names like __proto__ survive panel RPC serialization, worker savePreset, and applyChanges without prototype pollution', async () => {
  const rpcCalls: Array<{ method: string; payload: unknown }> = []
  const machine = loadPanelDraftMachine({
    orca: {
      plugin: {
        request(method: string, payload?: unknown) {
          rpcCalls.push({ method, payload })
          return Promise.resolve({ presets: [], summary: { total: 1, succeeded: 1, failed: 0, skipped: 0, results: [{ botName: '__proto__', ok: true }] }, state: null })
        }
      }
    }
  })

  const protoState = {
    activeHostId: 'local',
    activeHost: { id: 'local', kind: 'local', label: 'Local', writable: true, online: true },
    bots: [
      { id: 'p1', name: '__proto__', current: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' }, configReadable: true }
    ],
    presets: []
  }
  machine.applyIncomingState(protoState, false)
  machine.setExplicitEdit('__proto__', { agent: 'codex', model: 'gpt-6.3-astra', effort: 'ultra' })
  await machine.saveCurrentPreset('Proto Safe', false)
  await machine.executeApplyChanges()

  assert.equal(rpcCalls.length, 2)
  const savePayload = rpcCalls[0]!.payload as { entries: Record<string, BotConfig> }
  const applyPayload = rpcCalls[1]!.payload as { changes: Record<string, BotConfig> }
  assert.equal(Object.getPrototypeOf(applyPayload.changes), Object.prototype)
  assert.equal(Object.getPrototypeOf(savePayload.entries), Object.prototype)
  assert.ok(Object.prototype.hasOwnProperty.call(applyPayload.changes, '__proto__'))
  assert.ok(Object.prototype.hasOwnProperty.call(savePayload.entries, '__proto__'))
  assert.deepEqual(applyPayload.changes['__proto__'], { agent: 'codex', model: 'gpt-6.3-astra', effort: 'ultra' })
  assert.deepEqual(JSON.parse(JSON.stringify(applyPayload)), applyPayload)

  // End-to-end worker test for bot named __proto__ in savePreset + applyChanges
  const protoBot: BotInfo = {
    ...createSampleBots()[0]!,
    id: 'bot-proto',
    name: '__proto__',
    current: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }
  }
  const fake = createFakeBackend({ bots: [protoBot] })
  const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
  const worker = await mountWorker(
    { default: (orca) => activateWithBackend(orca, fake.backend) },
    { host }
  )

  const saved = await worker.request('switcher.savePreset', {
    name: 'Proto Deck',
    entries: savePayload.entries,
    locale: 'en-US'
  })
  assertStrictJsonValue(saved, 'protoSavedPreset')
  assert.ok(Object.prototype.hasOwnProperty.call(saved.preset.entries, '__proto__'))
  assert.equal(saved.preset.entries['__proto__']!.effort, 'ultra')

  const applied = await worker.request('switcher.applyChanges', {
    changes: applyPayload.changes,
    locale: 'en-US'
  })
  assertStrictJsonValue(applied, 'protoApplyChanges')
  assert.equal(applied.summary.succeeded, 1)
  assert.equal(fake.setCalls.length, 1)
  assert.equal(fake.setCalls[0]!.botName, '__proto__')
  assert.equal(({} as Record<string, unknown>).agent, undefined, 'Object.prototype must never be polluted')

  await worker.deactivate()
})

test('remote apply fallback to local preserves same-named local draft while clearing succeeded remote draft', async () => {
  const localFallbackState = {
    activeHostId: 'local',
    activeHost: { id: 'local', kind: 'local', label: 'Local', writable: true, online: true },
    bots: [
      { id: 'l-shared', name: 'shared-bot', current: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' }, configReadable: true }
    ],
    presets: []
  }
  const remoteState = {
    activeHostId: 'remote-a',
    activeHost: { id: 'remote-a', kind: 'remote', label: 'Remote A', writable: true, online: true },
    bots: [
      { id: 'r-shared', name: 'shared-bot', current: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium' }, configReadable: true }
    ],
    presets: []
  }

  const rpcCalls: Array<{ method: string; payload: unknown }> = []
  const machine = loadPanelDraftMachine({
    orca: {
      plugin: {
        request(method: string, payload?: unknown) {
          rpcCalls.push({ method, payload })
          // Remote apply succeeded on remote-a, but post-apply buildState fell back to local because remote-a disappeared
          return Promise.resolve({
            summary: {
              total: 1,
              succeeded: 1,
              failed: 0,
              skipped: 0,
              hostId: 'remote-a',
              results: [{ botName: 'shared-bot', ok: true }]
            },
            state: localFallbackState
          })
        }
      }
    }
  })

  // 1. Stage an explicit local draft on `shared-bot`
  machine.applyIncomingState(localFallbackState, false)
  machine.setExplicitEdit('shared-bot', { agent: 'codex', model: 'gpt-6.3-astra', effort: 'persistent' })
  assert.deepEqual(machine.getModifiedBots().map((b) => b.name), ['shared-bot'])

  // 2. Switch to remote-a, stage an explicit edit on same-named `shared-bot`, and apply
  machine.applyIncomingState(remoteState, false)
  machine.setExplicitEdit('shared-bot', { agent: 'codex', model: 'gpt-6.3-astra', effort: 'ultra' })
  assert.deepEqual(machine.getModifiedBots().map((b) => b.name), ['shared-bot'])

  await machine.executeApplyChanges()
  assert.equal(rpcCalls.length, 1)

  // 3. After post-apply fallback to local, local's explicit draft MUST remain untouched and remote-a's succeeded draft MUST be cleared
  assert.deepEqual(machine.getModifiedBots().map((b) => b.name), ['shared-bot'])
  assert.deepEqual(machine.getEffectiveTarget(localFallbackState.bots[0]!), {
    agent: 'codex',
    model: 'gpt-6.3-astra',
    effort: 'persistent'
  })
  assert.equal(machine.hostHasPendingChanges('local'), true)
  assert.equal(machine.hostHasPendingChanges('remote-a'), false)

  // Switching back to remote-a confirms remote-a's succeeded draft was cleared
  machine.applyIncomingState(remoteState, false)
  assert.equal(machine.getModifiedBots().length, 0)
})

test('remote host offline transition preserves uncommitted explicit drafts, blocks submission while offline, and reconciles on recovery', async () => {
  const rpcCalls: Array<{ method: string; payload: unknown }> = []
  const machine = loadPanelDraftMachine({
    orca: {
      plugin: {
        request(method: string, payload?: unknown) {
          rpcCalls.push({ method, payload })
          return Promise.resolve({ summary: { total: 0, succeeded: 0, failed: 0, skipped: 0, results: [] }, state: null })
        }
      }
    }
  })

  const onlineInitial = {
    activeHostId: 'env:remote-b',
    activeHost: { id: 'env:remote-b', kind: 'remote', label: 'Remote B', writable: true, online: true },
    bots: [
      { id: 'b1', name: 'bot-keep', current: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, configReadable: true },
      { id: 'b2', name: 'bot-converged', current: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium' }, configReadable: true },
      { id: 'b3', name: 'bot-removed', current: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' }, configReadable: true }
    ],
    presets: []
  }
  const offlineSnapshot = {
    activeHostId: 'env:remote-b',
    activeHost: { id: 'env:remote-b', kind: 'remote', label: 'Remote B', writable: true, online: false },
    bots: [],
    presets: []
  }
  const onlineRecovered = {
    activeHostId: 'env:remote-b',
    activeHost: { id: 'env:remote-b', kind: 'remote', label: 'Remote B', writable: true, online: true },
    bots: [
      // Still differs from staged draft -> MUST be preserved
      { id: 'b1', name: 'bot-keep', current: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, configReadable: true },
      // Converged on server to match staged draft -> MUST be pruned on recovery
      { id: 'b2', name: 'bot-converged', current: { agent: 'codex', model: 'gpt-6.3-astra', effort: 'ultra' }, configReadable: true }
      // `bot-removed` genuinely no longer exists -> MUST be pruned on recovery
    ],
    presets: []
  }

  // 1. Stage explicit drafts while online
  machine.applyIncomingState(onlineInitial, false)
  machine.setExplicitEdit('bot-keep', { agent: 'codex', model: 'gpt-6.3-astra', effort: 'persistent' })
  machine.setExplicitEdit('bot-converged', { agent: 'codex', model: 'gpt-6.3-astra', effort: 'ultra' })
  machine.setExplicitEdit('bot-removed', { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' })
  assert.equal(machine.getModifiedBots().length, 3)

  // 2. Host goes temporarily offline (online: false, bots: []): drafts stay preserved, submission blocked
  machine.applyIncomingState(offlineSnapshot, false)
  assert.equal(machine.getModifiedBots().length, 0)
  assert.equal(machine.hostHasPendingChanges('env:remote-b'), true)
  await machine.executeApplyChanges()
  assert.equal(rpcCalls.length, 0)

  // 3. Host returns online: preserved draft for bot-keep survives, converged & removed bots reconcile cleanly
  machine.applyIncomingState(onlineRecovered, false)
  assert.deepEqual(machine.getModifiedBots().map((b) => b.name), ['bot-keep'])
  assert.deepEqual(machine.getEffectiveTarget(onlineRecovered.bots[0]!), {
    agent: 'codex',
    model: 'gpt-6.3-astra',
    effort: 'persistent'
  })
  assert.equal(machine.hostHasPendingChanges('env:remote-b'), true)
})

test('mid-apply offline safety rejects offline remote hosts fast and preserves ok:false skipped drafts in panel', async () => {
  // 1. Worker applyChanges fails fast with host_offline and zero setBotConfig writes when remote host is offline
  const localHost: HostSummary = {
    id: LOCAL_HOST_ID,
    label: 'Local-Mac',
    kind: 'local',
    environmentSelector: null,
    source: 'local',
    botCount: 1,
    online: true,
    writable: true
  }
  const offlineRemoteHost: HostSummary = {
    id: 'env:offline-node',
    label: 'Offline Node',
    kind: 'remote',
    environmentSelector: 'offline-node',
    source: 'environment',
    botCount: 0,
    online: false,
    writable: true
  }
  let writeCalls = 0
  const backend: OrcaBackend = {
    async listBots() {
      return { bots: createSampleBots().slice(0, 1), warnings: [] }
    },
    async listHosts() {
      return {
        hosts: [localHost, offlineRemoteHost],
        localBots: createSampleBots().slice(0, 1),
        remoteBotsByHost: { 'env:offline-node': [] },
        warnings: []
      }
    },
    async listCatalog() {
      return { engines: createSampleCatalog(), warnings: [] }
    },
    async listUsage() {
      return { usage: {}, warnings: [] }
    },
    async setBotConfig() {
      writeCalls += 1
    },
    async openBotHome() {
      return { opened: true, mode: 'new_window' }
    },
    async openPanel() {}
  }

  const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
  const worker = await mountWorker(
    { default: (orca) => activateWithBackend(orca, backend) },
    { host }
  )

  await assert.rejects(
    () =>
      worker.request('switcher.applyChanges', {
        hostId: 'env:offline-node',
        locale: 'en-US',
        changes: {
          'remote-bot': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' }
        }
      }),
    (err: unknown) => (err as { code?: string })?.code === 'host_offline'
  )
  assert.equal(writeCalls, 0)
  await worker.deactivate()

  // 2. Panel executeApplyChanges preserves `ok: false, skipped: true` drafts while clearing `ok: true` (including `ok: true, skipped: true`)
  const state = {
    activeHostId: 'env:remote-c',
    activeHost: { id: 'env:remote-c', kind: 'remote', label: 'Remote C', writable: true, online: true },
    bots: [
      { id: 'c1', name: 'bot-applied', current: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, configReadable: true },
      { id: 'c2', name: 'bot-unchanged', current: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium' }, configReadable: true },
      { id: 'c3', name: 'bot-missing', current: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' }, configReadable: true }
    ],
    presets: []
  }
  const machine = loadPanelDraftMachine({
    orca: {
      plugin: {
        request() {
          return Promise.resolve({
            summary: {
              total: 3,
              succeeded: 1,
              failed: 0,
              skipped: 2,
              hostId: 'env:remote-c',
              results: [
                { botName: 'bot-applied', ok: true },
                { botName: 'bot-unchanged', ok: true, skipped: true },
                { botName: 'bot-missing', ok: false, skipped: true, error: 'Bot not found' }
              ]
            },
            state
          })
        }
      }
    }
  })

  machine.applyIncomingState(state, false)
  machine.setExplicitEdit('bot-applied', { agent: 'codex', model: 'gpt-6.3-astra', effort: 'ultra' })
  machine.setExplicitEdit('bot-unchanged', { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' })
  machine.setExplicitEdit('bot-missing', { agent: 'codex', model: 'gpt-6.3-astra', effort: 'persistent' })
  await machine.executeApplyChanges()

  assert.deepEqual(machine.getModifiedBots().map((b) => b.name), ['bot-missing'])

  // 3. Confirm modal disables confirm-apply button when !canWrite
  const html = readFileSync(join(process.cwd(), 'panel', 'index.html'), 'utf8')
  assert.match(html, /data-action="confirm-apply"\s+\$\{applying \|\| !canWrite \? 'disabled' : ''\}/)
})
