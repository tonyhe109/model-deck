import type { BotSoulSource, BotTodayTokensStatus, EffortOption } from './protocol.ts'

export const HOVER_CARD_OPEN_DELAY_MS = 380
export const HOVER_CARD_CLOSE_DELAY_MS = 150
export const SOUL_ONE_LINER_MAX_CHARS = 62

export type EffortMeta = {
  level: number
  totalDots: number
  label: string
  fullLabel: string
}

type CanonicalEffortSpec = {
  rank: number
  label: string
  fullLabel: string
}

const CANONICAL_EFFORTS: Readonly<Record<string, CanonicalEffortSpec>> = {
  off: { rank: 0, label: 'Off', fullLabel: 'Off' },
  none: { rank: 0, label: 'Off', fullLabel: 'Off' },
  minimal: { rank: 1, label: 'Low', fullLabel: 'Low' },
  low: { rank: 1, label: 'Low', fullLabel: 'Low' },
  medium: { rank: 2, label: 'Med', fullLabel: 'Medium' },
  med: { rank: 2, label: 'Med', fullLabel: 'Medium' },
  normal: { rank: 2, label: 'Med', fullLabel: 'Medium' },
  high: { rank: 3, label: 'High', fullLabel: 'High' },
  xhigh: { rank: 4, label: 'Extra', fullLabel: 'Extra high' },
  extra: { rank: 4, label: 'Extra', fullLabel: 'Extra high' },
  extra_high: { rank: 4, label: 'Extra', fullLabel: 'Extra high' },
  'extra-high': { rank: 4, label: 'Extra', fullLabel: 'Extra high' },
  max: { rank: 5, label: 'Max', fullLabel: 'Max' },
  highest: { rank: 5, label: 'Max', fullLabel: 'Max' },
  ultra: { rank: 6, label: 'Ultra', fullLabel: 'Ultra' },
  persistent: { rank: 7, label: 'Persist', fullLabel: 'Persistent' }
}

/**
 * Resolve semantic reasoning effort rank, dot scale (4..7 dots), short label,
 * and full label. Classic <=4-tier models (`low/medium/high/xhigh` or
 * `low/medium/high/max`) keep a compact 4-dot scale, while 5..7-tier models
 * (e.g. `max`, `ultra`, `persistent`) and custom dynamic effort lists scale
 * monotonically without collapsing higher tiers into `level: 2`.
 */
export function getEffortMeta(
  effortVal: string | null | undefined,
  modelEfforts?: ReadonlyArray<string | EffortOption> | null
): EffortMeta {
  const raw = String(effortVal ?? '').trim()
  const lower = raw.toLowerCase()
  if (!lower) {
    return { level: 0, totalDots: 4, label: 'Auto', fullLabel: 'Auto' }
  }
  if (lower === 'off' || lower === 'none') {
    return { level: 0, totalDots: 4, label: 'Off', fullLabel: 'Off' }
  }

  const activeEfforts: Array<{ value: string; lower: string; label: string }> = []
  if (Array.isArray(modelEfforts)) {
    for (const item of modelEfforts) {
      const val = typeof item === 'string' ? item.trim() : String(item?.value ?? '').trim()
      const low = val.toLowerCase()
      if (!low || low === 'off' || low === 'none') continue
      const lbl = typeof item === 'string' ? val : String(item?.label ?? '').trim() || val
      activeEfforts.push({ value: val, lower: low, label: lbl })
    }
  }

  const canonical = CANONICAL_EFFORTS[lower]
  const idx = activeEfforts.findIndex((entry) => entry.lower === lower)
  const matchedOpt = idx >= 0 ? activeEfforts[idx] : null
  const fallbackTitle = raw.charAt(0).toUpperCase() + raw.slice(1)
  const fullLabel = canonical
    ? canonical.fullLabel
    : matchedOpt && matchedOpt.label
      ? matchedOpt.label
      : fallbackTitle
  const label = canonical
    ? canonical.label
    : fullLabel.length > 9
      ? `${fullLabel.slice(0, 8)}…`
      : fullLabel

  if (activeEfforts.length > 0 && idx >= 0) {
    const count = activeEfforts.length
    if (count > 7) {
      const level = Math.min(7, Math.max(1, Math.round(((idx + 1) / count) * 7)))
      return { level, totalDots: 7, label, fullLabel }
    }

    let hasXhigh = false
    let hasCustom = false
    let maxCanonicalRank = 0
    let maxCanonicalIdx = -1
    let prevCanonicalRank = 0
    let canonicalStrictlyIncreasing = true

    for (let i = 0; i < count; i += 1) {
      const c = CANONICAL_EFFORTS[activeEfforts[i]!.lower]
      if (c) {
        if (c.rank === 4) hasXhigh = true
        if (c.rank > maxCanonicalRank) {
          maxCanonicalRank = c.rank
          maxCanonicalIdx = i
        }
        if (c.rank <= prevCanonicalRank) canonicalStrictlyIncreasing = false
        prevCanonicalRank = c.rank
      } else {
        hasCustom = true
      }
    }

    // Pure canonical effort lists preserve classic 4-tier compression and exact semantic ranks.
    if (!hasCustom && canonicalStrictlyIncreasing && canonical) {
      const isClassicFourTier = count <= 4 && !hasXhigh && maxCanonicalRank <= 5
      if (isClassicFourTier) {
        const level = canonical.rank === 5 ? 4 : canonical.rank
        return { level, totalDots: 4, label, fullLabel }
      }
      const totalDots = Math.min(7, Math.max(4, count, maxCanonicalRank))
      const level = Math.min(totalDots, Math.max(1, canonical.rank))
      return { level, totalDots, label, fullLabel }
    }

    // Mixed canonical + custom (or non-canonical-ordered) lists: strictly monotonic, zero collisions.
    const trailingAfterMax = maxCanonicalIdx >= 0 ? count - 1 - maxCanonicalIdx : 0
    const minDotsForHighCanonical =
      maxCanonicalRank >= 6 ? maxCanonicalRank + trailingAfterMax : 0
    const totalDots = Math.min(7, Math.max(4, count, minDotsForHighCanonical))

    const levels: number[] = new Array(count)
    for (let i = 0; i < count; i += 1) {
      const c = CANONICAL_EFFORTS[activeEfforts[i]!.lower]
      const minVal = i === 0 ? 1 : levels[i - 1]! + 1
      const maxVal = totalDots - (count - 1 - i)
      const desired = c ? c.rank : minVal
      levels[i] = Math.min(maxVal, Math.max(minVal, desired))
    }
    return { level: levels[idx]!, totalDots, label, fullLabel }
  }

  if (canonical) {
    const level = canonical.rank
    const totalDots = Math.min(7, Math.max(4, level))
    return { level, totalDots, label, fullLabel }
  }

  return { level: 2, totalDots: 4, label, fullLabel }
}

/**
 * Remove redundant leading engine/brand prefixes (Gemini / GPT / Claude)
 * when an engine icon already precedes the model name.
 * Keeps original label if stripping would leave an empty or unclear string.
 */
export function stripModelBrandPrefix(label: string): string {
  const raw = String(label ?? '').trim()
  if (!raw) return ''
  const match = raw.match(/^(?:Gemini|GPT|Claude)[\s-]+(.+)$/i)
  if (!match || !match[1]) return raw

  let rest = match[1].trim()
  // Normalize hyphenated version-name pairs like "6.3-Astra" or "6-Sol" -> "6.3 Astra", "6 Sol"
  rest = rest.replace(/^(\d+(?:\.\d+)?)-([A-Za-z])/g, '$1 $2').trim()

  // Only accept stripped label when it remains non-empty and recognizable
  const meaningfulChars = rest.replace(/[^A-Za-z0-9\u4e00-\u9fff]/g, '')
  if (!rest || meaningfulChars.length < 2) {
    return raw
  }
  return rest
}

/**
 * Format token count into a compact tabular display string:
 * 0, 420, 12.4K, 148K, 1.2M, 50.2M, 115M, 1.2B, or '—' when unavailable.
 */
export function formatCompactTokens(
  total: number | null | undefined,
  status: BotTodayTokensStatus = 'ok'
): string {
  if (status === 'unavailable' || total === null || total === undefined || !Number.isFinite(total)) {
    return '—'
  }
  const n = Math.max(0, Math.round(total))
  if (n === 0) return '0'
  if (n < 1_000) return String(n)
  if (n < 100_000) {
    const val = (n / 1_000).toFixed(1).replace(/\.0$/, '')
    return `${val}K`
  }
  if (n < 999_500) {
    return `${Math.round(n / 1_000)}K`
  }
  if (n < 100_000_000) {
    const val = (n / 1_000_000).toFixed(1).replace(/\.0$/, '')
    return `${val}M`
  }
  if (n < 999_500_000) {
    return `${Math.round(n / 1_000_000)}M`
  }
  const val = (n / 1_000_000_000).toFixed(2).replace(/\.?0+$/, '')
  return `${val}B`
}

function cleanMarkdownInline(line: string): string {
  return line
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function takeFirstSentence(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return ''

  // Prefer CJK sentence terminators first
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]
    if (ch === '。' || ch === '！' || ch === '？') {
      return normalized.slice(0, i + 1).trim()
    }
    if ((ch === '.' || ch === '!' || ch === '?') && i + 1 < normalized.length && normalized[i + 1] === ' ') {
      const prev = i > 0 ? normalized[i - 1] : ''
      if (ch === '.' && /[0-9]/.test(prev)) continue
      return normalized.slice(0, i + 1).trim()
    }
  }
  return normalized
}

function truncateCleanly(text: string, maxChars: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return trimmed
  const sliced = trimmed
    .slice(0, Math.max(1, maxChars - 1))
    .replace(/[，,、；;：:\-—\s]+$/, '')
    .trimEnd()
  return `${sliced}…`
}

/**
 * Extract a concise one-sentence bot positioning summary from SOUL.md
 * (or fallback specialty), truncated to ~50-65 chars for a compact 2-line quick card.
 */
export function extractOneLineSoulSummary(
  markdown: string | null | undefined,
  fallbackSpecialty?: string,
  maxChars: number = SOUL_ONE_LINER_MAX_CHARS
): { title: string | null; summary: string; source: BotSoulSource } {
  const raw = typeof markdown === 'string' ? markdown.replace(/\r\n/g, '\n').trim() : ''
  if (raw) {
    const lines = raw.split('\n')
    let title: string | null = null
    let firstBodyLine = ''

    for (const rawLine of lines) {
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      if (trimmed.startsWith('# ')) {
        if (!title) title = cleanMarkdownInline(trimmed.slice(2))
        continue
      }
      if (/^#{2,6}\s+/.test(trimmed)) {
        continue
      }
      const bulletMatch = trimmed.match(/^[-*•]\s+(.+)$/)
      const cleaned = cleanMarkdownInline(bulletMatch && bulletMatch[1] ? bulletMatch[1] : trimmed)
      if (cleaned) {
        firstBodyLine = cleaned
        break
      }
    }

    const candidate = firstBodyLine ? takeFirstSentence(firstBodyLine) : (title || '')
    const summary = candidate ? truncateCleanly(candidate, maxChars) : ''
    if (summary || title) {
      return {
        title,
        summary: summary || truncateCleanly(title || '', maxChars),
        source: 'soul_md'
      }
    }
  }

  const spec = typeof fallbackSpecialty === 'string' ? cleanMarkdownInline(fallbackSpecialty) : ''
  if (spec) {
    return {
      title: null,
      summary: truncateCleanly(takeFirstSentence(spec), maxChars),
      source: 'specialty'
    }
  }

  return {
    title: null,
    summary: '',
    source: 'none'
  }
}
