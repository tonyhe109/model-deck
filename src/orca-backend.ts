import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { homedir, hostname, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  collectBotTodayTokens,
  createEmptyBotTodayTokens,
  querySqliteRawReadOnly,
  type BotAttributionInput
} from './bot-tokens.ts'
import {
  formatUsageWindowLabel,
  getWorkerStrings,
  type UiLocale
} from './i18n.ts'
import { extractOneLineSoulSummary } from './model-display.ts'
import { sortBots } from './presets.ts'
import {
  fetchLatestReleaseFromGitHub,
  parseInstalledModelDeckPlugin,
  type PluginInstallInfo,
  type RemoteReleaseInfo
} from './update-checker.ts'
import type {
  BotAutomationOverrides,
  BotConfig,
  BotInfo,
  BotSoulSource,
  EffortOption,
  EngineCatalogEntry,
  EngineUsage,
  HostSource,
  HostSummary,
  ModelCatalogEntry,
  UsageWindow
} from './protocol.ts'

export const LOCAL_HOST_ID = 'local'

export type ProfileBotAutomation = {
  id?: string
  name: string
  agentId: string
  model: string
  effort: string
}

export type ExtractedBotListLaunch = {
  reported: boolean
  model: string
  effort: string
}

export type ProfileBotLaunch = {
  id?: string
  name?: string
  agent?: string
  hostId?: string
  folder?: string
  folderWorkspaceId?: string
  avatar?: string
  chatSessionId?: string
  model: string
  effort: string
  sidebarOrder: number
  automationOverrides?: BotAutomationOverrides
}

export type LocalProfileDbSnapshot = {
  loaded: boolean
  byId: ReadonlyMap<string, ProfileBotLaunch>
  byName: ReadonlyMap<string, ProfileBotLaunch>
  automationsByBotId?: ReadonlyMap<string, ProfileBotAutomation[]>
}

export type DiscoveredRemoteHost = {
  summary: HostSummary
  rawBots: Record<string, unknown>[] | null
}

export type MultiHostDiscoveryResult = {
  localHost: HostSummary
  localRawBots: Record<string, unknown>[]
  remoteHosts: DiscoveredRemoteHost[]
  hosts: HostSummary[]
}

export interface OrcaBackend {
  listBots(locale?: UiLocale): Promise<{ bots: BotInfo[]; warnings: string[] }>
  listHosts?(locale?: UiLocale): Promise<{
    hosts: HostSummary[]
    localBots: BotInfo[]
    remoteBotsByHost: Record<string, BotInfo[]>
    warnings: string[]
  }>
  listRemoteBots?(
    host: HostSummary,
    locale?: UiLocale
  ): Promise<{ bots: BotInfo[]; online: boolean; warnings: string[] }>
  listCatalog(
    locale?: UiLocale,
    environmentSelector?: string | null
  ): Promise<{ engines: EngineCatalogEntry[]; warnings: string[]; catalogFallback?: boolean }>
  listUsage(locale?: UiLocale): Promise<{ usage: Record<string, EngineUsage>; warnings: string[] }>
  setBotConfig(
    botName: string,
    target: BotConfig,
    previous?: BotConfig,
    environmentSelector?: string | null
  ): Promise<void>
  openBotHome(
    botName: string,
    homeChatId?: string | null
  ): Promise<{ opened: boolean; mode: 'home_chat' | 'new_window' }>
  openPanel(panelId: string): Promise<void>
  readOrcaUiLanguage?(): Promise<string | null>
  detectPluginInstall?(): Promise<PluginInstallInfo>
  updatePlugin?(
    pluginKey: string,
    locale?: UiLocale
  ): Promise<{
    status: 'updated' | 'up_to_date' | 'approval_required' | 'error'
    version: string | null
    message?: string
  }>
  fetchLatestRelease?(): Promise<RemoteReleaseInfo | null>
  now?(): number
}

export type OrcaJsonRunner = (
  args: readonly string[],
  timeoutMs?: number,
  locale?: UiLocale
) => Promise<unknown>

export type CreateOrcaBackendOptions = {
  runJson?: OrcaJsonRunner
  localMachineName?: string | null
  profileDbPath?: string
}

type ExecResult = { stdout: string; stderr: string }

function execFileAsync(
  file: string,
  args: readonly string[],
  timeoutMs = 20000
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || stdout || err.message || 'Unknown error').trim()
          const wrapped = new Error(detail) as Error & {
            stdout?: string
            stderr?: string
            exitCode?: number | string
          }
          wrapped.stdout = stdout
          wrapped.stderr = stderr
          wrapped.exitCode = err.code
          reject(wrapped)
          return
        }
        resolve({ stdout, stderr })
      }
    )
  })
}

export function resolveOrcaBin(): string {
  const fromPath = process.env.ORCA_CLI_PATH?.trim()
  if (fromPath) return fromPath
  const fromCommand = process.env.ORCA_CLI_COMMAND?.trim()
  if (fromCommand) return fromCommand
  const fromBinDir = process.env.ORCA_CLI_BIN_DIR?.trim()
  if (fromBinDir) {
    const candidate = join(fromBinDir, process.platform === 'win32' ? 'orca.cmd' : 'orca')
    if (existsSync(candidate)) return candidate
  }
  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      join(homedir(), 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'),
      '/opt/homebrew/bin/orca',
      '/usr/local/bin/orca'
    ]
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate
    }
  }
  return 'orca'
}

export function resolveSqliteBin(): string {
  if (process.platform === 'darwin' && existsSync('/usr/bin/sqlite3')) {
    return '/usr/bin/sqlite3'
  }
  return 'sqlite3'
}

export function resolveOrcaAppDataDir(): string {
  const custom = process.env.ORCA_APP_DATA_DIR?.trim() || process.env.ORCA_USER_DATA_PATH?.trim()
  if (custom) return custom
  const home = homedir()
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'orca')
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
    return join(appData, 'orca')
  }
  const xdg = process.env.XDG_CONFIG_HOME || join(home, '.config')
  return join(xdg, 'orca')
}

export function resolveOrcaBotsDir(): string {
  const custom = process.env.ORCA_BOTS_DIR?.trim()
  if (custom) return custom
  return join(homedir(), '.orca', 'bots')
}

export function resolveOrcaMascotAssetsDir(): string | null {
  const custom = process.env.ORCA_MASCOT_ASSETS_DIR?.trim()
  if (custom && existsSync(custom)) return custom

  const candidates: string[] = []
  const orcaBin = resolveOrcaBin()
  if (orcaBin.includes('/Contents/Resources/bin/')) {
    const resourcesDir = dirname(dirname(orcaBin))
    candidates.push(join(resourcesDir, 'app.asar.unpacked', 'out', 'renderer', 'assets'))
  }
  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/renderer/assets',
      join(homedir(), 'Applications', 'Orca.app', 'Contents', 'Resources', 'app.asar.unpacked', 'out', 'renderer', 'assets')
    )
  }
  for (const dir of candidates) {
    if (existsSync(dir)) return dir
  }
  return null
}

function isSafeFolderName(folder: string | null | undefined): folder is string {
  if (!folder) return false
  const trimmed = folder.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') return false
  return !/[\\/]/.test(trimmed) && !trimmed.includes('..')
}

export function parseSoulMarkdown(
  markdown: string | null | undefined,
  fallbackSpecialty?: string
): { title: string | null; summary: string; source: BotSoulSource } {
  return extractOneLineSoulSummary(markdown, fallbackSpecialty)
}

export function readBotSoul(
  folder: string | null | undefined,
  fallbackSpecialty?: string,
  botsDir: string = resolveOrcaBotsDir()
): { title: string | null; summary: string; source: BotSoulSource } {
  if (isSafeFolderName(folder)) {
    const soulPath = join(botsDir, folder, 'SOUL.md')
    try {
      if (existsSync(soulPath)) {
        const content = readFileSync(soulPath, 'utf8')
        return parseSoulMarkdown(content, fallbackSpecialty)
      }
    } catch {
      // Fallback to specialty when SOUL.md cannot be read.
    }
  }
  return parseSoulMarkdown(null, fallbackSpecialty)
}

type AvatarCacheEntry = {
  mtimeMs: number
  dataUrl: string | null
  emoji: string | null
}

const avatarCache = new Map<string, AvatarCacheEntry>()
let cachedMascotFiles: { dir: string; files: string[] } | null = null

const MAX_RAW_AVATAR_BYTES = 2 * 1024 * 1024
const MAX_INLINE_FALLBACK_BYTES = 512 * 1024

function listMascotAssets(assetsDir: string): string[] {
  if (cachedMascotFiles && cachedMascotFiles.dir === assetsDir) {
    return cachedMascotFiles.files
  }
  try {
    const files = readdirSync(assetsDir)
    cachedMascotFiles = { dir: assetsDir, files }
    return files
  } catch {
    return []
  }
}

async function encodeAvatarPngResized(filePath: string): Promise<string | null> {
  const stats = statSync(filePath)
  if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_RAW_AVATAR_BYTES) {
    return null
  }

  if (process.platform === 'darwin' && existsSync('/usr/bin/sips')) {
    const tmpOut = join(
      tmpdir(),
      `orca-bot-avatar-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`
    )
    try {
      await execFileAsync('/usr/bin/sips', ['-Z', '64', '-s', 'format', 'png', filePath, '--out', tmpOut], 5000)
      if (existsSync(tmpOut)) {
        const resized = readFileSync(tmpOut)
        if (resized.byteLength > 0 && resized.byteLength <= 128 * 1024) {
          return `data:image/png;base64,${resized.toString('base64')}`
        }
      }
    } catch {
      // Fallback to raw PNG when sips is unavailable or fails.
    } finally {
      try {
        if (existsSync(tmpOut)) unlinkSync(tmpOut)
      } catch {
        // Ignore temp cleanup failure.
      }
    }
  }

  if (stats.size <= MAX_INLINE_FALLBACK_BYTES) {
    const raw = readFileSync(filePath)
    return `data:image/png;base64,${raw.toString('base64')}`
  }
  return null
}

function loadMascotDataUrl(mascotId: string, assetsDir: string | null): string | null {
  if (!assetsDir || !/^[A-Z][0-9]$/.test(mascotId)) return null
  const files = listMascotAssets(assetsDir)
  const prefix = `${mascotId}-`
  const webp = files.find(
    (f) => f.startsWith(prefix) && !f.startsWith(`${prefix}rim-`) && !f.startsWith(`${prefix}cut-`) && f.endsWith('.webp')
  )
  const svg = files.find((f) => f.startsWith(prefix) && f.endsWith('.svg'))
  const chosen = webp ?? svg
  if (!chosen) return null

  const fullPath = resolve(assetsDir, chosen)
  try {
    const stats = statSync(fullPath)
    if (!stats.isFile() || stats.size <= 0 || stats.size > 256 * 1024) return null
    const buf = readFileSync(fullPath)
    const mime = chosen.endsWith('.webp') ? 'image/webp' : 'image/svg+xml'
    return `data:${mime};base64,${buf.toString('base64')}`
  } catch {
    return null
  }
}

export async function loadBotAvatar(
  folder: string | null | undefined,
  avatarSpec: string | null | undefined,
  options?: {
    botsDir?: string
    mascotAssetsDir?: string | null
  }
): Promise<{ dataUrl: string | null; emoji: string | null }> {
  const botsDir = options?.botsDir ?? resolveOrcaBotsDir()
  const mascotAssetsDir =
    options?.mascotAssetsDir !== undefined ? options.mascotAssetsDir : resolveOrcaMascotAssetsDir()
  const spec = typeof avatarSpec === 'string' ? avatarSpec.trim() : ''

  // 1. Uploaded avatar file inside ~/.orca/bots/<folder>/avatar.png
  if (isSafeFolderName(folder) && (spec.startsWith('upload:') || !spec)) {
    const avatarPath = join(botsDir, folder, 'avatar.png')
    if (existsSync(avatarPath)) {
      try {
        const mtimeMs = statSync(avatarPath).mtimeMs
        const cacheKey = `upload:${avatarPath}:${spec}`
        const cached = avatarCache.get(cacheKey)
        if (cached && cached.mtimeMs === mtimeMs) {
          return { dataUrl: cached.dataUrl, emoji: cached.emoji }
        }
        const dataUrl = await encodeAvatarPngResized(avatarPath)
        avatarCache.set(cacheKey, { mtimeMs, dataUrl, emoji: null })
        if (dataUrl) return { dataUrl, emoji: null }
      } catch {
        // Fall through to mascot/fallback.
      }
    }
  }

  // 2. Built-in Orca mascot (e.g. mascot:E1)
  if (spec.startsWith('mascot:')) {
    const mascotId = spec.slice('mascot:'.length).trim()
    const cacheKey = `mascot:${mascotAssetsDir ?? ''}:${mascotId}`
    const cached = avatarCache.get(cacheKey)
    if (cached) {
      return { dataUrl: cached.dataUrl, emoji: cached.emoji }
    }
    const dataUrl = loadMascotDataUrl(mascotId, mascotAssetsDir)
    avatarCache.set(cacheKey, { mtimeMs: 0, dataUrl, emoji: null })
    if (dataUrl) return { dataUrl, emoji: null }
  }

  // 3. Emoji avatar (anything else short and non-protocol)
  if (spec && !spec.startsWith('upload:') && !spec.startsWith('mascot:') && spec.length <= 8) {
    return { dataUrl: null, emoji: spec }
  }

  return { dataUrl: null, emoji: null }
}

export function resolveActiveProfileDbPath(): string {
  const appDir = resolveOrcaAppDataDir()
  let activeProfileId = 'local-default'
  try {
    const indexPath = join(appDir, 'orca-profile-index.json')
    if (existsSync(indexPath)) {
      const parsed = JSON.parse(readFileSync(indexPath, 'utf8')) as { activeProfileId?: unknown }
      if (typeof parsed.activeProfileId === 'string' && parsed.activeProfileId.trim()) {
        activeProfileId = parsed.activeProfileId.trim()
      }
    }
  } catch {
    // Fallback to local-default when profile index cannot be read.
  }
  return join(appDir, 'profiles', activeProfileId, 'profile-state.db')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function cleanMachineLabel(raw: string | null | undefined): string {
  const cleaned = cleanStr(raw).replace(/\.local$/i, '').trim()
  return cleaned || 'This Mac'
}

function parseJsonResponse(raw: string, locale: UiLocale = 'en'): Record<string, unknown> {
  const s = getWorkerStrings(locale)
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error(s.errEmptyCliResponse)
  }
  const parsed: unknown = JSON.parse(trimmed)
  if (!isRecord(parsed)) {
    throw new Error(s.errInvalidCliJson)
  }
  if (parsed.ok === false) {
    const errObj = isRecord(parsed.error) ? parsed.error : null
    const msg =
      (errObj && typeof errObj.message === 'string' && errObj.message) ||
      s.errCliFailed
    throw new Error(msg)
  }
  return parsed
}

async function runOrcaJson(
  args: readonly string[],
  timeoutMs = 20000,
  locale: UiLocale = 'en'
): Promise<unknown> {
  const bin = resolveOrcaBin()
  try {
    const { stdout } = await execFileAsync(bin, args, timeoutMs)
    const parsed = parseJsonResponse(stdout, locale)
    return parsed.result
  } catch (error) {
    const err = error as Error & { stdout?: string; stderr?: string }
    const maybeJson = (err.stdout || err.stderr || '').trim()
    if (maybeJson.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(maybeJson)
        if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string') {
          throw new Error(parsed.error.message)
        }
      } catch (inner) {
        if (inner instanceof Error && inner.message && inner !== error && !inner.message.includes('JSON')) {
          throw inner
        }
      }
    }
    throw error instanceof Error ? error : new Error(String(error))
  }
}

export async function readOrcaUiLanguageFromDb(
  dbPath: string = resolveActiveProfileDbPath()
): Promise<string | null> {
  if (!existsSync(dbPath)) return null
  try {
    const stdout = await querySqliteRawReadOnly(
      resolveSqliteBin(),
      dbPath,
      "SELECT json_extract(payload, '$.uiLanguage') FROM profile_state_documents WHERE domain = 'settings';",
      false
    )
    const val = stdout.trim()
    return val ? val : null
  } catch {
    return null
  }
}

const MAX_AUTOMATION_OVERRIDE_NAMES = 5

function sanitizeAutomationName(raw: unknown, fallback: string): string {
  const cleaned = cleanStr(raw).replace(/\s+/g, ' ').trim()
  const chosen = cleaned || fallback
  return chosen.length > 60 ? `${chosen.slice(0, 59)}…` : chosen
}

/**
 * Parse native `launch` field returned by `orca bot list --json` (Orca #88924).
 * - `launch` omitted / undefined: host did not report launch choices (`reported: false`).
 * - `launch: null`: host reported launch choices using engine defaults (`reported: true`, empty model/effort).
 * - `launch: { model?, options?: { effort? } }`: host reported explicit launch choices.
 */
export function extractBotListLaunch(raw: Record<string, unknown>): ExtractedBotListLaunch {
  if (!Object.prototype.hasOwnProperty.call(raw, 'launch') || raw.launch === undefined) {
    return { reported: false, model: '', effort: '' }
  }
  if (raw.launch === null) {
    return { reported: true, model: '', effort: '' }
  }
  if (!isRecord(raw.launch)) {
    return { reported: false, model: '', effort: '' }
  }
  const model = cleanStr(raw.launch.model)
  const options = isRecord(raw.launch.options) ? raw.launch.options : null
  const effort = options ? cleanStr(options.effort) : ''
  return { reported: true, model, effort }
}

/**
 * Count distinct enabled automations bound to a bot that explicitly lock an
 * `agentId`, `launchSetup.model`, or `launchSetup.options.effort` differing
 * from the bot's effective default config.
 */
export function computeBotAutomationOverrides(
  botEffective: BotConfig,
  automations: readonly ProfileBotAutomation[] | undefined
): BotAutomationOverrides | undefined {
  if (!automations || automations.length === 0) return undefined
  const botAgent = cleanStr(botEffective.agent)
  const botModel = cleanStr(botEffective.model)
  const botEffort = cleanStr(botEffective.effort)

  const seenKeys = new Set<string>()
  let count = 0
  const names: string[] = []

  automations.forEach((auto, idx) => {
    const dedupKey = auto.id ? `id:${auto.id}` : `idx:${idx}`
    if (seenKeys.has(dedupKey)) return

    const diffAgent = Boolean(auto.agentId && botAgent && auto.agentId !== botAgent)
    const diffModel = Boolean(auto.model && auto.model !== botModel)
    const diffEffort = Boolean(auto.effort && auto.effort !== botEffort)
    if (!diffAgent && !diffModel && !diffEffort) return

    seenKeys.add(dedupKey)
    count += 1
    if (names.length < MAX_AUTOMATION_OVERRIDE_NAMES) {
      names.push(auto.name)
    }
  })

  return count > 0 ? { count, names } : undefined
}

function parseAutomationsPayload(payload: string): Map<string, ProfileBotAutomation[]> {
  const byBotId = new Map<string, ProfileBotAutomation[]>()
  const trimmed = payload.trim()
  if (!trimmed) return byBotId
  try {
    const list: unknown = JSON.parse(trimmed)
    if (!Array.isArray(list)) return byBotId
    for (const item of list) {
      if (!isRecord(item)) continue
      if (item.enabled === false) continue
      const botRef = isRecord(item.bot) ? item.bot : null
      const botId = botRef ? cleanStr(botRef.botId) : ''
      if (!botId) continue

      const id = cleanStr(item.id) || undefined
      const name = sanitizeAutomationName(item.name ?? item.title, id || 'Automation')
      const agentId = cleanStr(item.agentId)
      const launchSetup = isRecord(item.launchSetup)
        ? item.launchSetup
        : isRecord(item.launch)
          ? item.launch
          : null
      const launchOpts = launchSetup && isRecord(launchSetup.options) ? launchSetup.options : null
      const model = launchSetup ? cleanStr(launchSetup.model) : ''
      const effort = launchOpts ? cleanStr(launchOpts.effort) : ''

      let bucket = byBotId.get(botId)
      if (!bucket) {
        bucket = []
        byBotId.set(botId, bucket)
      }
      bucket.push({ id, name, agentId, model, effort })
    }
  } catch {
    // Malformed automations document degrades silently with zero warnings.
  }
  return byBotId
}

export async function readProfileBotLaunchesFromDb(
  dbPath: string = resolveActiveProfileDbPath(),
  locale: UiLocale = 'en'
): Promise<{
  loaded: boolean
  byId: Map<string, ProfileBotLaunch>
  byName: Map<string, ProfileBotLaunch>
  automationsByBotId: Map<string, ProfileBotAutomation[]>
  warning?: string
}> {
  const byId = new Map<string, ProfileBotLaunch>()
  const byName = new Map<string, ProfileBotLaunch>()
  let automationsByBotId = new Map<string, ProfileBotAutomation[]>()
  const s = getWorkerStrings(locale)

  if (!existsSync(dbPath)) {
    return {
      loaded: false,
      byId,
      byName,
      automationsByBotId,
      warning: s.warnMissingProfileDb(dbPath)
    }
  }

  try {
    const stdout = await querySqliteRawReadOnly(
      resolveSqliteBin(),
      dbPath,
      "SELECT domain, payload FROM profile_state_documents WHERE domain IN ('bots', 'automations');",
      true
    )
    const raw = stdout.trim()
    if (!raw) {
      return { loaded: true, byId, byName, automationsByBotId }
    }
    const rows: unknown = JSON.parse(raw)
    if (!Array.isArray(rows)) {
      return { loaded: false, byId, byName, automationsByBotId }
    }

    let botsPayload: string | null = null
    let automationsPayload: string | null = null
    for (const row of rows) {
      if (!isRecord(row) || typeof row.domain !== 'string' || typeof row.payload !== 'string') {
        continue
      }
      if (row.domain === 'bots') botsPayload = row.payload
      else if (row.domain === 'automations') automationsPayload = row.payload
    }

    if (automationsPayload !== null) {
      automationsByBotId = parseAutomationsPayload(automationsPayload)
    }

    if (botsPayload === null || !botsPayload.trim()) {
      return { loaded: true, byId, byName, automationsByBotId }
    }

    const list: unknown = JSON.parse(botsPayload.trim())
    if (!Array.isArray(list)) {
      return { loaded: false, byId, byName, automationsByBotId }
    }
    for (const item of list) {
      if (!isRecord(item)) continue
      const id = typeof item.id === 'string' ? item.id : undefined
      const name = typeof item.name === 'string' ? item.name : undefined
      const agent = typeof item.agent === 'string' && item.agent.trim() ? item.agent.trim() : undefined
      const hostId = typeof item.hostId === 'string' && item.hostId.trim() ? item.hostId.trim() : undefined
      const folder = typeof item.folder === 'string' && item.folder.trim() ? item.folder.trim() : undefined
      const folderWorkspaceId =
        typeof item.folderWorkspaceId === 'string' && item.folderWorkspaceId.trim()
          ? item.folderWorkspaceId.trim()
          : undefined
      const avatar = typeof item.avatar === 'string' && item.avatar.trim() ? item.avatar.trim() : undefined
      const chatSessionId =
        typeof item.chatSessionId === 'string' && item.chatSessionId.trim()
          ? item.chatSessionId.trim()
          : undefined
      const launch = isRecord(item.launch) ? item.launch : null
      const options = launch && isRecord(launch.options) ? launch.options : null
      const model = launch && typeof launch.model === 'string' ? launch.model.trim() : ''
      const effort = options && typeof options.effort === 'string' ? options.effort.trim() : ''
      const sidebarOrder =
        typeof item.sidebarOrder === 'number' && Number.isFinite(item.sidebarOrder)
          ? item.sidebarOrder
          : 999
      const automationOverrides = id
        ? computeBotAutomationOverrides(
            { agent: agent ?? '', model, effort },
            automationsByBotId.get(id)
          )
        : undefined
      const entry: ProfileBotLaunch = {
        id,
        name,
        agent,
        hostId,
        folder,
        folderWorkspaceId,
        avatar,
        chatSessionId,
        model,
        effort,
        sidebarOrder,
        ...(automationOverrides ? { automationOverrides } : {})
      }
      if (id) byId.set(id, entry)
      if (name) byName.set(name, entry)
    }
    return { loaded: true, byId, byName, automationsByBotId }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return {
      loaded: false,
      byId,
      byName,
      automationsByBotId,
      warning: s.warnReadProfileDbFailed(msg)
    }
  }
}

function extractBotRecords(rawList: unknown): Record<string, unknown>[] {
  if (!Array.isArray(rawList)) return []
  return rawList.filter(
    (item): item is Record<string, unknown> => isRecord(item) && cleanStr(item.name).length > 0
  )
}

function isLocalHostToken(value: string): boolean {
  const lower = value.trim().toLowerCase()
  return lower === 'local' || lower === 'this machine' || lower === 'this-machine'
}

function extractInlineRemoteMarker(raw: Record<string, unknown>): {
  selector: string | null
  label: string
  source: HostSource
  writable: boolean
} | null {
  // 1. Structured paired server object returned by Orca client `orca bot list --json`:
  //    `{ ..., server: { name: "<display name>", on: "<environment selector>" } }`
  if (isRecord(raw.server)) {
    const srv = raw.server
    const selector =
      cleanStr(srv.on) ||
      cleanStr(srv.environmentId) ||
      cleanStr(srv.environment) ||
      cleanStr(srv.environmentSelector) ||
      cleanStr(srv.id) ||
      cleanStr(srv.name)
    const label =
      cleanStr(srv.name) ||
      cleanStr(srv.machineName) ||
      cleanStr(srv.label) ||
      selector
    if ((selector && !isLocalHostToken(selector)) || (label && !isLocalHostToken(label))) {
      const effectiveSelector = selector && !isLocalHostToken(selector) ? selector : null
      return {
        selector: effectiveSelector,
        label: label || effectiveSelector || 'Remote',
        source: 'paired_server',
        writable: Boolean(effectiveSelector)
      }
    }
  }

  // 2. Structured `environment` object
  if (isRecord(raw.environment)) {
    const env = raw.environment
    const selector =
      cleanStr(env.on) ||
      cleanStr(env.selector) ||
      cleanStr(env.id) ||
      cleanStr(env.name)
    const label = cleanStr(env.name) || cleanStr(env.machineName) || cleanStr(env.label) || selector
    if ((selector && !isLocalHostToken(selector)) || (label && !isLocalHostToken(label))) {
      const effectiveSelector = selector && !isLocalHostToken(selector) ? selector : null
      return {
        selector: effectiveSelector,
        label: label || effectiveSelector || 'Remote',
        source: 'paired_server',
        writable: Boolean(effectiveSelector)
      }
    }
  }

  // 3. Structured `host` object (when kind/id is not local)
  if (isRecord(raw.host)) {
    const h = raw.host
    const kind = cleanStr(h.kind).toLowerCase()
    const hostId = cleanStr(h.id)
    if (kind !== 'local' && (!hostId || !isLocalHostToken(hostId))) {
      const selector =
        cleanStr(h.on) ||
        cleanStr(h.environment) ||
        cleanStr(h.environmentSelector) ||
        hostId ||
        cleanStr(h.name)
      const label = cleanStr(h.name) || cleanStr(h.machineName) || cleanStr(h.label) || selector
      if (selector || label) {
        const effectiveSelector = selector && !isLocalHostToken(selector) ? selector : null
        return {
          selector: effectiveSelector,
          label: label || effectiveSelector || 'Remote',
          source: 'paired_server',
          writable: Boolean(effectiveSelector)
        }
      }
    }
  }

  // 4. Flat string remote server/environment fields
  const onEnv =
    cleanStr(raw.on) ||
    cleanStr(raw.environment) ||
    cleanStr(raw.environmentId) ||
    cleanStr(raw.environmentSelector) ||
    cleanStr(raw.server) ||
    cleanStr(raw.serverId)
  if (onEnv && !isLocalHostToken(onEnv)) {
    return {
      selector: onEnv,
      label:
        cleanStr(raw.serverName) ||
        cleanStr(raw.environmentName) ||
        cleanStr(raw.hostName) ||
        onEnv,
      source: 'paired_server',
      writable: true
    }
  }

  // 5. Connected paired client fields (`onClient` or structured `client`)
  const onClient = cleanStr(raw.onClient)
  if (onClient) {
    return {
      selector: null,
      label: cleanStr(raw.clientName) || onClient,
      source: 'client',
      writable: false
    }
  }
  if (isRecord(raw.client)) {
    const clientId = cleanStr(raw.client.onClient) || cleanStr(raw.client.id) || cleanStr(raw.client.name)
    const clientLabel = cleanStr(raw.client.name) || clientId
    if (clientLabel) {
      return {
        selector: null,
        label: clientLabel,
        source: 'client',
        writable: false
      }
    }
  }

  // 6. Non-local hostId / host / location string fields
  const nonLocalHost = cleanStr(raw.hostId) || cleanStr(raw.host) || cleanStr(raw.location)
  if (nonLocalHost && !isLocalHostToken(nonLocalHost)) {
    const selector = cleanStr(raw.environmentSelector) || nonLocalHost
    return {
      selector,
      label:
        cleanStr(raw.hostName) ||
        cleanStr(raw.serverName) ||
        cleanStr(raw.environmentName) ||
        nonLocalHost,
      source: 'paired_server',
      writable: Boolean(selector)
    }
  }

  // 7. Explicit boolean remote flags
  if (raw.remote === true || raw.isRemote === true) {
    const selector = cleanStr(raw.environmentSelector) || null
    const fallbackLabel =
      cleanStr(raw.hostName) ||
      cleanStr(raw.serverName) ||
      cleanStr(raw.host) ||
      selector ||
      'Remote'
    return {
      selector,
      label: fallbackLabel,
      source: 'paired_server',
      writable: Boolean(selector)
    }
  }
  return null
}

function normalizeRemoteOnlineFlag(raw: Record<string, unknown>): boolean {
  if (raw.online === false || raw.connected === false || raw.reachable === false || raw.unreachable === true) {
    return false
  }
  const status = cleanStr(raw.status).toLowerCase()
  if (status === 'offline' || status === 'unreachable' || status === 'disconnected' || status === 'stopped') {
    return false
  }
  return true
}

/**
 * Pure multi-host parser combining `orca bot list --json`, `orca environment list --json`,
 * and `orca host list --json`. Strictly isolates local bots from remote hosts so remote bots
 * can never leak into the local host list or inherit local profile-state.db defaults.
 */
export function parseMultiHostDiscovery(params: {
  botListResult: unknown
  environmentListResult?: unknown
  hostListResult?: unknown
  localMachineName?: string | null
  localProfileDb?: LocalProfileDbSnapshot | null
}): MultiHostDiscoveryResult {
  let detectedLocalName = cleanStr(params.localMachineName)

  if (isRecord(params.hostListResult) && Array.isArray(params.hostListResult.hosts)) {
    for (const h of params.hostListResult.hosts) {
      if (!isRecord(h)) continue
      if (cleanStr(h.kind).toLowerCase() === 'local' || cleanStr(h.id) === 'local') {
        const machineName = cleanStr(h.machineName)
        const name = cleanStr(h.name)
        if (machineName) {
          detectedLocalName = machineName
          break
        }
        if (name && name.toLowerCase() !== 'this machine') {
          detectedLocalName = name
          break
        }
      }
    }
  }

  const localLabel = cleanMachineLabel(detectedLocalName || hostname())
  const localRawBots: Record<string, unknown>[] = []
  const remoteList: DiscoveredRemoteHost[] = []

  const findRemoteEntry = (candidates: Array<string | null | undefined>): DiscoveredRemoteHost | null => {
    const keys = candidates
      .map((c) => cleanStr(c).toLowerCase())
      .filter((c) => c.length > 0)
    if (keys.length === 0) return null
    for (const item of remoteList) {
      const existingKeys = [
        item.summary.id,
        item.summary.environmentSelector || '',
        item.summary.label
      ]
        .map((k) => k.trim().toLowerCase())
        .filter(Boolean)
      if (keys.some((k) => existingKeys.includes(k) || existingKeys.includes(`env:${k}`) || existingKeys.includes(`client:${k}`))) {
        return item
      }
    }
    return null
  }

  const upsertRemoteHost = (spec: {
    id: string
    label: string
    environmentSelector: string | null
    source: HostSource
    online: boolean
    writable: boolean
    rawBots?: Record<string, unknown>[] | null
  }): DiscoveredRemoteHost => {
    const existing = findRemoteEntry([spec.id, spec.environmentSelector, spec.label])
    if (existing) {
      if (!existing.summary.environmentSelector && spec.environmentSelector) {
        existing.summary.environmentSelector = spec.environmentSelector
        existing.summary.writable = true
      }
      if (spec.writable) {
        existing.summary.writable = true
      }
      if (spec.source === 'environment') {
        existing.summary.source = 'environment'
      }
      if (spec.label && (existing.summary.label === existing.summary.environmentSelector || existing.summary.label === existing.summary.id)) {
        existing.summary.label = spec.label
      }
      if (spec.rawBots && spec.rawBots.length > 0) {
        const prev = existing.rawBots ?? []
        const seen = new Set(prev.map((b) => cleanStr(b.id) || cleanStr(b.name)))
        const merged = [...prev]
        for (const bot of spec.rawBots) {
          const key = cleanStr(bot.id) || cleanStr(bot.name)
          if (!seen.has(key)) {
            seen.add(key)
            merged.push(bot)
          }
        }
        existing.rawBots = merged
        existing.summary.botCount = merged.length
      }
      if (!spec.online) {
        existing.summary.online = false
      }
      return existing
    }

    const initialBots = spec.rawBots ? [...spec.rawBots] : null
    const entry: DiscoveredRemoteHost = {
      summary: {
        id: spec.id,
        label: spec.label,
        kind: 'remote',
        environmentSelector: spec.environmentSelector,
        source: spec.source,
        botCount: initialBots ? initialBots.length : 0,
        online: spec.online,
        writable: spec.writable
      },
      rawBots: initialBots
    }
    remoteList.push(entry)
    return entry
  }

  // 1. Saved paired environments from `orca environment list --json`
  const rawEnvs = isRecord(params.environmentListResult)
    ? Array.isArray(params.environmentListResult.environments)
      ? params.environmentListResult.environments
      : Array.isArray(params.environmentListResult.items)
        ? params.environmentListResult.items
        : []
    : []

  for (const env of rawEnvs) {
    if (!isRecord(env)) continue
    const envId = cleanStr(env.id)
    const envName = cleanStr(env.name) || cleanStr(env.machineName) || cleanStr(env.label)
    const selector = envId || envName
    if (!selector || selector.toLowerCase() === 'local') continue
    upsertRemoteHost({
      id: `env:${selector}`,
      label: envName || selector,
      environmentSelector: selector,
      source: 'environment',
      online: normalizeRemoteOnlineFlag(env),
      writable: true,
      rawBots: null
    })
  }

  // 2. Paired servers from `orca host list --json` (excluding local & raw SSH hosts)
  if (isRecord(params.hostListResult) && Array.isArray(params.hostListResult.hosts)) {
    for (const h of params.hostListResult.hosts) {
      if (!isRecord(h)) continue
      const kind = cleanStr(h.kind).toLowerCase()
      const selectorFlag = cleanStr(h.selector)
      if (kind === 'local' || cleanStr(h.id) === 'local') continue
      if (kind === 'ssh' || selectorFlag.startsWith('--host ')) continue

      let envSel = ''
      const match = selectorFlag.match(/^--environment\s+(.+)$/)
      if (match && match[1]) {
        envSel = match[1].trim().replace(/^["']|["']$/g, '')
      } else if (kind === 'environment' || kind === 'server' || kind === 'paired' || kind === 'paired-server') {
        envSel = cleanStr(h.id) || cleanStr(h.name)
      }
      if (!envSel || envSel.toLowerCase() === 'local') continue
      const label = cleanStr(h.name) || cleanStr(h.machineName) || envSel
      upsertRemoteHost({
        id: `env:${envSel}`,
        label,
        environmentSelector: envSel,
        source: 'environment',
        online: normalizeRemoteOnlineFlag(h),
        writable: true,
        rawBots: null
      })
    }
  }

  // 3. Parse `orca bot list --json`: separate local `bots`, paired servers, unreachable, and `clients`
  const candidateLocalBots: Record<string, unknown>[] = []
  if (isRecord(params.botListResult)) {
    const rawLocalBots = extractBotRecords(params.botListResult.bots)
    for (const bot of rawLocalBots) {
      const remoteMarker = extractInlineRemoteMarker(bot)
      if (remoteMarker) {
        const hostId = remoteMarker.selector
          ? `env:${remoteMarker.selector}`
          : remoteMarker.source === 'client'
            ? `client:${remoteMarker.label}`
            : `remote:${remoteMarker.label}`
        upsertRemoteHost({
          id: hostId,
          label: remoteMarker.label,
          environmentSelector: remoteMarker.selector,
          source: remoteMarker.source,
          online: true,
          writable: remoteMarker.writable,
          rawBots: [bot]
        })
      } else {
        candidateLocalBots.push(bot)
      }
    }

    // Paired server groups if returned under `servers`, `environments`, `paired`, or `remote`
    const serverContainerKeys = ['servers', 'environments', 'paired', 'pairedServers', 'remote']
    for (const key of serverContainerKeys) {
      const arr = params.botListResult[key]
      if (!Array.isArray(arr)) continue
      for (const srv of arr) {
        if (!isRecord(srv)) continue
        const selector =
          cleanStr(srv.environment) ||
          cleanStr(srv.on) ||
          cleanStr(srv.environmentSelector) ||
          cleanStr(srv.id) ||
          cleanStr(srv.name)
        if (!selector || selector.toLowerCase() === 'local') continue
        const label = cleanStr(srv.name) || cleanStr(srv.machineName) || selector
        const bots = extractBotRecords(srv.bots)
        upsertRemoteHost({
          id: `env:${selector}`,
          label,
          environmentSelector: selector,
          source: 'paired_server',
          online: normalizeRemoteOnlineFlag(srv),
          writable: true,
          rawBots: bots
        })
      }
    }

    // Unreachable paired servers
    if (Array.isArray(params.botListResult.unreachable)) {
      for (const item of params.botListResult.unreachable) {
        if (typeof item === 'string' && item.trim()) {
          const name = item.trim()
          const found = findRemoteEntry([name])
          if (found) {
            found.summary.online = false
          } else {
            upsertRemoteHost({
              id: `env:${name}`,
              label: name,
              environmentSelector: name,
              source: 'paired_server',
              online: false,
              writable: true,
              rawBots: []
            })
          }
        } else if (isRecord(item)) {
          const selector =
            cleanStr(item.environment) ||
            cleanStr(item.on) ||
            cleanStr(item.id) ||
            cleanStr(item.name)
          const label = cleanStr(item.name) || selector
          if (!selector && !label) continue
          const found = findRemoteEntry([selector, label])
          if (found) {
            found.summary.online = false
          } else {
            upsertRemoteHost({
              id: `env:${selector || label}`,
              label: label || selector,
              environmentSelector: selector || null,
              source: 'paired_server',
              online: false,
              writable: Boolean(selector),
              rawBots: []
            })
          }
        }
      }
    }

    // Connected paired clients (`clients: [{ name, onClient, bots }]`)
    if (Array.isArray(params.botListResult.clients)) {
      for (const client of params.botListResult.clients) {
        if (!isRecord(client)) continue
        const onClient = cleanStr(client.onClient) || cleanStr(client.id)
        const name = cleanStr(client.name) || onClient
        if (!name && !onClient) continue
        const bots = extractBotRecords(client.bots)
        const existingEnv = findRemoteEntry([onClient, name])
        if (existingEnv) {
          if (bots.length > 0 && (!existingEnv.rawBots || existingEnv.rawBots.length === 0)) {
            existingEnv.rawBots = bots
            existingEnv.summary.botCount = bots.length
          }
        } else {
          upsertRemoteHost({
            id: `client:${onClient || name}`,
            label: name || onClient,
            environmentSelector: null,
            source: 'client',
            online: normalizeRemoteOnlineFlag(client),
            writable: false,
            rawBots: bots
          })
        }
      }
    }
  }

  // 4. Second-layer local profile-state.db guard:
  //    When local profile-state.db (`domain = 'bots'`) is successfully read, any bot absent from
  //    local DB or carrying a non-local `hostId` must NEVER leak into `localRawBots`.
  const profileDb = params.localProfileDb
  if (profileDb && profileDb.loaded) {
    const isAlreadyInRemoteHost = (botId: string, botName: string): boolean => {
      for (const remote of remoteList) {
        if (!remote.rawBots) continue
        for (const rb of remote.rawBots) {
          const rbId = cleanStr(rb.id)
          const rbName = cleanStr(rb.name)
          if ((botId && rbId === botId) || (botName && rbName === botName)) {
            return true
          }
        }
      }
      return false
    }

    for (const bot of candidateLocalBots) {
      const botId = cleanStr(bot.id)
      const botName = cleanStr(bot.name)
      const dbEntry =
        (botId ? profileDb.byId.get(botId) : undefined) ??
        (botName ? profileDb.byName.get(botName) : undefined)
      const dbHostId = cleanStr(dbEntry?.hostId)
      const isConfirmedLocal = Boolean(dbEntry) && (!dbHostId || isLocalHostToken(dbHostId))

      if (isConfirmedLocal) {
        localRawBots.push(bot)
        continue
      }

      if (isAlreadyInRemoteHost(botId, botName)) {
        continue
      }

      if (dbHostId && !isLocalHostToken(dbHostId)) {
        const matched = findRemoteEntry([dbHostId])
        if (matched) {
          upsertRemoteHost({
            id: matched.summary.id,
            label: matched.summary.label,
            environmentSelector: matched.summary.environmentSelector,
            source: matched.summary.source,
            online: matched.summary.online,
            writable: matched.summary.writable,
            rawBots: [bot]
          })
        } else {
          upsertRemoteHost({
            id: `env:${dbHostId}`,
            label: dbHostId,
            environmentSelector: dbHostId,
            source: 'paired_server',
            online: true,
            writable: true,
            rawBots: [bot]
          })
        }
        continue
      }

      const pairedServers = remoteList.filter(
        (r) =>
          (r.summary.source === 'environment' || r.summary.source === 'paired_server') &&
          r.summary.id !== 'remote:unassigned'
      )
      if (pairedServers.length === 1) {
        const target = pairedServers[0]!
        upsertRemoteHost({
          id: target.summary.id,
          label: target.summary.label,
          environmentSelector: target.summary.environmentSelector,
          source: target.summary.source,
          online: target.summary.online,
          writable: target.summary.writable,
          rawBots: [bot]
        })
      } else {
        upsertRemoteHost({
          id: 'remote:unassigned',
          label: 'Remote Server',
          environmentSelector: null,
          source: 'paired_server',
          online: true,
          writable: false,
          rawBots: [bot]
        })
      }
    }
  } else {
    localRawBots.push(...candidateLocalBots)
  }

  const localHost: HostSummary = {
    id: LOCAL_HOST_ID,
    label: localLabel,
    kind: 'local',
    environmentSelector: null,
    source: 'local',
    botCount: localRawBots.length,
    online: true,
    writable: true
  }

  const hosts: HostSummary[] = [localHost, ...remoteList.map((r) => r.summary)]
  return {
    localHost,
    localRawBots,
    remoteHosts: remoteList,
    hosts
  }
}

/**
 * Convert a raw remote bot record into a strictly isolated BotInfo.
 * Never reads local profile-state.db, local SOUL.md, local avatars, or local token logs.
 */
export function buildRemoteBotInfo(
  raw: Record<string, unknown>,
  hostId: string,
  index: number
): BotInfo {
  const name = cleanStr(raw.name)
  const id = cleanStr(raw.id) || `${hostId}:${name}`
  const specialty = typeof raw.specialty === 'string' ? raw.specialty : ''
  const soul = parseSoulMarkdown(null, specialty)
  const chatsCount =
    isRecord(raw.chats) && typeof raw.chats.count === 'number' && Number.isFinite(raw.chats.count)
      ? raw.chats.count
      : 0
  const cliLaunch = extractBotListLaunch(raw)
  const agent = cleanStr(raw.agent)
  const configReadable = Boolean(cliLaunch.reported && agent)
  const current: BotConfig = configReadable
    ? { agent, model: cliLaunch.model, effort: cliLaunch.effort }
    : { agent: '', model: '', effort: '' }

  return {
    id,
    name,
    tag: '',
    paused: Boolean(raw.paused),
    specialty,
    folder: null,
    avatarDataUrl: null,
    avatarEmoji: null,
    soulTitle: soul.title,
    soulSummary: soul.summary,
    soulSource: soul.source,
    homeChatId: null,
    chatsCount,
    sidebarOrder: index,
    todayTokens: createEmptyBotTodayTokens('unavailable'),
    current,
    hostId,
    hostKind: 'remote',
    configReadable,
    lastApplied: null
  }
}

export function normalizeProviderToAgentId(provider: string): string {
  const lower = provider.trim().toLowerCase()
  if (lower === 'opencode-go' || lower === 'opencodego') return 'opencode'
  if (lower === 'mistral-vibe' || lower === 'mistralvibe') return 'mistral-vibe'
  return lower
}

export function formatPlanType(planType: unknown): string | null {
  if (typeof planType !== 'string' || !planType.trim()) return null
  const raw = planType.trim()
  const known: Record<string, string> = {
    prolite: 'Prolite',
    pro: 'Pro',
    plus: 'Plus',
    max: 'Max',
    team: 'Team',
    enterprise: 'Enterprise',
    free: 'Free'
  }
  const lower = raw.toLowerCase()
  if (known[lower]) return known[lower]
  return raw.charAt(0).toUpperCase() + raw.slice(1)
}

function parseUsageWindow(
  id: string,
  raw: unknown,
  locale: UiLocale = 'en'
): UsageWindow | null {
  if (!isRecord(raw)) return null
  if (typeof raw.usedPercent !== 'number' || !Number.isFinite(raw.usedPercent)) return null
  const usedPercent = Math.max(0, Math.min(100, Math.round(raw.usedPercent)))
  const remainingPercent = Math.max(0, Math.min(100, 100 - usedPercent))
  const windowMinutes =
    typeof raw.windowMinutes === 'number' && Number.isFinite(raw.windowMinutes)
      ? raw.windowMinutes
      : null
  const resetsAt =
    typeof raw.resetsAt === 'number' && Number.isFinite(raw.resetsAt) ? raw.resetsAt : null
  const resetDescription =
    typeof raw.resetDescription === 'string' && raw.resetDescription.trim()
      ? raw.resetDescription.trim()
      : null
  const rawName = typeof raw.name === 'string' ? raw.name : null
  const { label, shortLabel } = formatUsageWindowLabel(id, rawName, windowMinutes, locale)

  return {
    id,
    label,
    shortLabel,
    usedPercent,
    remainingPercent,
    windowMinutes,
    resetsAt,
    resetDescription
  }
}

export function parseAccountListUsage(
  result: unknown,
  locale: UiLocale = 'en'
): Record<string, EngineUsage> {
  const usageByAgent: Record<string, EngineUsage> = {}
  if (!isRecord(result) || !isRecord(result.rateLimits)) return usageByAgent

  const rateLimits = result.rateLimits
  for (const [key, entry] of Object.entries(rateLimits)) {
    if (!isRecord(entry)) continue
    const status = entry.status
    if (status !== 'ok') continue

    const provider = typeof entry.provider === 'string' && entry.provider.trim() ? entry.provider.trim() : key
    const agentId = normalizeProviderToAgentId(provider)

    const windows: UsageWindow[] = []
    if (Array.isArray(entry.buckets) && entry.buckets.length > 0) {
      for (const bucket of entry.buckets) {
        if (!isRecord(bucket)) continue
        const bucketId = typeof bucket.id === 'string' ? bucket.id : 'bucket'
        const parsed = parseUsageWindow(bucketId, bucket, locale)
        if (parsed) windows.push(parsed)
      }
    }

    if (windows.length === 0) {
      const weekly = parseUsageWindow('weekly', entry.weekly, locale)
      const session = parseUsageWindow('session', entry.session, locale)
      const monthly = parseUsageWindow('monthly', entry.monthly, locale)
      if (weekly) windows.push(weekly)
      if (session) windows.push(session)
      if (monthly) windows.push(monthly)
    }

    if (windows.length === 0) continue

    const primary =
      windows.find((w) => w.id === 'gemini-weekly') ??
      windows.find((w) => w.id === 'weekly') ??
      windows.find((w) => w.id === 'session') ??
      windows.find((w) => w.id === 'monthly') ??
      windows[0] ??
      null

    let accountLabel: string | null = null
    if (isRecord(entry.usageMetadata) && isRecord(entry.usageMetadata.account)) {
      const email = entry.usageMetadata.account.email
      if (typeof email === 'string' && email.trim()) accountLabel = email.trim()
    }
    if (!accountLabel && isRecord(result[agentId])) {
      const agentInfo = result[agentId]
      if (isRecord(agentInfo.currentAccount) && typeof agentInfo.currentAccount.email === 'string') {
        accountLabel = agentInfo.currentAccount.email.trim() || null
      } else if (isRecord(agentInfo.systemDefault) && typeof agentInfo.systemDefault.email === 'string') {
        accountLabel = agentInfo.systemDefault.email.trim() || null
      }
    }

    usageByAgent[agentId] = {
      agentId,
      provider,
      status: 'ok',
      planType: formatPlanType(entry.planType),
      accountLabel,
      primary,
      windows,
      updatedAt:
        typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
          ? entry.updatedAt
          : Date.now(),
      error: typeof entry.error === 'string' ? entry.error : null
    }
  }

  return usageByAgent
}

export function normalizeModelCatalog(rawModels: unknown): ModelCatalogEntry[] {
  if (!Array.isArray(rawModels)) return []
  const models: ModelCatalogEntry[] = []
  for (const item of rawModels) {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim()) continue
    const efforts: EffortOption[] = []
    if (Array.isArray(item.efforts)) {
      for (const eff of item.efforts) {
        if (typeof eff === 'string' && eff.trim()) {
          efforts.push({ value: eff.trim(), label: eff.trim() })
        } else if (isRecord(eff) && typeof eff.value === 'string' && eff.value.trim()) {
          const effortEntry: EffortOption = {
            value: eff.value.trim(),
            label: typeof eff.label === 'string' && eff.label.trim() ? eff.label.trim() : eff.value.trim()
          }
          if (typeof eff.description === 'string' && eff.description.trim()) {
            effortEntry.description = eff.description
          }
          efforts.push(effortEntry)
        }
      }
    }
    const modelEntry: ModelCatalogEntry = {
      id: item.id.trim(),
      label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : item.id.trim(),
      isDefault: Boolean(item.isDefault),
      efforts
    }
    if (typeof item.description === 'string' && item.description.trim()) {
      modelEntry.description = item.description
    }
    if (typeof item.defaultEffort === 'string' && item.defaultEffort.trim()) {
      modelEntry.defaultEffort = item.defaultEffort.trim()
    }
    models.push(modelEntry)
  }
  return models
}

function sortEngines(engines: EngineCatalogEntry[]): EngineCatalogEntry[] {
  const priority: Record<string, number> = {
    antigravity: 0,
    codex: 1,
    claude: 2,
    pi: 3
  }
  return [...engines].sort((a, b) => {
    const pa = priority[a.id] ?? (a.isDefault ? 4 : 50)
    const pb = priority[b.id] ?? (b.isDefault ? 4 : 50)
    if (pa !== pb) return pa - pb
    return a.name.localeCompare(b.name)
  })
}

export function buildBotSetArgs(
  botName: string,
  target: BotConfig,
  previous?: BotConfig,
  environmentSelector?: string | null
): string[] {
  const args = ['bot', 'set']
  const envSel = typeof environmentSelector === 'string' ? environmentSelector.trim() : ''
  if (envSel && envSel.toLowerCase() !== 'local') {
    args.push('--environment', envSel)
  }
  args.push('--bot', botName, '--agent', target.agent)
  if (target.model) {
    args.push('--model', target.model)
  } else {
    args.push('--model', 'default')
  }
  if (target.effort) {
    args.push('--effort', target.effort)
  } else if (
    previous &&
    previous.effort &&
    previous.agent === target.agent &&
    previous.model === target.model
  ) {
    args.push('--effort', 'default')
  }
  args.push('--json')
  return args
}

export function buildAgentModelsArgs(
  agentId: string,
  environmentSelector?: string | null
): string[] {
  const args = ['agent', 'models']
  const envSel = typeof environmentSelector === 'string' ? environmentSelector.trim() : ''
  if (envSel && envSel.toLowerCase() !== 'local') {
    args.push('--environment', envSel)
  }
  args.push('--agent', agentId, '--json')
  return args
}

export function createOrcaBackend(options?: CreateOrcaBackendOptions): OrcaBackend {
  const execOrcaJson: OrcaJsonRunner = options?.runJson ?? runOrcaJson
  const resolveDbPath = () => options?.profileDbPath ?? resolveActiveProfileDbPath()

  async function enrichLocalBots(
    rawLocalBots: Record<string, unknown>[],
    locale: UiLocale,
    preloadedDb?: Awaited<ReturnType<typeof readProfileBotLaunchesFromDb>>
  ): Promise<{ bots: BotInfo[]; warnings: string[] }> {
    const warnings: string[] = []
    const dbLaunches = preloadedDb ?? (await readProfileBotLaunchesFromDb(resolveDbPath(), locale))
    const allCliLaunchReported =
      rawLocalBots.length > 0 && rawLocalBots.every((raw) => extractBotListLaunch(raw).reported)
    if (dbLaunches.warning && !allCliLaunchReported) {
      warnings.push(dbLaunches.warning)
    }

    const attributionInputs: BotAttributionInput[] = rawLocalBots.map((raw) => {
      const id = typeof raw.id === 'string' ? raw.id : (raw.name as string)
      const name = raw.name as string
      const agent = typeof raw.agent === 'string' ? raw.agent.trim() : ''
      const launch = dbLaunches.byId.get(id) ?? dbLaunches.byName.get(name)
      return {
        id,
        name,
        agent,
        folderWorkspaceId: launch?.folderWorkspaceId ?? null,
        chatSessionId: launch?.chatSessionId ?? null
      }
    })

    const [tokensRes, botsPartial] = await Promise.all([
      collectBotTodayTokens(attributionInputs, {
        appDataDir: resolveOrcaAppDataDir(),
        sqliteBin: resolveSqliteBin(),
        locale
      }),
      Promise.all(
        rawLocalBots.map(async (raw) => {
          const id = typeof raw.id === 'string' ? raw.id : (raw.name as string)
          const name = raw.name as string
          const agent = typeof raw.agent === 'string' ? raw.agent.trim() : ''
          const launch = dbLaunches.byId.get(id) ?? dbLaunches.byName.get(name)
          const cliLaunch = extractBotListLaunch(raw)
          const chats =
            isRecord(raw.chats) && typeof raw.chats.count === 'number' ? raw.chats.count : 0
          const specialty = typeof raw.specialty === 'string' ? raw.specialty : ''
          const folder = launch?.folder ?? null
          const avatar = await loadBotAvatar(folder, launch?.avatar ?? null)
          const soul = readBotSoul(folder, specialty)
          const current: BotConfig = {
            agent,
            model: cliLaunch.reported ? cliLaunch.model : (launch?.model ?? ''),
            effort: cliLaunch.reported ? cliLaunch.effort : (launch?.effort ?? '')
          }
          const automationOverrides = computeBotAutomationOverrides(
            current,
            dbLaunches.automationsByBotId?.get(id)
          )

          return {
            id,
            name,
            tag: '',
            paused: Boolean(raw.paused),
            specialty,
            folder,
            avatarDataUrl: avatar.dataUrl,
            avatarEmoji: avatar.emoji,
            soulTitle: soul.title,
            soulSummary: soul.summary,
            soulSource: soul.source,
            homeChatId: launch?.chatSessionId ?? null,
            chatsCount: chats,
            sidebarOrder: launch ? launch.sidebarOrder : 999,
            current,
            ...(automationOverrides ? { automationOverrides } : {}),
            hostId: LOCAL_HOST_ID,
            hostKind: 'local' as const,
            configReadable: true,
            lastApplied: null
          }
        })
      )
    ])

    const bots: BotInfo[] = botsPartial.map((partial) => ({
      ...partial,
      todayTokens: tokensRes.byBotId.get(partial.id) ?? createEmptyBotTodayTokens('unavailable')
    }))

    return { bots: sortBots(bots), warnings }
  }

  async function fetchCatalogForEnvironment(
    locale: UiLocale,
    envSelector: string | null
  ): Promise<{ engines: EngineCatalogEntry[]; usableCount: number }> {
    const installedArgs = envSelector
      ? ['agent', 'installed', '--environment', envSelector, '--json']
      : ['agent', 'installed', '--json']
    const installedRes = await execOrcaJson(installedArgs, 15000, locale)
    const rawAgents =
      isRecord(installedRes) && Array.isArray(installedRes.agents) ? installedRes.agents : []

    const installedAgents = rawAgents
      .filter((a): a is Record<string, unknown> => isRecord(a) && typeof a.id === 'string')
      .map((a) => ({
        id: (a.id as string).trim(),
        name: typeof a.name === 'string' && a.name.trim() ? a.name.trim() : (a.id as string).trim(),
        isDefault: Boolean(a.default)
      }))

    const settled = await Promise.allSettled(
      installedAgents.map(async (agent) => {
        const modelsRes = await execOrcaJson(
          buildAgentModelsArgs(agent.id, envSelector),
          15000,
          locale
        )
        const rawModels = isRecord(modelsRes) ? modelsRes.models : []
        const models = normalizeModelCatalog(rawModels)
        const isUnavailable =
          Boolean(isRecord(modelsRes) && modelsRes.unavailable) && models.length === 0
        const entry: EngineCatalogEntry = {
          id: agent.id,
          name: agent.name,
          isDefault: agent.isDefault,
          models,
          ...(isUnavailable ? { unavailable: true } : {})
        }
        return entry
      })
    )

    // Silently degrade per-engine model catalog failures (e.g. pi or other
    // unconfigured/unsigned-in/unsupported engines) without emitting global warnings.
    const engines: EngineCatalogEntry[] = []
    let usableCount = 0
    settled.forEach((outcome, index) => {
      const agent = installedAgents[index]
      if (!agent) return
      if (outcome.status === 'fulfilled') {
        if (outcome.value.models.length > 0) usableCount += 1
        engines.push(outcome.value)
      } else {
        const msg =
          outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
        engines.push({
          id: agent.id,
          name: agent.name,
          isDefault: agent.isDefault,
          models: [],
          unavailable: true,
          ...(msg ? { error: msg } : {})
        })
      }
    })

    return { engines: sortEngines(engines), usableCount }
  }

  async function queryRemoteBotsBySelector(
    host: HostSummary,
    locale: UiLocale
  ): Promise<{ bots: BotInfo[]; online: boolean; warnings: string[] }> {
    const selector = host.environmentSelector?.trim()
    if (!selector) {
      return { bots: [], online: host.online, warnings: [] }
    }
    try {
      const res = await execOrcaJson(
        ['bot', 'list', '--environment', selector, '--json'],
        10000,
        locale
      )
      const rawBots = isRecord(res) ? extractBotRecords(res.bots) : []
      // Strictly keep only bots belonging to that remote host itself (never mix its nested clients)
      const ownRemoteBots = rawBots.filter((b) => extractInlineRemoteMarker(b) === null)
      const bots = ownRemoteBots.map((raw, idx) => buildRemoteBotInfo(raw, host.id, idx))
      return { bots: sortBots(bots), online: true, warnings: [] }
    } catch {
      return { bots: [], online: false, warnings: [] }
    }
  }

  return {
    async readOrcaUiLanguage() {
      return readOrcaUiLanguageFromDb()
    },

    async listBots(locale: UiLocale = 'en') {
      const [cliResult, dbLaunches] = await Promise.all([
        execOrcaJson(['bot', 'list', '--json'], 15000, locale),
        readProfileBotLaunchesFromDb(resolveDbPath(), locale)
      ])
      const discovered = parseMultiHostDiscovery({
        botListResult: cliResult,
        localMachineName: options?.localMachineName,
        localProfileDb: dbLaunches
      })
      return enrichLocalBots(discovered.localRawBots, locale, dbLaunches)
    },

    async listHosts(locale: UiLocale = 'en') {
      const [botListResult, environmentListResult, hostListResult, dbLaunches] = await Promise.all([
        execOrcaJson(['bot', 'list', '--json'], 15000, locale),
        execOrcaJson(['environment', 'list', '--json'], 8000, locale).catch(() => null),
        execOrcaJson(['host', 'list', '--json'], 8000, locale).catch(() => null),
        readProfileBotLaunchesFromDb(resolveDbPath(), locale)
      ])

      const discovered = parseMultiHostDiscovery({
        botListResult,
        environmentListResult,
        hostListResult,
        localMachineName: options?.localMachineName,
        localProfileDb: dbLaunches
      })

      const [localEnriched, remoteSettled] = await Promise.all([
        enrichLocalBots(discovered.localRawBots, locale, dbLaunches),
        Promise.all(
          discovered.remoteHosts.map(async (remote) => {
            if (remote.summary.environmentSelector) {
              if (remote.rawBots && remote.rawBots.length > 0) {
                const preBots = sortBots(
                  remote.rawBots.map((raw, idx) => buildRemoteBotInfo(raw, remote.summary.id, idx))
                )
                remote.summary.botCount = preBots.length
                return { hostId: remote.summary.id, bots: preBots }
              }
              if (remote.summary.online) {
                const queried = await queryRemoteBotsBySelector(remote.summary, locale)
                remote.summary.online = queried.online
                remote.summary.botCount = queried.bots.length
                return { hostId: remote.summary.id, bots: queried.bots }
              }
              return { hostId: remote.summary.id, bots: [] as BotInfo[] }
            }
            const clientBots = sortBots(
              (remote.rawBots ?? []).map((raw, idx) =>
                buildRemoteBotInfo(raw, remote.summary.id, idx)
              )
            )
            remote.summary.botCount = clientBots.length
            return { hostId: remote.summary.id, bots: clientBots }
          })
        )
      ])

      discovered.localHost.botCount = localEnriched.bots.length
      const remoteBotsByHost: Record<string, BotInfo[]> = {}
      for (const item of remoteSettled) {
        remoteBotsByHost[item.hostId] = item.bots
      }

      return {
        hosts: discovered.hosts,
        localBots: localEnriched.bots,
        remoteBotsByHost,
        warnings: localEnriched.warnings
      }
    },

    async listRemoteBots(host: HostSummary, locale: UiLocale = 'en') {
      return queryRemoteBotsBySelector(host, locale)
    },

    async listCatalog(locale: UiLocale = 'en', environmentSelector?: string | null) {
      const envSel = typeof environmentSelector === 'string' && environmentSelector.trim()
        ? environmentSelector.trim()
        : null

      if (envSel && envSel.toLowerCase() !== 'local') {
        try {
          const remote = await fetchCatalogForEnvironment(locale, envSel)
          if (remote.engines.length > 0 && remote.usableCount > 0) {
            return { engines: remote.engines, warnings: [], catalogFallback: false }
          }
        } catch {
          // Silently fall back to local model catalog when remote catalog probe fails.
        }
        const localFallback = await fetchCatalogForEnvironment(locale, null)
        return { engines: localFallback.engines, warnings: [], catalogFallback: true }
      }

      const local = await fetchCatalogForEnvironment(locale, null)
      return { engines: local.engines, warnings: [], catalogFallback: false }
    },

    async listUsage(locale: UiLocale = 'en') {
      try {
        const res = await execOrcaJson(['account', 'list', '--json'], 15000, locale)
        return { usage: parseAccountListUsage(res, locale), warnings: [] }
      } catch {
        // Live quota telemetry is auxiliary; degrade silently without global warnings.
        return {
          usage: {},
          warnings: []
        }
      }
    },

    async setBotConfig(botName, target, previous, environmentSelector) {
      const args = buildBotSetArgs(botName, target, previous, environmentSelector)
      await execOrcaJson(args, 20000)
    },

    async openBotHome(botName, homeChatId) {
      let chatId = typeof homeChatId === 'string' && homeChatId.trim() ? homeChatId.trim() : null
      if (!chatId) {
        try {
          const chatsRes = await execOrcaJson(['bot', 'chats', '--bot', botName, '--json'], 10000)
          const chats = isRecord(chatsRes) && Array.isArray(chatsRes.chats) ? chatsRes.chats : []
          const homeChat = chats.find((c) => isRecord(c) && c.home === true && typeof c.id === 'string')
          if (isRecord(homeChat) && typeof homeChat.id === 'string' && homeChat.id.trim()) {
            chatId = homeChat.id.trim()
          }
        } catch {
          // Fall through to new-window fallback if chat listing fails.
        }
      }

      if (chatId) {
        try {
          await execOrcaJson(['bot', 'chats', 'open', chatId, '--bot', botName, '--focus', '--json'], 10000)
          return { opened: true, mode: 'home_chat' }
        } catch {
          // Fall back to opening the bot in a dedicated desktop window.
        }
      }

      await execOrcaJson(['open', '--new-window', '--bot', botName, '--json'], 10000)
      return { opened: true, mode: 'new_window' }
    },

    async openPanel(panelId) {
      let pluginKey = 'local.model-deck'
      try {
        const res = await execOrcaJson(['plugin', 'list', '--json'], 10000)
        const installed = parseInstalledModelDeckPlugin(res)
        if (installed.pluginKey) {
          pluginKey = installed.pluginKey
        }
      } catch {
        // Fallback to local.model-deck
      }
      await execOrcaJson(['plugin', 'open', pluginKey, '--panel', panelId, '--json'], 10000)
    },

    async detectPluginInstall() {
      try {
        const res = await execOrcaJson(['plugin', 'list', '--json'], 10000)
        return parseInstalledModelDeckPlugin(res)
      } catch {
        return { pluginKey: null, installKind: 'unknown', installedVersion: null }
      }
    },

    async updatePlugin(pluginKey, locale = 'en') {
      if (options?.runJson) {
        try {
          const result = await options.runJson(['plugin', 'update', pluginKey, '--json'], 60000, locale)
          const rec = isRecord(result) ? result : null
          const nextVer =
            rec && typeof rec.version === 'string' && rec.version.trim()
              ? rec.version.trim()
              : rec && typeof rec.toVersion === 'string' && rec.toVersion.trim()
                ? rec.toVersion.trim()
                : null
          if (rec && (rec.updated === false || rec.alreadyUpToDate === true)) {
            return { status: 'up_to_date', version: nextVer }
          }
          return { status: 'updated', version: nextVer }
        } catch (error) {
          const err = error as Error & { code?: string; exitCode?: number | string }
          const code = typeof err.code === 'string' ? err.code : ''
          const msg = err instanceof Error ? err.message : String(error)
          if (
            err.exitCode === 3 ||
            code === 'approval_required' ||
            code === 'approval_stale' ||
            /approval_required|approval_stale/i.test(msg)
          ) {
            return { status: 'approval_required', version: null, message: msg }
          }
          return { status: 'error', version: null, message: msg }
        }
      }

      const bin = resolveOrcaBin()
      try {
        const { stdout } = await execFileAsync(bin, ['plugin', 'update', pluginKey, '--json'], 60000)
        const parsed = parseJsonResponse(stdout, locale)
        const rec = isRecord(parsed.result) ? parsed.result : null
        const nextVer =
          rec && typeof rec.version === 'string' && rec.version.trim()
            ? rec.version.trim()
            : rec && typeof rec.toVersion === 'string' && rec.toVersion.trim()
              ? rec.toVersion.trim()
              : null
        if (rec && (rec.updated === false || rec.alreadyUpToDate === true)) {
          return { status: 'up_to_date', version: nextVer }
        }
        return { status: 'updated', version: nextVer }
      } catch (error) {
        const err = error as Error & {
          stdout?: string
          stderr?: string
          exitCode?: number | string
        }
        const maybeJson = (err.stdout || err.stderr || '').trim()
        let errCode = ''
        let errMsg = err instanceof Error ? err.message : String(error)
        if (maybeJson.startsWith('{')) {
          try {
            const parsed: unknown = JSON.parse(maybeJson)
            if (isRecord(parsed) && isRecord(parsed.error)) {
              if (typeof parsed.error.code === 'string') errCode = parsed.error.code
              if (typeof parsed.error.message === 'string' && parsed.error.message.trim()) {
                errMsg = parsed.error.message.trim()
              }
            }
          } catch {
            // Keep raw message.
          }
        }
        if (
          err.exitCode === 3 ||
          errCode === 'approval_required' ||
          errCode === 'approval_stale'
        ) {
          return { status: 'approval_required', version: null, message: errMsg }
        }
        return { status: 'error', version: null, message: errMsg }
      }
    },

    async fetchLatestRelease() {
      return fetchLatestReleaseFromGitHub()
    }
  }
}
