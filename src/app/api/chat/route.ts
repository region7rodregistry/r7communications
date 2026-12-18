import { NextRequest, NextResponse } from 'next/server'
import Anthropic from '@anthropic-ai/sdk'
import { buildKnowledgeBase } from '@/lib/chatbot/knowledge-base'
import { CHAT_TOOLS } from '@/lib/chatbot/tool-definitions'
import type { UserRole } from '@/types'

export const runtime = 'nodejs'
export const maxDuration = 60

const MODEL = 'claude-opus-5-5'
const MAX_MESSAGES = 80
const MAX_BODY_BYTES = 400_000

const FIREBASE_API_KEY = process.env.NEXT_PUBLIC_FIREBASE_API_KEY
const FIREBASE_PROJECT_ID = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID

let client: Anthropic | null = null
function getClient(): Anthropic {
  if (!process.env.ANTHROPIC_KEY) throw new Error('ANTHROPIC_KEY is not set')
  client ??= new Anthropic({ apiKey: process.env.ANTHROPIC_KEY })
  return client
}

interface Caller {
  email: string
  username: string
  department: string
  role: UserRole
}

/**
 * Verifies the Firebase ID token and reads the caller's profile from Firestore
 * as that user (REST, so security rules apply). The role comes from the server,
 * never from the request body.
 */
async function identifyCaller(idToken: string): Promise<Caller | null> {
  const lookup = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }) }
  )
  if (!lookup.ok) return null
  const account = (await lookup.json())?.users?.[0]
  const email: string | undefined = account?.email
  if (!email) return null

  // Same fallback as getUserData() when no users doc exists.
  const fallback: Caller = {
    email,
    username: email.split('@')[0],
    department: email.includes('ord') ? 'ORD' : email.includes('rod') ? 'ROD' : email.includes('fasd') ? 'FASD' : 'Administration',
    role: email.includes('@tesda.gov.ph') ? 'admin' : 'user',
  }

  try {
    const res = await fetch(
      `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents:runQuery`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'users' }],
            where: { fieldFilter: { field: { fieldPath: 'email' }, op: 'EQUAL', value: { stringValue: email } } },
            limit: 1,
          },
        }),
      }
    )
    if (!res.ok) return fallback
    const fields = (await res.json())?.[0]?.document?.fields
    if (!fields) return fallback
    return {
      email,
      username: fields.username?.stringValue || fallback.username,
      department: fields.department?.stringValue || fallback.department,
      role: fields.role?.stringValue === 'admin' ? 'admin' : 'user',
    }
  } catch {
    return fallback
  }
}

function callerContext(caller: Caller): string {
  const today = new Date().toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  })
  return (
    `# Current user\nName: ${caller.username}\nDepartment: ${caller.department}\n` +
    `Role: ${caller.role === 'admin' ? 'admin (Records Unit administrator)' : 'regular user'}\n` +
    `Today: ${today} (Philippine time)`
  )
}

function isValidHistory(messages: unknown): messages is Anthropic.Beta.BetaMessageParam[] {
  return (
    Array.isArray(messages) &&
    messages.length > 0 &&
    messages.length <= MAX_MESSAGES &&
    messages.every(
      (m) =>
        m && typeof m === 'object' &&
        (m.role === 'user' || m.role === 'assistant') &&
        (typeof m.content === 'string' || Array.isArray(m.content))
    ) &&
    messages[0].role === 'user'
  )
}

export async function POST(req: NextRequest) {
  const token = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  if (!token) return NextResponse.json({ error: 'Please sign in to use the assistant.' }, { status: 401 })

  const caller = await identifyCaller(token).catch(() => null)
  if (!caller) return NextResponse.json({ error: 'Your session has expired. Please sign in again.' }, { status: 401 })

  const raw = await req.text()
  if (raw.length > MAX_BODY_BYTES) {
    return NextResponse.json({ error: 'This conversation is too long. Start a new chat.' }, { status: 413 })
  }
  let messages: unknown
  try {
    messages = JSON.parse(raw)?.messages
  } catch {
    return NextResponse.json({ error: 'Invalid request.' }, { status: 400 })
  }
  if (!isValidHistory(messages)) return NextResponse.json({ error: 'Invalid conversation.' }, { status: 400 })

  try {
    const response = await getClient().beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      // Fast, friendly help-desk answers; the tools do the heavy lifting.
      output_config: { effort: 'low' },
      // If a safety classifier declines, the API retries on a fallback model in the same call.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: [
        // Fixed knowledge base first so it is cached across requests.
        { type: 'text', text: buildKnowledgeBase(caller.role), cache_control: { type: 'ephemeral' } },
        { type: 'text', text: callerContext(caller) },
      ],
      tools: CHAT_TOOLS,
      messages,
    })

    return NextResponse.json({ content: response.content, stop_reason: response.stop_reason })
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) {
      console.error('[api/chat] Anthropic key rejected')
      return NextResponse.json({ error: 'The assistant is not configured correctly. Contact the ICT Unit.' }, { status: 500 })
    }
    if (err instanceof Anthropic.RateLimitError) {
      return NextResponse.json({ error: 'The assistant is busy. Please try again in a moment.' }, { status: 429 })
    }
    if (err instanceof Anthropic.BadRequestError) {
      console.error('[api/chat] bad request:', err.message)
      return NextResponse.json({ error: 'Something went wrong with this conversation. Start a new chat.' }, { status: 400 })
    }
    if (err instanceof Anthropic.APIError) {
      console.error(`[api/chat] API error ${err.status}:`, err.message)
      return NextResponse.json({ error: 'The assistant is temporarily unavailable.' }, { status: 502 })
    }
    console.error('[api/chat]', err)
    return NextResponse.json({ error: 'The assistant is temporarily unavailable.' }, { status: 500 })
  }
}
