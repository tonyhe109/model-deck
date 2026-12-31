// Silent GitHub version checker & SemVer comparison for ModelDeck.

import type { PluginInstallKind, UpdateInfo } from './protocol.ts'

export const PLUGIN_VERSION = '0.3.1'
export const GITHUB_REPO = 'tonyhe109/model-deck'
export const GITHUB_RELEASES_PAGE_URL = `https://github.com/${GITHUB_REPO}/releases`
export const GITHUB_LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`
export const GITHUB_TAGS_API = `https://api.github.com/repos/${GITHUB_REPO}/tags?per_page=20`

export const UPDATE_CACHE_STORAGE_KEY = 'model-deck.update-check.v1'
export const UPDATE_CHECK_TTL_MS = 12 * 60 * 60 * 1000
export const UPDATE_FETCH_TIMEOUT_MS = 5000

export type ParsedSemver = {
  major: number
  minor: number
  patch: number
  prerelease: string[]
  normalized: string
}

export type StoredUpdateCache = {
  lastCheckedAt: number
  latestVersion: string | null
  releaseNotes: string | null
  releaseUrl: string | null
}

export type RemoteReleaseInfo = {
  latestVersion: string
  releaseNotes: string | null
  releaseUrl: string
  source: 'release' | 'tags'
}

export type PluginInstallInfo = {
  pluginKey: string | null
  installKind: PluginInstallKind
  installedVersion: string | null
}

export type UpdateFetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal }
) => Promise<{
  ok: boolean
  status: number
  json(): Promise<unknown>
}>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parse a SemVer string (with optional leading `v`/`V`, prerelease, and build metadata).
 * Returns null if the string is not a valid `major.minor.patch` version.
 */
export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/^v/i, '')
  if (!trimmed) return null
  const match = trimmed.match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/
  )
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  const prerelease = match[4] ? match[4].split('.').filter(Boolean) : []
  const normalized = prerelease.length > 0
    ? `${major}.${minor}.${patch}-${prerelease.join('.')}`
    : `${major}.${minor}.${patch}`
  return { major, minor, patch, prerelease, normalized }
}

/**
 * Compare two SemVer strings per SemVer 2.0.0 rules.
 * Returns >0 when a > b, <0 when a < b, 0 when equal or invalid.
 */
export function compareSemver(a: string | null | undefined, b: string | null | undefined): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0

  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch

  const aHasPre = pa.prerelease.length > 0
  const bHasPre = pb.prerelease.length > 0
  if (!aHasPre && !bHasPre) return 0
  if (!aHasPre && bHasPre) return 1
  if (aHasPre && !bHasPre) return -1

  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i++) {
    const idA = pa.prerelease[i]
    const idB = pb.prerelease[i]
    if (idA === undefined) return -1
    if (idB === undefined) return 1
    if (idA === idB) continue
    const numA = /^\d+$/.test(idA)
    const numB = /^\d+$/.test(idB)
    if (numA && numB) {
      const diff = Number(idA) - Number(idB)
      if (diff !== 0) return diff
    } else if (numA && !numB) {
      return -1
    } else if (!numA && numB) {
      return 1
    } else {
      return idA < idB ? -1 : 1
    }
  }
  return 0
}

export function isNewerVersion(
  remoteVersion: string | null | undefined,
  currentVersion: string = PLUGIN_VERSION
): boolean {
  const remote = parseSemver(remoteVersion)
  const current = parseSemver(currentVersion)
  if (!remote || !current) return false
  return compareSemver(remote.normalized, current.normalized) > 0
}

export function sanitizeReleaseNotes(raw: unknown, maxLength = 360): string | null {
  if (typeof raw !== 'string') return null
  const lines = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^#{1,6}\s+/, '').replace(/^\s*[-*]\s+/, '• ').trim())
    .filter((line) => line.length > 0 && !line.startsWith('<!--') && !line.startsWith('!['))
  if (lines.length === 0) return null
  const joined = lines.slice(0, 6).join('\n').trim()
  if (!joined) return null
  if (joined.length <= maxLength) return joined
  return `${joined.slice(0, maxLength - 1).trimEnd()}…`
}

export function normalizeStoredUpdateCache(raw: unknown): StoredUpdateCache | null {
  if (!isRecord(raw)) return null
  const lastCheckedAt =
    typeof raw.lastCheckedAt === 'number' && Number.isFinite(raw.lastCheckedAt) && raw.lastCheckedAt > 0
      ? raw.lastCheckedAt
      : 0
  if (lastCheckedAt <= 0) return null
  const parsedLatest = typeof raw.latestVersion === 'string' ? parseSemver(raw.latestVersion) : null
  const latestVersion = parsedLatest ? parsedLatest.normalized : null
  const releaseNotes =
    typeof raw.releaseNotes === 'string' && raw.releaseNotes.trim()
      ? raw.releaseNotes.trim().slice(0, 500)
      : null
  const releaseUrl =
    typeof raw.releaseUrl === 'string' && raw.releaseUrl.trim().startsWith('https://')
      ? raw.releaseUrl.trim()
      : null
  return {
    lastCheckedAt,
    latestVersion,
    releaseNotes,
    releaseUrl
  }
}

export function isUpdateCacheFresh(
  cache: StoredUpdateCache | null | undefined,
  now: number = Date.now(),
  ttlMs: number = UPDATE_CHECK_TTL_MS
): boolean {
  if (!cache || !Number.isFinite(cache.lastCheckedAt) || cache.lastCheckedAt <= 0) return false
  const age = now - cache.lastCheckedAt
  return age >= 0 && age < ttlMs
}

async function fetchJsonWithTimeout(
  url: string,
  fetchFn: UpdateFetchLike,
  timeoutMs: number,
  currentVersion: string
): Promise<{ status: number; data: unknown } | null> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const fetchPromise = fetchFn(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `ModelDeck/${currentVersion}`
      },
      ...(controller ? { signal: controller.signal } : {})
    })
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (controller) {
          try {
            controller.abort()
          } catch {
            // Ignore abort errors.
          }
        }
        reject(new Error('timeout'))
      }, timeoutMs)
    })
    const res = await Promise.race([fetchPromise, timeoutPromise])
    if (res.status === 404) {
      return { status: 404, data: null }
    }
    if (!res.ok) {
      return null
    }
    const data = await res.json()
    return { status: res.status, data }
  } catch {
    return null
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/**
 * Read-only query against GitHub's public API for `tonyhe109/model-deck`.
 * Tries `/releases/latest` first; falls back to `/tags` if no release exists yet.
 * Never throws: any network, timeout, rate-limit, or parse failure silently returns null.
 */
export async function fetchLatestReleaseFromGitHub(options?: {
  fetchFn?: UpdateFetchLike
  timeoutMs?: number
  currentVersion?: string
  latestReleaseUrl?: string
  tagsUrl?: string
}): Promise<RemoteReleaseInfo | null> {
  const fetchFn: UpdateFetchLike | null =
    options?.fetchFn ?? (typeof fetch === 'function' ? (fetch as unknown as UpdateFetchLike) : null)
  if (!fetchFn) return null

  const timeoutMs = options?.timeoutMs ?? UPDATE_FETCH_TIMEOUT_MS
  const currentVersion = options?.currentVersion ?? PLUGIN_VERSION
  const latestReleaseApi = options?.latestReleaseUrl ?? GITHUB_LATEST_RELEASE_API
  const tagsApi = options?.tagsUrl ?? GITHUB_TAGS_API

  // 1. Try /releases/latest
  const relRes = await fetchJsonWithTimeout(latestReleaseApi, fetchFn, timeoutMs, currentVersion)
  if (relRes && relRes.status !== 404 && isRecord(relRes.data)) {
    const tagRaw = typeof relRes.data.tag_name === 'string' ? relRes.data.tag_name.trim() : ''
    const parsed = parseSemver(tagRaw)
    if (parsed) {
      const htmlUrl =
        typeof relRes.data.html_url === 'string' && relRes.data.html_url.trim().startsWith('https://')
          ? relRes.data.html_url.trim()
          : `${GITHUB_RELEASES_PAGE_URL}/tag/${encodeURIComponent(tagRaw)}`
      const notes =
        sanitizeReleaseNotes(relRes.data.body) ??
        (typeof relRes.data.name === 'string' && relRes.data.name.trim() ? relRes.data.name.trim() : null)
      return {
        latestVersion: parsed.normalized,
        releaseNotes: notes,
        releaseUrl: htmlUrl,
        source: 'release'
      }
    }
  }

  // 2. Fallback to /tags only when /releases/latest returned 404 (no releases published yet)
  if (!relRes || relRes.status !== 404) {
    return null
  }

  const tagsRes = await fetchJsonWithTimeout(tagsApi, fetchFn, timeoutMs, currentVersion)
  if (!tagsRes || !Array.isArray(tagsRes.data)) return null

  let bestTagName = ''
  let bestParsed: ParsedSemver | null = null
  for (const item of tagsRes.data) {
    if (!isRecord(item) || typeof item.name !== 'string') continue
    const tagName = item.name.trim()
    const parsed = parseSemver(tagName)
    if (!parsed) continue
    if (!bestParsed || compareSemver(parsed.normalized, bestParsed.normalized) > 0) {
      bestParsed = parsed
      bestTagName = tagName
    }
  }

  if (!bestParsed) return null
  return {
    latestVersion: bestParsed.normalized,
    releaseNotes: null,
    releaseUrl: `${GITHUB_RELEASES_PAGE_URL}/tag/${encodeURIComponent(bestTagName)}`,
    source: 'tags'
  }
}

export function buildUpdateInfo(params: {
  currentVersion?: string
  cache: StoredUpdateCache | null
  installInfo: PluginInstallInfo
}): UpdateInfo {
  const currentVersion = params.currentVersion ?? PLUGIN_VERSION
  const latestVersion = params.cache?.latestVersion ?? null
  const updateAvailable = isNewerVersion(latestVersion, currentVersion)
  return {
    currentVersion,
    latestVersion,
    updateAvailable,
    releaseNotes: params.cache?.releaseNotes ?? null,
    releaseUrl: params.cache?.releaseUrl ?? GITHUB_RELEASES_PAGE_URL,
    lastCheckedAt: params.cache?.lastCheckedAt ?? null,
    installKind: params.installInfo.installKind,
    pluginKey: params.installInfo.pluginKey
  }
}

/**
 * Parse `orca plugin list --json` result to find how ModelDeck itself is installed.
 */
export function parseInstalledModelDeckPlugin(pluginListResult: unknown): PluginInstallInfo {
  const fallback: PluginInstallInfo = {
    pluginKey: null,
    installKind: 'unknown',
    installedVersion: null
  }
  if (!isRecord(pluginListResult) || !Array.isArray(pluginListResult.plugins)) {
    return fallback
  }

  const candidates = pluginListResult.plugins.filter(
    (p): p is Record<string, unknown> =>
      isRecord(p) &&
      typeof p.pluginKey === 'string' &&
      (p.pluginKey === 'local.model-deck' ||
        p.pluginKey === 'tonyhe109.model-deck' ||
        p.pluginKey.endsWith('.model-deck'))
  )
  if (candidates.length === 0) return fallback

  // Prefer the actively running instance; otherwise prefer marketplace/non-local over local if only one is active.
  const chosen =
    candidates.find((p) => p.status === 'running') ??
    candidates.find((p) => p.pluginKey === 'tonyhe109.model-deck') ??
    candidates[0]!

  const pluginKey = String(chosen.pluginKey)
  const installedVersion =
    typeof chosen.version === 'string' && chosen.version.trim() ? chosen.version.trim() : null
  const source = isRecord(chosen.source) ? chosen.source : null
  const sourceKind = typeof source?.kind === 'string' ? source.kind.trim().toLowerCase() : ''

  let installKind: PluginInstallKind = 'unknown'
  if (
    pluginKey.startsWith('local.') ||
    sourceKind === 'local-path' ||
    sourceKind === 'local' ||
    sourceKind === 'folder' ||
    sourceKind === 'dev'
  ) {
    installKind = 'local'
  } else if (sourceKind === 'marketplace' || sourceKind === 'catalog') {
    installKind = 'marketplace'
  } else if (sourceKind === 'git') {
    installKind = 'git'
  } else if (pluginKey.includes('.')) {
    installKind = 'marketplace'
  }

  return {
    pluginKey,
    installKind,
    installedVersion
  }
}
