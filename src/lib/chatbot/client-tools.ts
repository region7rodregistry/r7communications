/**
 * Browser-side executor for the assistant's tools (see tool-definitions.ts).
 * Runs with the signed-in user's Firebase session, so Firestore security rules
 * apply exactly as they do everywhere else in the app. Read-only.
 */

import type Anthropic from '@anthropic-ai/sdk'
import { getAllMemos, getMemoById, getActivityLogsForMemo } from '@/lib/memo-service'
import { toDate, getSignedAt, getStartedAt, durationBetween, formatDuration } from '@/lib/processing-time'
import type { Memo } from '@/types'

const CACHE_MS = 30_000
let cache: { at: number; memos: Memo[] } | null = null

async function loadMemos(): Promise<Memo[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.memos
  const memos = await getAllMemos()
  cache = { at: Date.now(), memos }
  return memos
}

const fmt = (value: unknown): string | null => {
  const d = toDate(value)
  return d
    ? d.toLocaleString('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium', timeStyle: 'short' })
    : null
}

const memoLink = (id: string) => `/memo/${encodeURIComponent(id)}`

/** "co-2026-ord-0012a" and "CO-2026-ORD-0012-A" compare equal. */
const normNumber = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '')

function summary(m: Memo) {
  return {
    id: m.id,
    link: memoLink(m.id),
    memo_number: m.memoNumber,
    title: m.title,
    type: m.memoType,
    department: m.department,
    status: m.status,
    created: fmt(m.createdAt),
    created_by: m.createdBy || null,
    author_focal: m.authorFocal || null,
    signatory: m.signatory || null,
    has_pdf: !!m.pdfUrl,
  }
}

// ─── search_memos ─────────────────────────────────────────────────────────────

interface SearchInput {
  query?: string
  status?: string
  memo_type?: string
  department?: string
  date_from?: string
  date_to?: string
  limit?: number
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
          m.memoNumber, m.title, m.description, m.authorFocal, m.signatory, m.createdBy,
          m.receivedByName, m.actionTakenBy, m.department, m.memoType, ...(m.recipients ?? []),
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
  const started = getStartedAt(memo, logs)
  const timeToSign = durationBetween(started, signedAt)

  return {
    ...summary(memo),
    description: memo.description || null,
    recipients: memo.recipients ?? [],
    antedated: memo.isAntedated ? { date: memo.antedationDate } : false,
    updated: fmt(memo.updatedAt),
    pdf: memo.pdfUrl
      ? { file_name: memo.pdfFileName ?? null, uploaded: fmt(memo.pdfUploadedAt) }
      : null,
    signed_at: fmt(signedAt),
    time_to_sign: timeToSign != null ? formatDuration(timeToSign) : null,
    released_to_rod_fasd: fmt(memo.releasedToRodFasd),
    received: memo.receivedByRodFasd
      ? { at: fmt(memo.receivedByRodFasd), received_by: memo.receivedByName ?? null }
      : null,
    action_taken: memo.actionTaken
      ? { at: fmt(memo.actionTakenAt), by: memo.actionTakenBy ?? null }
      : false,
    activity_log: logs.map((l) => ({ when: fmt(l.timestamp), who: l.username, action: l.action })),
  }
}

// ─── get_memo_stats ───────────────────────────────────────────────────────────

async function getMemoStats(input: { year?: number }) {
  const year = Math.trunc(input.year ?? new Date().getFullYear())
  const memos = (await loadMemos()).filter((m) => toDate(m.createdAt)?.getFullYear() === year)

  const count = (key: (m: Memo) => string | undefined) =>
    memos.reduce<Record<string, number>>((acc, m) => {
      const k = key(m) || 'unknown'
      acc[k] = (acc[k] ?? 0) + 1
      return acc
    }, {})

  return {
    year,
    total: memos.length,
    by_status: count((m) => m.status),
    by_type: count((m) => m.memoType),
    by_department: count((m) => m.department),
    waiting_for_signature: memos.filter((m) => m.status === 'pending').length,
    approved_not_released: memos.filter((m) => m.status === 'approved' && !m.releasedToRodFasd).length,
    released_not_received: memos.filter(
      (m) => m.status === 'approved' && m.releasedToRodFasd && !m.receivedByRodFasd
    ).length,
    with_pdf: memos.filter((m) => m.pdfUrl).length,
  }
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
