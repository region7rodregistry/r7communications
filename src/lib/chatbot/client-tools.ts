/**
 * Browser-side executor for the assistant's tools (see tool-definitions.ts).
 * Runs with the signed-in user's Firebase session, so Firestore security rules
 * apply exactly as they do everywhere else in the app. Read-only.
 *
 * Results are shaped for the model, not for display: plain-language stages,
 * authors matched to the official focal list (with their division), and empty
 * fields left out so replies stay short and grounded.
 */

import type Anthropic from '@anthropic-ai/sdk'
import { getAllMemos, getMemoById, getActivityLogsForMemo } from '@/lib/memo-service'
import { toDate, getSignedAt, getStartedAt, durationBetween, formatDuration } from '@/lib/processing-time'
import { FOCAL_GROUPS } from '@/types'
import type { Memo } from '@/types'

const CACHE_MS = 30_000
let cache: { at: number; memos: Memo[] } | null = null

async function loadMemos(): Promise<Memo[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.memos
  const memos = await getAllMemos()
  cache = { at: Date.now(), memos }
  return memos
}

// ─── Formatting helpers ───────────────────────────────────────────────────────

const fmt = (value: unknown): string | undefined => {
  const d = toDate(value)
  return d
    ? d.toLocaleString('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium', timeStyle: 'short' })
    : undefined
}

const memoLink = (id: string) => `/memo/${encodeURIComponent(id)}`

/** "co-2026-ord-0012a" and "CO-2026-ORD-0012-A" compare equal. */
const normNumber = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '')

const TYPE_NAMES: Record<string, string> = {
  PO: 'Provincial Office',
  CO: 'Central Office',
  'Office Order': 'Office Order',
  Advisory: 'Advisory',
  AdvisoryBulletin: 'Advisory Bulletin',
  Bulletin: 'Bulletin',
  Acknowledgment: 'Acknowledgment',
}

/** Removes undefined, null, empty strings and empty arrays so tool output stays compact. */
function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(obj).filter(
      ([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0)
    )
  ) as Partial<T>
}

// ─── Authors ──────────────────────────────────────────────────────────────────
// Author/Focal is free text in older records ("Marlou Parba", "PARBA, MARLOU G.",
// "parba"). Match it to the official focal list so the same person is counted
// once and their division is known.

const nameTokens = (s: string) =>
  s.toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter((t) => t.length > 1)

/** One entry per person; someone listed under two divisions keeps both ("FASD / ORD"). */
const KNOWN_AUTHORS = (() => {
  const people = new Map<string, { name: string; divisions: string[]; tokens: string[] }>()
  for (const g of FOCAL_GROUPS) {
    const division = g.label.split(' - ')[0] // "ROD - Regional Operations Division" → "ROD"
    for (const name of g.options) {
      const tokens = nameTokens(name)
      const key = [...tokens].sort().join(' ')
      const existing = people.get(key)
      if (existing) existing.divisions.push(division)
      else people.set(key, { name, divisions: [division], tokens })
    }
  }
  return Array.from(people.values())
})()

const authorCache = new Map<string, { name: string; division?: string }>()

function resolveAuthor(raw: string | undefined | null): { name: string; division?: string } | null {
  const text = raw?.trim()
  if (!text) return null
  const hit = authorCache.get(text)
  if (hit) return hit

  const tokens = nameTokens(text)
  let result: { name: string; division?: string } = { name: text }
  if (tokens.length) {
    // Every word typed must appear in the official name (initials ignored), and only one person may match.
    const matches = KNOWN_AUTHORS.filter((a) => tokens.every((t) => a.tokens.includes(t)))
    if (matches.length === 1) result = { name: matches[0].name, division: matches[0].divisions.join(' / ') }
  }
  authorCache.set(text, result)
  return result
}

// ─── Status → plain-language stage ────────────────────────────────────────────

/** withReceiver=false gives a stable key for counting (no names). */
function stageOf(m: Memo, withReceiver = true): string {
  switch (m.status) {
    case 'pending':
      return 'Pending: waiting for signature'
    case 'signed':
      return 'Signed: waiting for approval'
    case 'approved':
      if (m.receivedByRodFasd) return `Approved: released and received${withReceiver && m.receivedByName ? ` by ${m.receivedByName}` : ''}`
      if (m.releasedToRodFasd) return 'Approved: released to ROD/FASD, waiting for receipt'
      return 'Approved: not yet released to ROD/FASD'
    case 'archived':
      return 'Archived (final, read-only)'
    case 'cancelled':
      return 'Cancelled'
    default:
      return String(m.status ?? 'unknown')
  }
}

// ─── Memo shapes ──────────────────────────────────────────────────────────────

function summary(m: Memo) {
  const author = resolveAuthor(m.authorFocal)
  return compact({
    link: memoLink(m.id),
    memo_number: m.memoNumber,
    title: m.title,
    type: TYPE_NAMES[m.memoType] ?? m.memoType,
    department: m.department,
    stage: stageOf(m),
    created: fmt(m.createdAt),
    created_by_account: m.createdBy,
    author: author?.name,
    author_division: author?.division,
    signatory: m.signatory,
    pdf_attached: m.pdfUrl ? true : undefined,
    antedated: m.isAntedated ? true : undefined,
  })
}

// ─── search_memos ─────────────────────────────────────────────────────────────

interface SearchInput {
  query?: string
  author?: string
  status?: string
  memo_type?: string
  department?: string
  date_from?: string
  date_to?: string
  limit?: number
}

function authorMatches(m: Memo, wanted: string): boolean {
  const tokens = nameTokens(wanted)
  if (!tokens.length) return true
  const author = resolveAuthor(m.authorFocal)
  const hay = nameTokens(`${m.authorFocal ?? ''} ${author?.name ?? ''}`)
  return tokens.every((t) => hay.includes(t))
}

async function searchMemos(input: SearchInput) {
  const memos = await loadMemos()
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 8) || 8, 1), 20)
  const from = input.date_from ? new Date(`${input.date_from}T00:00:00`) : null
  const to = input.date_to ? new Date(`${input.date_to}T23:59:59`) : null

  const q = (input.query ?? '').trim()
  const qNum = normNumber(q)
  const tokens = q.toLowerCase().split(/\s+/).filter((t) => t.length > 1)

  const scored: { memo: Memo; score: number; time: number }[] = []
  for (const m of memos) {
    if (input.status && m.status !== input.status) continue
    if (input.memo_type && m.memoType !== input.memo_type) continue
    if (input.department && m.department !== input.department) continue
    if (input.author && !authorMatches(m, input.author)) continue
    const created = toDate(m.createdAt)
    if (from && (!created || created < from)) continue
    if (to && (!created || created > to)) continue

    let score = 1
    if (q) {
      const num = normNumber(m.memoNumber ?? '')
      if (qNum && num === qNum) score = 100
      else if (qNum.length >= 3 && num.includes(qNum)) score = 50
      else {
        const haystack = [
          m.memoNumber, m.title, m.description, m.authorFocal, resolveAuthor(m.authorFocal)?.name,
          m.signatory, m.createdBy, m.receivedByName, m.actionTakenBy, m.department, m.memoType,
          ...(m.recipients ?? []),
        ].filter(Boolean).join(' ').toLowerCase()
        const hits = tokens.filter((t) => haystack.includes(t)).length
        if (!tokens.length || hits === 0) continue
        // Prefer memos matching every word; partial matches still rank below.
        score = hits === tokens.length ? 10 + hits : hits
      }
    }
    scored.push({ memo: m, score, time: created?.getTime() ?? 0 })
  }

  scored.sort((a, b) => b.score - a.score || b.time - a.time)
  return {
    total_matches: scored.length,
    showing: Math.min(limit, scored.length),
    results: scored.slice(0, limit).map((s) => summary(s.memo)),
  }
}

// ─── get_memo_details ─────────────────────────────────────────────────────────

async function findMemo(ref: string): Promise<Memo | null> {
  const raw = ref.trim()
  const fromLink = raw.match(/\/memo\/([^/?#\s]+)/)
  const id = fromLink ? decodeURIComponent(fromLink[1]) : raw

  // Firestore ids contain no spaces or slashes; memo numbers always have hyphens.
  if (/^[A-Za-z0-9_-]{10,}$/.test(id) && !/^[A-Z]+-\d{4}-/i.test(id)) {
    try {
      const memo = await getMemoById(id)
      if (memo) return memo
    } catch {
      // fall through to a number lookup
    }
  }
  const wanted = normNumber(raw)
  if (!wanted) return null
  const memos = await loadMemos()
  return memos.find((m) => normNumber(m.memoNumber ?? '') === wanted) ?? null
}

async function getMemoDetails(input: { memo?: string }) {
  if (!input.memo) return { error: 'Provide a memo id, link or memo number.' }
  const memo = await findMemo(input.memo)
  if (!memo) {
    return { error: `No memo found for "${input.memo}". Try search_memos with part of the number or title.` }
  }

  const logs = await getActivityLogsForMemo(memo.id)
  const signedAt = getSignedAt(logs)
  const timeToSign = durationBetween(getStartedAt(memo, logs), signedAt)

  return compact({
    ...summary(memo),
    description: memo.description,
    recipients: memo.recipients,
    antedation_date: memo.isAntedated ? memo.antedationDate : undefined,
    last_updated: fmt(memo.updatedAt),
    pdf_file: memo.pdfUrl ? memo.pdfFileName : undefined,
    signed_at: fmt(signedAt),
    time_to_sign: timeToSign != null ? formatDuration(timeToSign) : undefined,
    released_to_rod_fasd: fmt(memo.releasedToRodFasd),
    received_at: fmt(memo.receivedByRodFasd),
    received_by: memo.receivedByRodFasd ? memo.receivedByName : undefined,
    action_taken: memo.actionTaken
      ? compact({ at: fmt(memo.actionTakenAt), by: memo.actionTakenBy })
      : undefined,
    activity_log: logs.map((l) => compact({ when: fmt(l.timestamp), who: l.username, action: l.action })),
  })
}

// ─── get_memo_stats ───────────────────────────────────────────────────────────

const yearOf = (m: Memo) => toDate(m.createdAt)?.getFullYear()

function tally(memos: Memo[], key: (m: Memo) => string | undefined) {
  const counts = memos.reduce<Record<string, number>>((acc, m) => {
    const k = key(m) || 'unknown'
    acc[k] = (acc[k] ?? 0) + 1
    return acc
  }, {})
  // Largest first, so the model reads the ranking directly.
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]))
}

async function getMemoStats(input: { year?: number }) {
  const year = Math.trunc(input.year ?? new Date().getFullYear())
  const memos = (await loadMemos()).filter((m) => yearOf(m) === year)
  const topAuthors = Object.entries(tally(memos, (m) => resolveAuthor(m.authorFocal)?.name)).slice(0, 10)

  return {
    year,
    total: memos.length,
    by_stage: tally(memos, (m) => stageOf(m, false)),
    by_type: tally(memos, (m) => TYPE_NAMES[m.memoType] ?? m.memoType),
    by_department: tally(memos, (m) => m.department),
    top_authors: Object.fromEntries(topAuthors),
    with_pdf: memos.filter((m) => m.pdfUrl).length,
    action_taken: memos.filter((m) => m.actionTaken).length,
  }
}

// ─── get_author_summary ───────────────────────────────────────────────────────

async function getAuthorSummary(input: { author?: string; year?: number }) {
  const all = await loadMemos()
  const memos = input.year ? all.filter((m) => yearOf(m) === Math.trunc(input.year!)) : all

  // One author: their record. No author: everyone, ranked by memo count.
  if (input.author?.trim()) {
    const mine = memos
      .filter((m) => authorMatches(m, input.author!))
      .sort((a, b) => (toDate(b.createdAt)?.getTime() ?? 0) - (toDate(a.createdAt)?.getTime() ?? 0))
    if (!mine.length) {
      return { error: `No memos found with author/focal matching "${input.author}"${input.year ? ` in ${input.year}` : ''}.` }
    }
    const names = tally(mine, (m) => resolveAuthor(m.authorFocal)?.name)
    const first = resolveAuthor(mine[0].authorFocal)
    return compact({
      author: Object.keys(names).length === 1 ? first?.name : undefined,
      matched_names: Object.keys(names).length > 1 ? names : undefined,
      division: first?.division,
      year: input.year,
      total_memos: mine.length,
      by_stage: tally(mine, (m) => stageOf(m, false)),
      by_type: tally(mine, (m) => TYPE_NAMES[m.memoType] ?? m.memoType),
      latest: mine.slice(0, 5).map(summary),
    })
  }

  const groups = new Map<string, { division?: string; memos: Memo[] }>()
  for (const m of memos) {
    const a = resolveAuthor(m.authorFocal)
    const key = a?.name ?? 'Unknown'
    const g = groups.get(key) ?? { division: a?.division, memos: [] }
    g.memos.push(m)
    groups.set(key, g)
  }
  const authors = Array.from(groups.entries())
    .map(([name, g]) =>
      compact({
        author: name,
        division: g.division,
        total: g.memos.length,
        pending: g.memos.filter((m) => m.status === 'pending').length || undefined,
        latest: fmt(
          g.memos.map((m) => toDate(m.createdAt)).filter(Boolean).sort((a, b) => b!.getTime() - a!.getTime())[0]
        ),
      })
    )
    .sort((a, b) => (b.total ?? 0) - (a.total ?? 0))

  return compact({ year: input.year, author_count: authors.length, authors: authors.slice(0, 40) })
}

// ─── Dispatcher ───────────────────────────────────────────────────────────────

export async function runChatTool(
  block: Anthropic.Beta.BetaToolUseBlock
): Promise<Anthropic.Beta.BetaToolResultBlockParam> {
  const input = (block.input && typeof block.input === 'object' ? block.input : {}) as Record<string, any>
  try {
    let result: unknown
    switch (block.name) {
      case 'search_memos':
        result = await searchMemos(input)
        break
      case 'get_memo_details':
        result = await getMemoDetails(input)
        break
      case 'get_memo_stats':
        result = await getMemoStats(input)
        break
      case 'get_author_summary':
        result = await getAuthorSummary(input)
        break
      default:
        return { type: 'tool_result', tool_use_id: block.id, is_error: true, content: `Unknown tool: ${block.name}` }
    }
    return { type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(result) }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Lookup failed'
    return { type: 'tool_result', tool_use_id: block.id, is_error: true, content: `Lookup failed: ${message}` }
  }
}

/** Drop cached memos (e.g. on sign-out or "New chat"). */
export function clearChatToolCache() {
  cache = null
}
