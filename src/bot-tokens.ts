import { execFile } from 'node:child_process'
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import * as zlib from 'node:zlib'
import { getWorkerStrings, type UiLocale } from './i18n.ts'
import type { BotTodayTokens } from './protocol.ts'

export type TokenProviderId = 'antigravity' | 'codex' | 'claude' | 'pi'

export type BotAttributionInput = {
  id: string
  name: string
  agent: string
  folderWorkspaceId?: string | null
  chatSessionId?: string | null
}

export type SessionRecordRow = {
  session_id: string
  workspace_id: string | null
  provider: string | null
  handle_chain: string | null
}

export type BotWorkRow = {
  dispatch_id: string | null
  bot_id: string | null
}

export type DispatchContextRow = {
  id: string | null
  assignee_orca_session_id: string | null
  creator_orca_session_id: string | null
}

export type ParsedTokenEvent = {
  provider: TokenProviderId
  sessionId: string
  requestKey: string
  tsMs: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type CollectBotTokensOptions = {
  appDataDir?: string
  homeDir?: string
  now?: Date
  sqliteBin?: string
  disableCache?: boolean
  locale?: UiLocale
}

const SUPPORTED_ENGINE_IDS = new Set(['antigravity', 'agy', 'codex', 'claude', 'claude-code', 'pi'])

const PROVIDER_MAP: Readonly<Record<string, TokenProviderId>> = {
  antigravity: 'antigravity',
  agy: 'antigravity',
  codex: 'codex',
  claude: 'claude',
  'claude-code': 'claude',
  pi: 'pi'
}

const MAX_NORMAL_LINE_BYTES = 8 * 1024 * 1024
const READ_CHUNK_BYTES = 256 * 1024
const TAIL_KEEP_BYTES = 256 * 1024

type FileCacheEntry = {
  dayKey: string
  mtimeMs: number
  size: number
  events: ParsedTokenEvent[]
}

const parsedFileCache = new Map<string, FileCacheEntry>()
let cachedDayKey = ''

export function clearBotTokenFileCache(): void {
  parsedFileCache.clear()
  cachedDayKey = ''
}

export function resolveLocalDayWindow(now: Date = new Date()): {
  startMs: number
  endMs: number
  dayKey: string
} {
  const year = now.getFullYear()
  const month = now.getMonth()
  const day = now.getDate()
  const start = new Date(year, month, day, 0, 0, 0, 0)
  const pad2 = (n: number) => String(n).padStart(2, '0')
  const dayKey = `${year}-${pad2(month + 1)}-${pad2(day)}`
  return {
    startMs: start.getTime(),
    endMs: now.getTime() + 60_000,
    dayKey
  }
}

export function createEmptyBotTodayTokens(status: 'ok' | 'unavailable' = 'ok'): BotTodayTokens {
  return {
    total: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    calls: 0,
    sources: [],
    status
  }
}

export function isSupportedTokenEngine(agentId: string | null | undefined): boolean {
  if (!agentId) return false
  return SUPPORTED_ENGINE_IDS.has(agentId.trim().toLowerCase())
}

function normalizeProvider(raw: unknown): TokenProviderId | null {
  if (typeof raw !== 'string') return null
  return PROVIDER_MAP[raw.trim().toLowerCase()] ?? null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toSafeNonNegInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 0xffffffff) {
    return null
  }
  return Math.trunc(value)
}

export function parseIsoTimestampMs(raw: unknown): number {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 64) return 0
  // Truncate sub-millisecond fractional digits if present
  const normalized = raw.replace(/\.(\d{3})\d+(?=[Z+-])/g, '.$1')
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

function extractPiSessionIdFromHandle(value: string): string | null {
  if (!value.endsWith('.jsonl')) return value
  const base = value.slice(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1)
  const stem = base.slice(0, -'.jsonl'.length)
  const match = stem.match(/_([0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})$/)
  return match && match[1] ? match[1] : null
}

function extractNativeIdsFromChain(chainRaw: string | null, provider: TokenProviderId): string[] {
  if (!chainRaw || !chainRaw.startsWith('[')) return []
  let chain: unknown
  try {
    chain = JSON.parse(chainRaw)
  } catch {
    return []
  }
  if (!Array.isArray(chain)) return []

  const ids: string[] = []
  for (const link of chain) {
    if (!isRecord(link) || !isRecord(link.handle)) continue
    const handle = link.handle
    const handleProvider = normalizeProvider(handle.agent ?? handle.provider)
    if (handleProvider !== provider) continue
    const rawVal = handle.nativeId ?? handle.threadId ?? handle.sessionId
    if (typeof rawVal !== 'string' || !rawVal || rawVal.length > 4096) continue
    let val = rawVal
    if (provider === 'pi' && val.endsWith('.jsonl')) {
      const parsed = extractPiSessionIdFromHandle(val)
      if (!parsed) continue
      val = parsed
    }
    if (val && !val.includes('/')) {
      ids.push(val)
    }
  }
  return ids
}

export function makeNativeSessionKey(provider: TokenProviderId, nativeId: string): string {
  return `${provider}:${nativeId}`
}

/**
 * Pure session-to-bot attribution builder.
 * Links each native provider session ID unambiguously to a single local bot
 * using direct home chat, bot folder workspace, bot_work dispatches, and
 * orchestration creator dispatches. Shared or unowned sessions are excluded.
 */
export function buildSessionToBotMap(
  bots: readonly BotAttributionInput[],
  sessionRows: readonly SessionRecordRow[],
  botWorkRows: readonly BotWorkRow[],
  dispatchRows: readonly DispatchContextRow[]
): Map<string, string> {
  const knownBotIds = new Set<string>()
  const folderWorkspaceToBots = new Map<string, Set<string>>()
  const directSessionToBots = new Map<string, Set<string>>()

  const addToSetMap = (map: Map<string, Set<string>>, key: string, val: string) => {
    let set = map.get(key)
    if (!set) {
      set = new Set<string>()
      map.set(key, set)
    }
    set.add(val)
  }

  for (const bot of bots) {
    if (!bot.id) continue
    knownBotIds.add(bot.id)
    if (bot.folderWorkspaceId) {
      const cleaned = bot.folderWorkspaceId.replace(/^folder:/, '').trim()
      if (cleaned) {
        addToSetMap(folderWorkspaceToBots, `folder:${cleaned}`, bot.id)
      }
    }
    if (bot.chatSessionId) {
      const chatId = bot.chatSessionId.trim()
      if (chatId) {
        addToSetMap(directSessionToBots, chatId, bot.id)
      }
    }
  }

  for (const row of sessionRows) {
    if (!row.session_id || !row.workspace_id) continue
    const matchedBots = folderWorkspaceToBots.get(row.workspace_id)
    if (matchedBots) {
      for (const botId of matchedBots) {
        addToSetMap(directSessionToBots, row.session_id, botId)
      }
    }
  }

  const dispatchToBots = new Map<string, Set<string>>()
  for (const row of botWorkRows) {
    if (!row.dispatch_id || !row.bot_id || !knownBotIds.has(row.bot_id)) continue
    addToSetMap(dispatchToBots, row.dispatch_id, row.bot_id)
  }

  const workerSessionToBots = new Map<string, Set<string>>()
  for (const row of dispatchRows) {
    if (!row.assignee_orca_session_id) continue
    if (row.id) {
      const fromWork = dispatchToBots.get(row.id)
      if (fromWork) {
        for (const botId of fromWork) {
          addToSetMap(workerSessionToBots, row.assignee_orca_session_id, botId)
        }
      }
    }
    if (row.creator_orca_session_id) {
      const fromCreator = directSessionToBots.get(row.creator_orca_session_id)
      if (fromCreator) {
        for (const botId of fromCreator) {
          addToSetMap(workerSessionToBots, row.assignee_orca_session_id, botId)
        }
      }
    }
  }

  const nativeLinks = new Map<string, Set<string | null>>()
  for (const row of sessionRows) {
    const provider = normalizeProvider(row.provider)
    if (!provider || !row.handle_chain) continue

    const owners = new Set<string>()
    const direct = directSessionToBots.get(row.session_id)
    if (direct) for (const b of direct) owners.add(b)
    const worker = workerSessionToBots.get(row.session_id)
    if (worker) for (const b of worker) owners.add(b)

    const nativeIds = extractNativeIdsFromChain(row.handle_chain, provider)
    for (const nativeId of nativeIds) {
      const key = makeNativeSessionKey(provider, nativeId)
      let set = nativeLinks.get(key)
      if (!set) {
        set = new Set<string | null>()
        nativeLinks.set(key, set)
      }
      if (owners.size === 0) {
        set.add(null)
      } else {
        for (const b of owners) set.add(b)
      }
    }
  }

  const unique = new Map<string, string>()
  for (const [key, owners] of nativeLinks.entries()) {
    if (owners.size === 1 && !owners.has(null)) {
      const [onlyOwner] = owners
      if (onlyOwner) unique.set(key, onlyOwner)
    }
  }
  return unique
}

/**
 * Parse Antigravity transcript_full.jsonl lines into deduplicated token events.
 * Note: In Antigravity transcripts, `input_tokens` is uncached input and
 * `cache_read_tokens` is cached read input, so total input = input_tokens + cache_read_tokens.
 */
export function parseAgyTranscriptLines(
  forEachLine: (cb: (line: string) => void) => void,
  sessionId: string,
  startMs: number,
  endMs: number
): ParsedTokenEvent[] {
  const byStep = new Map<
    number,
    { tsMs: number; uncachedIn: number; output: number; cacheRead: number }
  >()

  forEachLine((line) => {
    if (!line.includes('"output_tokens"')) return
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      return
    }
    if (!isRecord(obj) || obj.source !== 'MODEL') return
    const stepIndex = toSafeNonNegInt(obj.step_index)
    const uncachedIn = toSafeNonNegInt(obj.input_tokens)
    const output = toSafeNonNegInt(obj.output_tokens)
    const cacheRead = toSafeNonNegInt(obj.cache_read_tokens ?? 0)
    if (stepIndex === null || uncachedIn === null || output === null || cacheRead === null) return
    if (uncachedIn === 0 && output === 0 && cacheRead === 0) return

    const tsMs = parseIsoTimestampMs(obj.created_at)
    if (!tsMs) return
    // Later emission for the same step_index overwrites partial step output
    byStep.set(stepIndex, { tsMs, uncachedIn, output, cacheRead })
  })

  const events: ParsedTokenEvent[] = []
  for (const [stepIndex, rec] of byStep.entries()) {
    if (rec.tsMs < startMs || rec.tsMs > endMs) continue
    events.push({
      provider: 'antigravity',
      sessionId,
      requestKey: `agy:${sessionId}:${stepIndex}`,
      tsMs: rec.tsMs,
      input: rec.uncachedIn + rec.cacheRead,
      output: rec.output,
      cacheRead: rec.cacheRead,
      cacheWrite: 0
    })
  }
  return events
}

export function parseAgyTranscriptContent(
  content: string,
  sessionId: string,
  startMs: number,
  endMs: number
): ParsedTokenEvent[] {
  return parseAgyTranscriptLines(
    (cb) => {
      for (const line of content.split('\n')) {
        if (line) cb(line)
      }
    },
    sessionId,
    startMs,
    endMs
  )
}

type CodexUsageTuple = readonly [number, number, number, number]

function parseCodexUsageObj(raw: unknown): CodexUsageTuple | null {
  if (!isRecord(raw)) return null
  const inp = toSafeNonNegInt(raw.input_tokens)
  const out = toSafeNonNegInt(raw.output_tokens)
  const cached = toSafeNonNegInt(raw.cached_input_tokens ?? 0)
  const written = toSafeNonNegInt(raw.cache_write_input_tokens ?? 0)
  if (inp === null || out === null || cached === null || written === null) return null
  return [inp, out, cached, written]
}

function sameUsageTuple(a: CodexUsageTuple | null, b: CodexUsageTuple | null): boolean {
  if (!a || !b) return false
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3]
}

function nonZeroUsageTuple(u: CodexUsageTuple): boolean {
  return u[0] > 0 || u[1] > 0 || u[2] > 0 || u[3] > 0
}

function safeShortString(val: unknown): string {
  return typeof val === 'string' && val.length <= 512 ? val : ''
}

const CODEX_RELEVANT_RE =
  /"type"\s*:\s*"(?:token_usage_record|token_count|compacted|turn_context|task_started|session_meta)"/

/**
 * Parse Codex rollout JSONL events into deduplicated token events.
 * Handles both `token_usage_record` and legacy `event_msg:token_count` (and `compacted`)
 * without double-counting complementary events or cached input tokens.
 */
export function parseCodexRolloutLines(
  forEachLine: (cb: (line: string) => void) => void,
  fallbackSessionId: string,
  startMs: number,
  endMs: number
): ParsedTokenEvent[] {
  let sessionId = ''
  let turnId = ''
  let counter: CodexUsageTuple | null = null
  let pending: { turnId: string; usage: CodexUsageTuple; isCount: boolean } | null = null

  const responses = new Map<string, { index: number; tsMs: number }>()
  const rows: Array<{
    requestKey: string
    tsMs: number
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
  }> = []

  forEachLine((line) => {
    if (!CODEX_RELEVANT_RE.test(line.slice(0, 512))) return
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      return
    }
    if (!isRecord(obj) || !isRecord(obj.payload)) return
    const kind = safeShortString(obj.type)
    const p = obj.payload

    if (kind === 'session_meta') {
      if (!sessionId) {
        sessionId = safeShortString(p.session_id) || safeShortString(p.id) || fallbackSessionId
      }
      return
    }

    const sub = kind === 'event_msg' ? safeShortString(p.type) : ''
    if (kind === 'turn_context' || sub === 'task_started') {
      const nextTurn = safeShortString(p.turn_id) || turnId
      if (nextTurn !== turnId) pending = null
      turnId = nextTurn
      return
    }

    if (kind !== 'compacted' && kind !== 'token_usage_record' && sub !== 'token_count') {
      return
    }

    const tsMs = parseIsoTimestampMs(obj.timestamp)
    if (!tsMs) return

    const isCount = sub === 'token_count'
    let usage: CodexUsageTuple | null = null
    let activeTurn = turnId
    let requestKey = ''

    if (isCount) {
      const info = isRecord(p.info) ? p.info : null
      if (!info) return
      const total = parseCodexUsageObj(info.total_token_usage)
      const last = parseCodexUsageObj(info.last_token_usage)
      if (!total || sameUsageTuple(total, counter)) return

      if (last) {
        usage = last
      } else if (
        counter &&
        total[0] >= counter[0] &&
        total[1] >= counter[1] &&
        total[2] >= counter[2] &&
        total[3] >= counter[3]
      ) {
        usage = [
          total[0] - counter[0],
          total[1] - counter[1],
          total[2] - counter[2],
          total[3] - counter[3]
        ]
      } else {
        usage = total
      }
      counter = total
      if (!usage || !nonZeroUsageTuple(usage)) return
      activeTurn = safeShortString(p.turn_id) || turnId
      requestKey = `codex:count:${activeTurn || sessionId || fallbackSessionId}:${tsMs}:${total.join(',')}`
    } else {
      let recordPayload: Record<string, unknown> = p
      if (kind === 'compacted') {
        const latest = isRecord(p.latest_token_usage_record) ? p.latest_token_usage_record : null
        if (!latest || latest.response_id !== p.compaction_response_id) return
        recordPayload = latest
      }
      const responseId = safeShortString(recordPayload.response_id)
      usage = parseCodexUsageObj(recordPayload.usage)
      if (!responseId || !usage || !nonZeroUsageTuple(usage)) return
      activeTurn = safeShortString(recordPayload.turn_id) || turnId
      requestKey = `codex:resp:${responseId}`
    }

    // In Codex, usage[0] (input_tokens) already includes cached_input_tokens and cache_write_input_tokens
    const [rawInput, output, cacheRead, cacheWrite] = usage
    const input = Math.max(rawInput, cacheRead + cacheWrite)

    if (!isCount) {
      const existing = responses.get(requestKey)
      if (existing) {
        if (tsMs > existing.tsMs) {
          const prev = rows[existing.index]
          if (prev) {
            rows[existing.index] = {
              requestKey,
              tsMs: prev.tsMs,
              input,
              output,
              cacheRead,
              cacheWrite
            }
          }
          responses.set(requestKey, { index: existing.index, tsMs })
        }
        return
      }
    }

    // Merge complementary adjacent token_usage_record <-> token_count pair
    if (
      pending &&
      kind !== 'compacted' &&
      pending.turnId === activeTurn &&
      pending.isCount !== isCount &&
      sameUsageTuple(pending.usage, usage)
    ) {
      const prevIdx = rows.length - 1
      if (prevIdx >= 0 && !isCount) {
        const prev = rows[prevIdx]!
        rows[prevIdx] = {
          requestKey,
          tsMs: prev.tsMs,
          input,
          output,
          cacheRead,
          cacheWrite
        }
        responses.set(requestKey, { index: prevIdx, tsMs })
      }
      pending = null
      return
    }

    pending = kind !== 'compacted' ? { turnId: activeTurn, usage, isCount } : null
    if (!isCount) {
      responses.set(requestKey, { index: rows.length, tsMs })
    }
    rows.push({
      requestKey,
      tsMs,
      input,
      output,
      cacheRead,
      cacheWrite
    })
  })

  const resolvedSession = sessionId || fallbackSessionId
  const out: ParsedTokenEvent[] = []
  for (const row of rows) {
    if (row.tsMs < startMs || row.tsMs > endMs) continue
    out.push({
      provider: 'codex',
      sessionId: resolvedSession,
      requestKey: row.requestKey,
      tsMs: row.tsMs,
      input: row.input,
      output: row.output,
      cacheRead: row.cacheRead,
      cacheWrite: row.cacheWrite
    })
  }
  return out
}

export function parseCodexRolloutContent(
  content: string,
  fallbackSessionId: string,
  startMs: number,
  endMs: number
): ParsedTokenEvent[] {
  return parseCodexRolloutLines(
    (cb) => {
      for (const line of content.split('\n')) {
        if (line) cb(line)
      }
    },
    fallbackSessionId,
    startMs,
    endMs
  )
}

/**
 * Parse Claude Code session JSONL lines with streaming message/requestId dedup.
 */
export function parseClaudeJsonlContent(
  content: string,
  fallbackSessionId: string,
  startMs: number,
  endMs: number
): ParsedTokenEvent[] {
  const replies = new Map<
    string,
    {
      msgKey: string
      reqId: string
      event: ParsedTokenEvent
    }
  >()
  const byMessage = new Map<string, Set<string>>()

  let seq = 0
  for (const line of content.split('\n')) {
    if (!line || !line.includes('"usage"')) continue
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(row) || row.type !== 'assistant' || !isRecord(row.message)) continue
    const msg = row.message
    const usage = isRecord(msg.usage) ? msg.usage : null
    if (!usage) continue
    const tsMs = parseIsoTimestampMs(row.timestamp)
    if (!tsMs) continue

    const inp = toSafeNonNegInt(usage.input_tokens ?? 0)
    const out = toSafeNonNegInt(usage.output_tokens ?? 0)
    const cacheRead = toSafeNonNegInt(usage.cache_read_input_tokens ?? 0)
    const cacheWrite = toSafeNonNegInt(usage.cache_creation_input_tokens ?? 0)
    if (inp === null || out === null || cacheRead === null || cacheWrite === null) continue
    if (inp === 0 && out === 0 && cacheRead === 0 && cacheWrite === 0) continue
    if (msg.model === '<synthetic>') continue

    const mid = typeof msg.id === 'string' ? msg.id : ''
    const reqId = typeof row.requestId === 'string' ? row.requestId : ''
    if (mid && reqId) {
      let set = byMessage.get(mid)
      if (!set) {
        set = new Set<string>()
        byMessage.set(mid, set)
      }
      set.add(reqId)
    }

    const msgKey = mid || (typeof row.uuid === 'string' && row.uuid) || reqId || String(seq++)
    const sessionId =
      typeof row.sessionId === 'string' && row.sessionId ? row.sessionId : fallbackSessionId
    const compositeKey = `${msgKey}|${reqId}`
    replies.set(compositeKey, {
      msgKey,
      reqId,
      event: {
        provider: 'claude',
        sessionId,
        requestKey: `claude:${compositeKey}`,
        tsMs,
        input: inp + cacheRead + cacheWrite,
        output: out,
        cacheRead,
        cacheWrite
      }
    })
  }

  const events: ParsedTokenEvent[] = []
  for (const entry of replies.values()) {
    if (!entry.reqId && byMessage.has(entry.msgKey)) continue
    if (entry.event.tsMs < startMs || entry.event.tsMs > endMs) continue
    events.push(entry.event)
  }
  return events
}

/**
 * Parse Pi agent session JSONL lines.
 */
export function parsePiJsonlContent(
  content: string,
  fallbackSessionId: string,
  startMs: number,
  endMs: number
): ParsedTokenEvent[] {
  let sessionId = fallbackSessionId
  let sinceMs = 0
  const events: ParsedTokenEvent[] = []
  let seq = 0

  for (const line of content.split('\n')) {
    if (!line || (!line.includes('"usage"') && !line.includes('"session"'))) continue
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(row)) continue
    const kind = typeof row.type === 'string' ? row.type : ''
    const tsMs = parseIsoTimestampMs(row.timestamp)
    if (kind === 'session') {
      if (typeof row.id === 'string' && row.id) sessionId = row.id
      if (row.parentSession && tsMs) sinceMs = tsMs
      continue
    }

    let container: Record<string, unknown> | null = null
    if (kind === 'message') {
      if (isRecord(row.message) && row.message.role === 'assistant') {
        container = row.message
      }
    } else if (
      kind === 'usage' ||
      kind === 'model_usage' ||
      kind === 'compaction' ||
      kind === 'branch_summary'
    ) {
      container = row
    }
    if (!container || !isRecord(container.usage)) continue

    const u = container.usage
    const inp = toSafeNonNegInt(u.input ?? 0)
    const out = toSafeNonNegInt(u.output ?? 0)
    const cacheRead = toSafeNonNegInt(u.cacheRead ?? 0)
    const cacheWrite = toSafeNonNegInt(u.cacheWrite ?? 0)
    if (inp === null || out === null || cacheRead === null || cacheWrite === null) continue
    if (inp === 0 && out === 0 && cacheRead === 0 && cacheWrite === 0) continue
    if (!tsMs || tsMs < sinceMs || tsMs < startMs || tsMs > endMs) continue

    const rowId = typeof row.id === 'string' && row.id ? row.id : String(seq++)
    events.push({
      provider: 'pi',
      sessionId,
      requestKey: `pi:${sessionId}:${rowId}:${tsMs}`,
      tsMs,
      input: inp + cacheRead + cacheWrite,
      output: out,
      cacheRead,
      cacheWrite
    })
  }

  return events
}

/**
 * Stream a potentially large UTF-8 JSONL file in 256KB chunks without allocating
 * the whole file in memory. Handles giant Codex `compacted` lines by keeping
 * the leading payload prefix and trailing `compaction_response_id` section.
 */
function streamJsonlFileLines(
  filePath: string,
  onLine: (line: string) => void,
  options?: { handleCompactedOversize?: boolean }
): void {
  const handleCompacted = Boolean(options?.handleCompactedOversize)
  const fd = openSync(filePath, 'r')
  const readBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES)
  let pending: Buffer = Buffer.alloc(0)
  let oversizeHead: Buffer | null = null

  const emitRaw = (raw: Buffer) => {
    if (oversizeHead !== null) {
      const prefix = oversizeHead.toString('utf8')
      oversizeHead = null
      if (!handleCompacted || !/"type"\s*:\s*"compacted"/.test(prefix)) return
      const payloadMatch = /"payload"\s*:\s*\{/.exec(prefix)
      const tailText = raw.toString('utf8')
      const compactionMatch = /"compaction_response_id"\s*:/.exec(tailText)
      if (payloadMatch && compactionMatch) {
        onLine(
          prefix.slice(0, payloadMatch.index + payloadMatch[0].length) +
            tailText.slice(compactionMatch.index)
        )
      }
      return
    }
    if (raw.length === 0) return
    onLine(raw.toString('utf8'))
  }

  try {
    while (true) {
      const bytesRead = readSync(fd, readBuf, 0, READ_CHUNK_BYTES, null)
      if (bytesRead <= 0) break
      const chunk = bytesRead === READ_CHUNK_BYTES ? readBuf : readBuf.subarray(0, bytesRead)
      let start = 0
      while (true) {
        const nl = chunk.indexOf(0x0a, start)
        if (nl === -1) break
        const slice = chunk.subarray(start, nl)
        if (pending.length > 0) {
          const combined = Buffer.concat([pending, slice])
          pending = Buffer.alloc(0)
          emitRaw(combined)
        } else {
          emitRaw(slice)
        }
        start = nl + 1
      }
      if (start < chunk.length) {
        const remainder = chunk.subarray(start)
        pending = pending.length > 0 ? Buffer.concat([pending, remainder]) : Buffer.from(remainder)
        if (pending.length > MAX_NORMAL_LINE_BYTES) {
          if (oversizeHead === null) {
            oversizeHead = Buffer.from(pending.subarray(0, 512))
          }
          pending = Buffer.from(pending.subarray(Math.max(0, pending.length - TAIL_KEEP_BYTES)))
        }
      }
    }
    if (pending.length > 0) {
      emitRaw(pending)
    }
  } finally {
    closeSync(fd)
  }
}

function readFirstLineQuick(filePath: string, maxBytes = 8192): string {
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(maxBytes)
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0)
    if (bytesRead <= 0) return ''
    const slice = buf.subarray(0, bytesRead)
    const nl = slice.indexOf(0x0a)
    return (nl >= 0 ? slice.subarray(0, nl) : slice).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

export function buildReadOnlySqliteUri(dbPath: string, forceImmutable = false): string {
  const abs = resolve(dbPath)
  const encodedPath = encodeURI(abs).replace(/#/g, '%23').replace(/\?/g, '%3F')
  if (forceImmutable) {
    return `file://${encodedPath}?mode=ro&immutable=1`
  }
  const wal = `${abs}-wal`
  const shm = `${abs}-shm`
  const hasWal = existsSync(wal)
  const hasShm = existsSync(shm)
  if (hasWal && hasShm) {
    return `file://${encodedPath}?mode=ro`
  }
  // Never mark immutable when a non-empty WAL exists without -shm
  if (hasWal) {
    try {
      if (statSync(wal).size > 0) {
        return `file://${encodedPath}?mode=ro`
      }
    } catch {
      // Fall through to mode=ro
    }
  }
  return `file://${encodedPath}?mode=ro&immutable=1`
}

function runSqliteCli(
  sqliteBin: string,
  args: readonly string[]
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      sqliteBin,
      args,
      { encoding: 'utf8', timeout: 10000, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          rejectPromise(new Error((stderr || stdout || err.message || 'sqlite3 query failed').trim()))
          return
        }
        resolvePromise(stdout)
      }
    )
  })
}

export async function querySqliteRawReadOnly(
  sqliteBin: string,
  dbPath: string,
  sql: string,
  jsonMode = false
): Promise<string> {
  if (!existsSync(dbPath)) return ''
  const uri = buildReadOnlySqliteUri(dbPath)
  const baseArgs = jsonMode ? ['-readonly', '-json'] : ['-readonly']
  try {
    return await runSqliteCli(sqliteBin, [...baseArgs, uri, sql])
  } catch (firstErr) {
    // Handle transient WAL checkpoint transition between stat and sqlite open
    const abs = resolve(dbPath)
    const wal = `${abs}-wal`
    const walHasData = existsSync(wal) && (() => {
      try { return statSync(wal).size > 0 } catch { return true }
    })()
    const usedImmutable = uri.includes('immutable=1')
    if (!usedImmutable && !walHasData) {
      return await runSqliteCli(sqliteBin, [
        ...baseArgs,
        buildReadOnlySqliteUri(dbPath, true),
        sql
      ])
    }
    if (usedImmutable) {
      const encodedPath = encodeURI(abs).replace(/#/g, '%23').replace(/\?/g, '%3F')
      return await runSqliteCli(sqliteBin, [...baseArgs, `file://${encodedPath}?mode=ro`, sql])
    }
    throw firstErr
  }
}

async function querySqliteJsonReadOnly<T>(
  sqliteBin: string,
  dbPath: string,
  sql: string
): Promise<T[]> {
  const stdout = await querySqliteRawReadOnly(sqliteBin, dbPath, sql, true)
  const trimmed = stdout.trim()
  if (!trimmed) return []
  const parsed: unknown = JSON.parse(trimmed)
  return Array.isArray(parsed) ? (parsed as T[]) : []
}

function baseName(p: string): string {
  const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  return idx >= 0 ? p.slice(idx + 1) : p
}

function isNonSymlinkDir(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath)
    return st.isDirectory() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

function isNonSymlinkFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath)
    return st.isFile() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

function listImmediateSubdirs(dirPath: string): string[] {
  if (!isNonSymlinkDir(dirPath)) return []
  try {
    return readdirSync(dirPath, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.isSymbolicLink())
      .map((d) => join(dirPath, d.name))
  } catch {
    return []
  }
}

function walkFilesMatching(
  baseDir: string,
  predicate: (name: string) => boolean,
  maxDepth = 5
): string[] {
  const out: string[] = []
  if (!isNonSymlinkDir(baseDir)) return out

  const visit = (dir: string, depth: number) => {
    if (depth > maxDepth) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(full, depth + 1)
      } else if (entry.isFile() && predicate(entry.name)) {
        out.push(full)
      }
    }
  }
  visit(baseDir, 0)
  return out
}

function extractCodexCandidateSessionIds(filePath: string, fileName: string): string[] {
  const ids: string[] = []
  const uuidMatch = fileName.match(
    /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl(?:\.zst)?$/
  )
  if (uuidMatch && uuidMatch[1]) {
    ids.push(uuidMatch[1])
  }
  if (!fileName.endsWith('.zst')) {
    try {
      const firstLine = readFirstLineQuick(filePath, 4096)
      if (firstLine && firstLine.includes('"session_meta"')) {
        const parsed: unknown = JSON.parse(firstLine)
        if (isRecord(parsed) && isRecord(parsed.payload)) {
          const sid = safeShortString(parsed.payload.session_id)
          const id = safeShortString(parsed.payload.id)
          if (sid && !ids.includes(sid)) ids.push(sid)
          if (id && !ids.includes(id)) ids.push(id)
        }
      }
    } catch {
      // Ignore malformed header lines
    }
  }
  return ids
}

function getCachedOrParse(
  filePath: string,
  dayKey: string,
  mtimeMs: number,
  size: number,
  disableCache: boolean,
  parseFn: () => ParsedTokenEvent[]
): ParsedTokenEvent[] {
  if (!disableCache) {
    if (cachedDayKey !== dayKey) {
      parsedFileCache.clear()
      cachedDayKey = dayKey
    }
    const hit = parsedFileCache.get(filePath)
    if (hit && hit.dayKey === dayKey && hit.mtimeMs === mtimeMs && hit.size === size) {
      return hit.events
    }
  }
  const events = parseFn()
  if (!disableCache) {
    parsedFileCache.set(filePath, { dayKey, mtimeMs, size, events })
  }
  return events
}

function defaultSqliteBin(): string {
  if (process.platform === 'darwin' && existsSync('/usr/bin/sqlite3')) {
    return '/usr/bin/sqlite3'
  }
  return 'sqlite3'
}

function defaultAppDataDir(homeDir: string): string {
  const custom = process.env.ORCA_APP_DATA_DIR?.trim() || process.env.ORCA_USER_DATA_PATH?.trim()
  if (custom) return custom
  if (process.platform === 'darwin') {
    return join(homeDir, 'Library', 'Application Support', 'orca')
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(homeDir, 'AppData', 'Roaming')
    return join(appData, 'orca')
  }
  const xdg = process.env.XDG_CONFIG_HOME || join(homeDir, '.config')
  return join(xdg, 'orca')
}

/**
 * Collect today's local-timezone token usage per Orca Bot across local
 * Antigravity, Codex, Claude Code, and Pi session files (read-only).
 */
export async function collectBotTodayTokens(
  bots: readonly BotAttributionInput[],
  options?: CollectBotTokensOptions
): Promise<{ byBotId: Map<string, BotTodayTokens>; warnings: string[] }> {
  const warnings: string[] = []
  const byBotId = new Map<string, BotTodayTokens>()
  const botById = new Map<string, BotAttributionInput>()
  for (const bot of bots) {
    botById.set(bot.id, bot)
    byBotId.set(bot.id, createEmptyBotTodayTokens('ok'))
  }
  if (bots.length === 0) {
    return { byBotId, warnings }
  }

  const homeDir = options?.homeDir ?? homedir()
  const appDataDir = options?.appDataDir ?? defaultAppDataDir(homeDir)
  const sqliteBin = options?.sqliteBin ?? defaultSqliteBin()
  const disableCache = Boolean(options?.disableCache)
  const strings = getWorkerStrings(options?.locale ?? 'en')
  const { startMs, endMs, dayKey } = resolveLocalDayWindow(options?.now ?? new Date())

  const asdDb = join(appDataDir, 'agent-session-domain.db')
  const botWorkDb = join(appDataDir, 'bot-work.sqlite')
  const orchDb = join(appDataDir, 'orchestration.db')

  if (!existsSync(asdDb)) {
    for (const bot of bots) {
      byBotId.set(bot.id, createEmptyBotTodayTokens('unavailable'))
    }
    return { byBotId, warnings }
  }

  let sessionRows: SessionRecordRow[] = []
  let botWorkRows: BotWorkRow[] = []
  let dispatchRows: DispatchContextRow[] = []

  try {
    const [sessionsRes, botWorkRes, dispatchRes] = await Promise.allSettled([
      querySqliteJsonReadOnly<SessionRecordRow>(
        sqliteBin,
        asdDb,
        `SELECT session_id,
                CASE WHEN json_extract(record_json,'$.location.workspaceId') LIKE 'folder:%'
                     THEN json_extract(record_json,'$.location.workspaceId') END AS workspace_id,
                json_extract(record_json,'$.provider') AS provider,
                json_extract(record_json,'$.providerHandleChain') AS handle_chain
         FROM agent_session_records
         WHERE json_valid(record_json)
           AND json_extract(record_json,'$.location.executionHostId') = 'local'
           AND json_extract(record_json,'$.location.wslDistro') IS NULL;`
      ),
      existsSync(botWorkDb)
        ? querySqliteJsonReadOnly<BotWorkRow>(
            sqliteBin,
            botWorkDb,
            `SELECT dispatch_id, bot_id FROM bot_work WHERE host = 'local';`
          )
        : Promise.resolve([]),
      existsSync(orchDb)
        ? querySqliteJsonReadOnly<DispatchContextRow>(
            sqliteBin,
            orchDb,
            `SELECT id, assignee_orca_session_id, creator_orca_session_id
             FROM dispatch_contexts
             WHERE assignee_orca_session_id IS NOT NULL;`
          )
        : Promise.resolve([])
    ])

    if (sessionsRes.status === 'fulfilled') {
      sessionRows = sessionsRes.value
    } else {
      for (const bot of bots) {
        byBotId.set(bot.id, createEmptyBotTodayTokens('unavailable'))
      }
      warnings.push(
        strings.warnTokenIndexFailed(
          sessionsRes.reason instanceof Error ? sessionsRes.reason.message : String(sessionsRes.reason)
        )
      )
      return { byBotId, warnings }
    }

    if (botWorkRes.status === 'fulfilled') {
      botWorkRows = botWorkRes.value
    }
    if (dispatchRes.status === 'fulfilled') {
      dispatchRows = dispatchRes.value
    }
  } catch (error) {
    for (const bot of bots) {
      byBotId.set(bot.id, createEmptyBotTodayTokens('unavailable'))
    }
    warnings.push(strings.warnTokenCollectFailed(error instanceof Error ? error.message : String(error)))
    return { byBotId, warnings }
  }

  const sessionToBot = buildSessionToBotMap(bots, sessionRows, botWorkRows, dispatchRows)
  const seenRequests = new Set<string>()
  const sourcesByBot = new Map<string, Set<string>>()

  const recordEvent = (ev: ParsedTokenEvent) => {
    const botId = sessionToBot.get(makeNativeSessionKey(ev.provider, ev.sessionId))
    if (!botId) return
    if (seenRequests.has(ev.requestKey)) return
    seenRequests.add(ev.requestKey)

    const acc = byBotId.get(botId)
    if (!acc) return
    acc.input += ev.input
    acc.output += ev.output
    acc.cacheRead += ev.cacheRead
    acc.cacheWrite += ev.cacheWrite
    acc.total += ev.input + ev.output
    acc.calls += 1

    let srcSet = sourcesByBot.get(botId)
    if (!srcSet) {
      srcSet = new Set<string>()
      sourcesByBot.set(botId, srcSet)
    }
    srcSet.add(ev.provider)
  }

  // 1. Antigravity local transcripts (brain/<sid>/.system_generated/logs/transcript_full.jsonl)
  const agyRoots: string[] = [
    join(homeDir, '.gemini', 'antigravity-cli'),
    join(homeDir, '.gemini', 'antigravity-acp'),
    join(appDataDir, 'antigravity-agy-chat', 'antigravity-acp'),
    join(appDataDir, 'antigravity-chat', 'antigravity-acp')
  ]
  const agySessionsDir = join(appDataDir, 'agy-sessions')
  for (const slotDir of listImmediateSubdirs(agySessionsDir)) {
    const slotName = baseName(slotDir)
    if (/^[0-9a-f]{32}$/.test(slotName)) {
      agyRoots.push(slotDir)
    }
  }

  const agyCandidates: Array<{ path: string; sid: string; mtimeMs: number; size: number }> = []
  for (const root of agyRoots) {
    const brainDir = join(root, 'brain')
    if (!isNonSymlinkDir(brainDir)) continue
    for (const sidDir of listImmediateSubdirs(brainDir)) {
      const sid = baseName(sidDir)
      if (!sid || !sessionToBot.has(makeNativeSessionKey('antigravity', sid))) continue
      const transcriptPath = join(sidDir, '.system_generated', 'logs', 'transcript_full.jsonl')
      if (!isNonSymlinkFile(transcriptPath)) continue
      try {
        const st = statSync(transcriptPath)
        if (st.mtimeMs < startMs) continue
        agyCandidates.push({ path: transcriptPath, sid, mtimeMs: st.mtimeMs, size: st.size })
      } catch {
        // Ignore transient stat error
      }
    }
  }
  // Prefer newest copy when a conversation exists in multiple slots
  agyCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const item of agyCandidates) {
    try {
      const events = getCachedOrParse(
        item.path,
        dayKey,
        item.mtimeMs,
        item.size,
        disableCache,
        () =>
          parseAgyTranscriptLines(
            (cb) => streamJsonlFileLines(item.path, cb),
            item.sid,
            startMs,
            endMs
          )
      )
      for (const ev of events) recordEvent(ev)
    } catch {
      // Skip unreadable transcript gracefully
    }
  }

  // 2. Codex rollout files
  const codexRoots: string[] = [
    join(homeDir, '.codex'),
    join(appDataDir, 'codex-runtime-home', 'home')
  ]
  const codexAccountsDir = join(appDataDir, 'codex-accounts')
  for (const accDir of listImmediateSubdirs(codexAccountsDir)) {
    codexRoots.push(join(accDir, 'home'))
  }
  const seenCodexInodes = new Set<string>()
  for (const root of codexRoots) {
    for (const sub of ['sessions', 'archived_sessions']) {
      const base = join(root, sub)
      const files = walkFilesMatching(
        base,
        (name) => name.startsWith('rollout-') && (name.endsWith('.jsonl') || name.endsWith('.jsonl.zst')),
        5
      )
      for (const filePath of files) {
        try {
          const st = statSync(filePath)
          const inodeKey = `${st.dev}:${st.ino}`
          if (seenCodexInodes.has(inodeKey)) continue
          seenCodexInodes.add(inodeKey)
          if (Math.max(st.mtimeMs, st.ctimeMs) < startMs) continue

          const fileName = baseName(filePath)
          const candidateIds = extractCodexCandidateSessionIds(filePath, fileName)
          const isBotSession =
            candidateIds.length > 0 &&
            candidateIds.some((id) => sessionToBot.has(makeNativeSessionKey('codex', id)))
          if (!isBotSession) continue

          const fallbackSid = candidateIds[0] ?? fileName.split('.jsonl')[0] ?? fileName
          const events = getCachedOrParse(
            filePath,
            dayKey,
            st.mtimeMs,
            st.size,
            disableCache,
            () => {
              if (filePath.endsWith('.jsonl.zst')) {
                if (typeof zlib.zstdDecompressSync !== 'function') return []
                const decompressed = zlib.zstdDecompressSync(readFileSync(filePath))
                return parseCodexRolloutContent(
                  decompressed.toString('utf8'),
                  fallbackSid,
                  startMs,
                  endMs
                )
              }
              return parseCodexRolloutLines(
                (cb) => streamJsonlFileLines(filePath, cb, { handleCompactedOversize: true }),
                fallbackSid,
                startMs,
                endMs
              )
            }
          )
          for (const ev of events) recordEvent(ev)
        } catch {
          // Skip unreadable or rotating Codex rollout file
        }
      }
    }
  }

  // 3. Claude Code local JSONL sessions
  const claudeRoots: string[] = [join(homeDir, '.claude', 'projects')]
  const claudeProfilesDir = join(appDataDir, 'claude-profiles')
  for (const profDir of listImmediateSubdirs(claudeProfilesDir)) {
    claudeRoots.push(join(profDir, 'home', 'projects'))
  }
  const seenClaudeInodes = new Set<string>()
  for (const root of claudeRoots) {
    const files = walkFilesMatching(root, (name) => name.endsWith('.jsonl'), 5)
    for (const filePath of files) {
      try {
        const st = statSync(filePath)
        const inodeKey = `${st.dev}:${st.ino}`
        if (seenClaudeInodes.has(inodeKey)) continue
        seenClaudeInodes.add(inodeKey)
        if (st.mtimeMs < startMs) continue

        const fileName = baseName(filePath)
        const stem = fileName.slice(0, -'.jsonl'.length)
        if (!sessionToBot.has(makeNativeSessionKey('claude', stem))) continue

        const events = getCachedOrParse(filePath, dayKey, st.mtimeMs, st.size, disableCache, () =>
          parseClaudeJsonlContent(readFileSync(filePath, 'utf8'), stem, startMs, endMs)
        )
        for (const ev of events) recordEvent(ev)
      } catch {
        // Ignore unreadable Claude session file
      }
    }
  }

  // 4. Pi local JSONL sessions
  const piRoot = join(homeDir, '.pi', 'agent', 'sessions')
  const piFiles = walkFilesMatching(piRoot, (name) => name.endsWith('.jsonl'), 5)
  for (const filePath of piFiles) {
    try {
      const st = statSync(filePath)
      if (st.mtimeMs < startMs) continue
      const fileName = baseName(filePath)
      const piSid = extractPiSessionIdFromHandle(fileName)
      if (!piSid || !sessionToBot.has(makeNativeSessionKey('pi', piSid))) continue

      const events = getCachedOrParse(filePath, dayKey, st.mtimeMs, st.size, disableCache, () =>
        parsePiJsonlContent(readFileSync(filePath, 'utf8'), piSid, startMs, endMs)
      )
      for (const ev of events) recordEvent(ev)
    } catch {
      // Ignore unreadable Pi session file
    }
  }

  // Finalize sources and mark bots on unsupported engines with zero recorded calls as unavailable
  for (const [botId, acc] of byBotId.entries()) {
    const srcSet = sourcesByBot.get(botId)
    acc.sources = srcSet ? [...srcSet].sort() : []
    const bot = botById.get(botId)
    if (acc.calls === 0 && bot && !isSupportedTokenEngine(bot.agent)) {
      acc.status = 'unavailable'
    }
  }

  return { byBotId, warnings }
}
