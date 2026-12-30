import type { BotSoulSource, BotTodayTokensStatus } from './protocol.ts'

export const HOVER_CARD_OPEN_DELAY_MS = 380
export const HOVER_CARD_CLOSE_DELAY_MS = 150
export const SOUL_ONE_LINER_MAX_CHARS = 62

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
