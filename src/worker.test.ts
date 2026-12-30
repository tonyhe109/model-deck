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
import {
  extractOneLineSoulSummary,
  formatCompactTokens,
  HOVER_CARD_CLOSE_DELAY_MS,
  HOVER_CARD_OPEN_DELAY_MS,
  stripModelBrandPrefix
} from './model-display.ts'
import {
  buildBotSetArgs,
  loadBotAvatar,
  normalizeModelCatalog,
  parseAccountListUsage,
  parseSoulMarkdown,
  readBotSoul,
  resolveOrcaAppDataDir,
  resolveOrcaBin,
  resolveSqliteBin,
  type OrcaBackend
} from './orca-backend.ts'
import {
  BUILTIN_PRESET_IDS,
  KNOWN_BOT_TAGS,
  PRESETS_STORAGE_KEY,
  createBuiltinPresets
} from './presets.ts'
import type { BotConfig, BotInfo, EngineCatalogEntry, EngineUsage } from './protocol.ts'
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

function createSampleBots(overrides?: Partial<Record<string, BotConfig>>): BotInfo[] {
  const gemini = createBuiltinPresets().find((p) => p.id === BUILTIN_PRESET_IDS.GEMINI)!
  return Object.entries(gemini.entries).map(([name, cfg], idx) => ({
    id: `bot-${idx + 1}`,
    name,
    tag: KNOWN_BOT_TAGS[name] ?? '',
    paused: false,
    specialty: `${name} specialty`,
    folder: `folder-${idx + 1}`,
    avatarDataUrl: null,
    avatarEmoji: null,
    soulTitle: `${name} SOUL`,
    soulSummary: `${name} specialty`,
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
      sources: ['antigravity'],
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
      accountLabel: 'tony@example.com',
      primary: {
        id: 'gemini-weekly',
        label: 'Gemini 周额度',
        shortLabel: 'Gemini 周',
        usedPercent: 15,
        remainingPercent: 85,
        windowMinutes: 10080,
        resetsAt: Date.now() + 2 * 86400_000 + 6 * 3600_000,
        resetDescription: null
      },
      windows: [
        {
          id: 'gemini-weekly',
          label: 'Gemini 周额度',
          shortLabel: 'Gemini 周',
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
        label: '周额度',
        shortLabel: '周',
        usedPercent: 9,
        remainingPercent: 91,
        windowMinutes: 10080,
        resetsAt: Date.now() + 6 * 86400_000 + 21 * 3600_000,
        resetDescription: 'Wed 10:04 AM'
      },
      windows: [
        {
          id: 'weekly',
          label: '周额度',
          shortLabel: '周',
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
}) {
  const bots = options?.bots ?? createSampleBots()
  const setCalls: Array<{ botName: string; target: BotConfig; previous?: BotConfig }> = []
  const openedPanels: string[] = []
  const openedBotHomes: Array<{ botName: string; homeChatId?: string | null }> = []
  let catalogCalls = 0

  const backend: OrcaBackend = {
    async listBots() {
      return {
        bots: bots.map((b) => ({ ...b, current: { ...b.current } })),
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

test('built-in Gemini and Codex presets match all 9 bots accurately', () => {
  const presets = createBuiltinPresets()
  assert.equal(presets.length, 2)

  const gemini = presets.find((p) => p.id === BUILTIN_PRESET_IDS.GEMINI)!
  const codex = presets.find((p) => p.id === BUILTIN_PRESET_IDS.CODEX)!

  assert.equal(gemini.builtin, true)
  assert.equal(codex.builtin, true)
  assert.equal(Object.keys(gemini.entries).length, 9)
  assert.equal(Object.keys(codex.entries).length, 9)

  assert.deepEqual(gemini.entries['team - leader'], { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' })
  assert.deepEqual(gemini.entries['team - ui ux'], { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' })
  assert.deepEqual(gemini.entries['team- data'], { agent: 'antigravity', model: 'gemini-helium', effort: 'medium' })
  assert.deepEqual(gemini.entries['team - qa'], { agent: 'antigravity', model: 'gemini-helium', effort: 'high' })
  assert.deepEqual(gemini.entries['team - ops'], { agent: 'antigravity', model: 'gemini-helium', effort: 'high' })
  assert.deepEqual(gemini.entries['托尼-麦克'], { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' })

  assert.deepEqual(codex.entries['team - leader'], { agent: 'codex', model: 'gpt-6.3-astra', effort: 'medium' })
  assert.deepEqual(codex.entries['team - ui ux'], { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' })
  assert.deepEqual(codex.entries['team- data'], { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium' })
  assert.deepEqual(codex.entries['team - qa'], { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' })
  assert.deepEqual(codex.entries['team - ops'], { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' })
  assert.deepEqual(codex.entries['托尼-麦克'], { agent: 'codex', model: 'gpt-6.3-astra', effort: 'medium' })
})

test('parseAccountListUsage extracts real antigravity & codex usage and ignores unavailable providers', () => {
  const parsed = parseAccountListUsage({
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
        usageMetadata: { account: { email: 'tonyhua.he@gmail.com' } }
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
  })

  assert.equal(Object.keys(parsed).length, 2)
  assert.equal(parsed.antigravity?.primary?.usedPercent, 15)
  assert.equal(parsed.antigravity?.primary?.remainingPercent, 85)
  assert.equal(parsed.antigravity?.primary?.shortLabel, 'Gemini 周')
  assert.equal(parsed.antigravity?.windows.length, 2)
  assert.equal(parsed.codex?.planType, 'Prolite')
  assert.equal(parsed.codex?.primary?.usedPercent, 9)
  assert.equal(parsed.codex?.primary?.remainingPercent, 91)
  assert.equal(parsed.claude, undefined)
})

test('buildBotSetArgs builds safe CLI arguments without shell interpolation', () => {
  assert.deepEqual(
    buildBotSetArgs('team - ui ux', { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' }),
    ['bot', 'set', '--bot', 'team - ui ux', '--agent', 'codex', '--model', 'gpt-6.3-astra', '--effort', 'high', '--json']
  )

  assert.deepEqual(
    buildBotSetArgs(
      'team - dev',
      { agent: 'antigravity', model: 'gemini-pro-orchestrator-neon', effort: '' },
      { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }
    ),
    ['bot', 'set', '--bot', 'team - dev', '--agent', 'antigravity', '--model', 'gemini-pro-orchestrator-neon', '--json']
  )

  assert.deepEqual(
    buildBotSetArgs(
      'team - dev',
      { agent: 'antigravity', model: 'gemini-4-neon', effort: '' },
      { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }
    ),
    ['bot', 'set', '--bot', 'team - dev', '--agent', 'antigravity', '--model', 'gemini-4-neon', '--effort', 'default', '--json']
  )
})

test('worker loads initial state, caches catalog, and refreshes catalog on demand', async () => {
  const fake = createFakeBackend()
  const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
  const worker = await mountWorker(
    { default: (orca) => activateWithBackend(orca, fake.backend) },
    { host }
  )

  const state = await worker.request('switcher.getState')
  assert.equal(state.bots.length, 9)
  assert.equal(state.engines.length, 3)
  assert.equal(state.presets.length, 2)
  assert.equal(state.usage.antigravity?.primary?.usedPercent, 15)
  assert.equal(state.usage.codex?.primary?.usedPercent, 9)
  assert.equal(fake.getCatalogCalls(), 1)

  // Second getState reuses cached catalog
  await worker.request('switcher.getState')
  assert.equal(fake.getCatalogCalls(), 1)

  // Explicit refreshCatalog queries backend again
  const refreshed = await worker.request('switcher.refreshCatalog')
  assert.equal(refreshed.engines.length, 3)
  assert.equal(fake.getCatalogCalls(), 2)

  // Presets persisted into storage:own
  const stored = host.data().storage[PRESETS_STORAGE_KEY]
  assert.equal(Array.isArray(stored), true)
  assert.equal(worker.refusals.length, 0)
  await worker.deactivate()
})

test('applyChanges only writes modified bots and continues when a single bot fails', async () => {
  const fake = createFakeBackend({ failOnBot: 'team - qa' })
  const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
  const worker = await mountWorker(
    { default: (orca) => activateWithBackend(orca, fake.backend) },
    { host }
  )

  const { summary, state } = await worker.request('switcher.applyChanges', {
    changes: {
      // Unchanged -> should be skipped without calling setBotConfig
      '托尼-麦克': { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' },
      // Changed -> succeeds
      'team - dev': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' },
      // Changed -> fails simulated error, must not abort remaining bots
      'team - qa': { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
      // Changed -> still executes and succeeds after team - qa fails
      'team - ops': { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }
    }
  })

  assert.equal(summary.succeeded, 2)
  assert.equal(summary.failed, 1)
  assert.equal(summary.skipped, 1)
  assert.equal(fake.setCalls.length, 3)

  const devBot = state.bots.find((b) => b.name === 'team - dev')!
  const qaBot = state.bots.find((b) => b.name === 'team - qa')!
  const opsBot = state.bots.find((b) => b.name === 'team - ops')!
  assert.deepEqual(devBot.current, { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' })
  assert.deepEqual(qaBot.current, { agent: 'antigravity', model: 'gemini-helium', effort: 'high' })
  assert.deepEqual(opsBot.current, { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' })
  assert.equal(worker.posts.some((p) => p.event === 'switcher.stateChanged'), true)
  await worker.deactivate()
})

test('custom presets support save, overwrite, delete, and protect built-in presets', async () => {
  const fake = createFakeBackend()
  const host = mockHost({ capabilities: ['storage:own'] })
  const worker = await mountWorker(
    { default: (orca) => activateWithBackend(orca, fake.backend) },
    { host }
  )

  const hybridEntries = {
    '托尼-麦克': { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' },
    'team - dev': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' }
  }

  const saved = await worker.request('switcher.savePreset', {
    name: '研发混搭',
    entries: hybridEntries
  })
  assert.equal(saved.presets.length, 3)
  assert.equal(saved.preset.builtin, false)

  // Duplicate without overwrite rejects with conflict
  await assert.rejects(
    () => worker.request('switcher.savePreset', { name: '研发混搭', entries: hybridEntries }),
    (err: unknown) => (err as { code?: string })?.code === 'conflict'
  )

  // Overwrite updates in place
  const updated = await worker.request('switcher.savePreset', {
    name: '研发混搭',
    entries: { ...hybridEntries, 'team - qa': { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' } },
    overwrite: true
  })
  assert.equal(updated.presets.length, 3)
  assert.equal(updated.preset.id, saved.preset.id)

  // Built-in preset cannot be overwritten or deleted
  await assert.rejects(
    () => worker.request('switcher.savePreset', { name: 'Gemini 标准', entries: hybridEntries, overwrite: true }),
    (err: unknown) => (err as { code?: string })?.code === 'invalid_params'
  )
  await assert.rejects(
    () => worker.request('switcher.deletePreset', { id: BUILTIN_PRESET_IDS.GEMINI }),
    (err: unknown) => (err as { code?: string })?.code === 'invalid_params'
  )

  // Custom preset deletes cleanly
  const afterDel = await worker.request('switcher.deletePreset', { id: saved.preset.id })
  assert.equal(afterDel.presets.length, 2)

  // Restore builtins keeps built-in defaults intact
  const restored = await worker.request('switcher.restoreBuiltins')
  assert.equal(restored.presets.length, 2)
  await worker.deactivate()
})

test('commands switch presets, skip unlisted bots, notify user, and open panel', async () => {
  const bots = [
    ...createSampleBots(),
    {
      id: 'bot-extra',
      name: 'team - brand-new',
      tag: '',
      paused: false,
      specialty: 'new bot',
      folder: null,
      avatarDataUrl: null,
      avatarEmoji: null,
      soulTitle: null,
      soulSummary: 'new bot',
      soulSource: 'specialty' as const,
      homeChatId: null,
      chatsCount: 0,
      sidebarOrder: 99,
      todayTokens: createEmptyBotTodayTokens('ok'),
      current: { agent: 'pi', model: 'google/gemini-2.5-flash', effort: 'medium' }
    }
  ]
  const fake = createFakeBackend({ bots })
  const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
  const worker = await mountWorker(
    { default: (orca) => activateWithBackend(orca, fake.backend) },
    {
      host,
      commands: ['openPanel', 'switchGeminiStandard', 'switchCodexStandard']
    }
  )

  const codexMsg = await worker.command('switchCodexStandard')
  assert.equal(typeof codexMsg, 'string')
  assert.match(String(codexMsg), /Codex 标准/)
  assert.match(String(codexMsg), /成功 9 项/)
  assert.match(String(codexMsg), /team - brand-new/)
  assert.equal(fake.setCalls.length, 9)

  // Extra bot stays untouched
  const extraBot = fake.bots.find((b) => b.name === 'team - brand-new')!
  assert.deepEqual(extraBot.current, { agent: 'pi', model: 'google/gemini-2.5-flash', effort: 'medium' })

  // Notification was sent
  assert.equal(host.callsOf('notifications.show').length, 1)

  // Switch back to Gemini Standard
  const geminiMsg = await worker.command('switchGeminiStandard')
  assert.match(String(geminiMsg), /Gemini 标准/)
  assert.match(String(geminiMsg), /成功 9 项/)

  // Open panel command calls backend.openPanel
  const openMsg = await worker.command('openPanel')
  assert.match(String(openMsg), /已打开/)
  assert.deepEqual(fake.openedPanels, ['switcher'])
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

  const state = await worker.request('switcher.getState', { refreshCatalog: true })
  assertStrictJsonValue(state, 'getState')

  const refreshed = await worker.request('switcher.refreshCatalog')
  assertStrictJsonValue(refreshed, 'refreshCatalog')

  // Switching without presetName must omit presetName instead of setting presetName: undefined
  const appliedCustom = await worker.request('switcher.applyChanges', {
    changes: {
      'team - dev': { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' }
    }
  })
  assertStrictJsonValue(appliedCustom, 'applyChanges(custom)')
  assert.equal('presetName' in appliedCustom.summary, false)

  // Switching with presetName keeps it cleanly
  const appliedPreset = await worker.request('switcher.applyChanges', {
    changes: {
      'team - dev': { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }
    },
    presetName: 'Gemini 标准'
  })
  assertStrictJsonValue(appliedPreset, 'applyChanges(preset)')
  assert.equal(appliedPreset.summary.presetName, 'Gemini 标准')

  const saved = await worker.request('switcher.savePreset', {
    name: '测试方案',
    entries: {
      'team - dev': { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }
    }
  })
  assertStrictJsonValue(saved, 'savePreset')

  const deleted = await worker.request('switcher.deletePreset', { id: saved.preset.id })
  assertStrictJsonValue(deleted, 'deletePreset')

  const restored = await worker.request('switcher.restoreBuiltins')
  assertStrictJsonValue(restored, 'restoreBuiltins')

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

test('parseSoulMarkdown and readBotSoul extract concise one-sentence positioning with specialty fallback and path safety', () => {
  const parsed = parseSoulMarkdown(
    '# csos-lead · 产研总控\n\n我统筹 **CSOS** 项目，对交付结果负责：守范围、守质量。第二句补充说明不应铺满速览卡。\n\n## 我做什么\n- 拆解交付物并核对证据\n- 守住范围与质量红线\n',
    'fallback specialty'
  )
  assert.equal(parsed.source, 'soul_md')
  assert.equal(parsed.title, 'csos-lead · 产研总控')
  assert.equal(parsed.summary, '我统筹 CSOS 项目，对交付结果负责：守范围、守质量。')
  assert.equal(parsed.summary.includes('拆解交付物'), false)

  const longSentence = extractOneLineSoulSummary(
    '# csos-ops\n\nCSOS 正式环境的运维与发布负责人，运行在托尼的 Mac mini 上，直属托尼；负责发布准备、正式发布、数据库核对和受控变更、线上版本与健康核验及异常上报。',
    '',
    62
  )
  assert.equal(longSentence.source, 'soul_md')
  assert.ok(longSentence.summary.length <= 62, 'one-liner must respect max char budget')
  assert.ok(longSentence.summary.endsWith('…'), 'truncated one-liner should end with ellipsis')

  const fallback = parseSoulMarkdown('', '只做 **精准** 回退。额外细节忽略。')
  assert.equal(fallback.source, 'specialty')
  assert.equal(fallback.title, null)
  assert.equal(fallback.summary, '只做 精准 回退。')

  const tempRoot = mkdtempSync(join(tmpdir(), 'orca-soul-test-'))
  try {
    mkdirSync(join(tempRoot, 'demo-bot'), { recursive: true })
    writeFileSync(join(tempRoot, 'demo-bot', 'SOUL.md'), '# Demo Bot\n\n负责验证 SOUL 一句话定位提取。第二句不展示。')

    const fromDisk = readBotSoul('demo-bot', 'unused', tempRoot)
    assert.equal(fromDisk.source, 'soul_md')
    assert.equal(fromDisk.title, 'Demo Bot')
    assert.equal(fromDisk.summary, '负责验证 SOUL 一句话定位提取。')

    // Path traversal folder must be rejected and safely fall back
    const unsafe = readBotSoul('../etc', 'safe fallback', tempRoot)
    assert.equal(unsafe.source, 'specialty')
    assert.equal(unsafe.summary, 'safe fallback')
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('loadBotAvatar encodes upload PNG, bundled mascot, emoji, and cleanly falls back when missing', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'orca-avatar-test-'))
  const botsDir = join(tempRoot, 'bots')
  const mascotDir = join(tempRoot, 'mascots')
  // Valid 1x1 transparent PNG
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
    botName: 'team - ops',
    homeChatId: 'home-chat-9'
  })
  assertStrictJsonValue(res, 'openBotHome')
  assert.deepEqual(res, { opened: true, mode: 'home_chat', botName: 'team - ops' })
  assert.deepEqual(fake.openedBotHomes, [{ botName: 'team - ops', homeChatId: 'home-chat-9' }])

  await assert.rejects(
    () => worker.request('switcher.openBotHome', { botName: '   ' }),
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
      name: 'team - dev',
      agent: 'antigravity',
      folderWorkspaceId: 'fw-dev',
      chatSessionId: 'chat-home-dev'
    },
    {
      id: 'bot-b',
      name: 'team - qa',
      agent: 'codex',
      folderWorkspaceId: 'fw-qa',
      chatSessionId: 'chat-home-qa'
    }
  ]

  const sessionRows = [
    // 1. Direct home chat for bot-a
    {
      session_id: 'chat-home-dev',
      workspace_id: null,
      provider: 'antigravity',
      handle_chain: JSON.stringify([{ handle: { agent: 'antigravity', nativeId: 'agy-home-1' } }])
    },
    // 2. Secondary chat inside bot-a's folder workspace
    {
      session_id: 'chat-sub-dev',
      workspace_id: 'folder:fw-dev',
      provider: 'antigravity',
      handle_chain: JSON.stringify([{ handle: { agent: 'antigravity', nativeId: 'agy-sub-1' } }])
    },
    // 3. Dispatched worker attributed to bot-b via bot_work
    {
      session_id: 'worker-qa-1',
      workspace_id: null,
      provider: 'codex',
      handle_chain: JSON.stringify([{ handle: { agent: 'codex', threadId: 'codex-thread-qa' } }])
    },
    // 4. Dispatched worker attributed to bot-a via creator_orca_session_id
    {
      session_id: 'worker-dev-child',
      workspace_id: null,
      provider: 'pi',
      handle_chain: JSON.stringify([
        { handle: { agent: 'pi', sessionId: '2026-12-30_11111111-2222-3333-4444-555555555555.jsonl' } }
      ])
    },
    // 5. Unowned personal session (must NOT be mapped)
    {
      session_id: 'personal-chat',
      workspace_id: null,
      provider: 'antigravity',
      handle_chain: JSON.stringify([{ handle: { agent: 'antigravity', nativeId: 'agy-personal' } }])
    },
    // 6. Ambiguous native session shared by two bots (must NOT be mapped)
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

  // Antigravity: partial step overwrite + yesterday exclusion + cache_read accounting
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

  // Codex: complementary token_usage_record + event_msg:token_count pair must NOT double-count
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

  // Claude: streaming chunks with same message id + requestId deduplicate to latest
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

  // Pi: assistant message usage parsed cleanly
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
  const tempRoot = mkdtempSync(join(tmpdir(), 'orca-tokens-e2e-'))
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

    // Write AGY transcript in a 32-hex slot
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

    // Write Codex rollout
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
        { id: 'bot-1', name: 'team - dev', agent: 'antigravity', folderWorkspaceId: 'fw-1', chatSessionId: null },
        { id: 'bot-2', name: 'team - idle', agent: 'antigravity', folderWorkspaceId: 'fw-2', chatSessionId: null },
        { id: 'bot-3', name: 'team - custom', agent: 'opencode', folderWorkspaceId: 'fw-3', chatSessionId: null }
      ],
      { appDataDir: fakeAppData, homeDir: fakeHome, now, sqliteBin, disableCache: true }
    )

    assert.equal(warnings.length, 0)
    const b1 = byBotId.get('bot-1')!
    assert.equal(b1.status, 'ok')
    assert.equal(b1.total, 12800) // (1000+9000+500) + (2000+300)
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

test('panel HTML implements stripped model labels, today token column, and 380ms/150ms buffered Bot quick card', () => {
  const html = readFileSync(join(process.cwd(), 'panel', 'index.html'), 'utf8')
  assert.match(html, /class="live-model-name"/)
  assert.match(html, /class="effort-meter lv-/)
  assert.match(html, /class="bot-avatar-wrap"/)
  assert.match(html, /class="bot-status-dot/)
  assert.match(html, /tokenCell\.className = 'token-cell'/)
  assert.match(html, /class="token-val/)
  assert.match(html, /今日 Token/)
  assert.match(html, /function stripModelBrandPrefix\(/)
  assert.match(html, /function formatCompactTokens\(/)
  assert.match(html, new RegExp(`BOT_CARD_OPEN_DELAY_MS\\s*=\\s*${HOVER_CARD_OPEN_DELAY_MS}`))
  assert.match(html, new RegExp(`BOT_CARD_CLOSE_DELAY_MS\\s*=\\s*${HOVER_CARD_CLOSE_DELAY_MS}`))
  assert.match(html, /function scheduleBotCardOpen\(/)
  assert.match(html, /function scheduleBotCardClose\(/)
  assert.match(html, /function showBotQuickCard\(/)
  assert.match(html, /class="qcard-positioning"/)
  assert.match(html, /class="qcard-metrics"/)
  assert.match(html, /tooltipEl\.addEventListener\('mouseenter'/)
  assert.match(html, /switcher\.openBotHome/)
  assert.equal(/class="signal-bars"/.test(html), false)
  assert.equal(/class="model-code /.test(html), false)
  assert.equal(/class="tip-soul-body"/.test(html), false)
})
