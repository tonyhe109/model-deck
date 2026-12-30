import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  buildBotSetArgs,
  parseAccountListUsage,
  type OrcaBackend
} from './orca-backend.ts'
import {
  BUILTIN_PRESET_IDS,
  KNOWN_BOT_TAGS,
  PRESETS_STORAGE_KEY,
  createBuiltinPresets
} from './presets.ts'
import type { BotConfig, BotInfo, EngineCatalogEntry, EngineUsage } from './protocol.ts'
import { activateWithBackend } from './worker.ts'

function createSampleBots(overrides?: Partial<Record<string, BotConfig>>): BotInfo[] {
  const gemini = createBuiltinPresets().find((p) => p.id === BUILTIN_PRESET_IDS.GEMINI)!
  return Object.entries(gemini.entries).map(([name, cfg], idx) => ({
    id: `bot-${idx + 1}`,
    name,
    tag: KNOWN_BOT_TAGS[name] ?? '',
    paused: false,
    specialty: `${name} specialty`,
    chatsCount: 3,
    sidebarOrder: idx,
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
    async openPanel(panelId) {
      openedPanels.push(panelId)
    }
  }

  return { backend, bots, setCalls, openedPanels, getCatalogCalls: () => catalogCalls }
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
      chatsCount: 0,
      sidebarOrder: 99,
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
