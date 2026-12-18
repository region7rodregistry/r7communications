'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePathname } from 'next/navigation'
import { AnimatePresence, motion } from 'framer-motion'
import { Loader2, RotateCcw, Send, X } from 'lucide-react'
import type Anthropic from '@anthropic-ai/sdk'
import { useAuth } from '@/contexts/AuthContext'
import { runChatTool, clearChatToolCache } from '@/lib/chatbot/client-tools'
import { ChatMarkdown } from './ChatMarkdown'
import { cn } from '@/lib/utils'

type ApiMessage = Anthropic.Beta.BetaUserMessageParam | Anthropic.Beta.BetaAssistantMessageParam
type ContentBlock = Anthropic.Beta.BetaContentBlock

const MAX_TOOL_ROUNDS = 6
const LOGO = '/tesda-logo.png'

const SUGGESTIONS = {
  user: [
    'How do I create a new memo?',
    'How do I receive a released memo?',
    'Which memos are ready to receive?',
    'What does an antedated memo mean?',
  ],
  admin: [
    'How many memos are waiting for signature?',
    'Which approved memos are not released yet?',
    'How do I release a memo to ROD/FASD?',
    'How do I fix a wrong memo number?',
  ],
}

/** Text the user typed, or null for tool-result turns (not shown). */
function userText(m: ApiMessage): string | null {
  if (typeof m.content === 'string') return m.content
  const texts = m.content.filter(
    (b): b is Anthropic.Beta.BetaTextBlockParam => (b as { type: string }).type === 'text'
  )
  return texts.length ? texts.map((b) => b.text).join('\n') : null
}

function assistantText(m: ApiMessage): string {
  if (typeof m.content === 'string') return m.content
  return (m.content as unknown as ContentBlock[])
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n\n')
    .trim()
}

export function ChatWidget() {
  const { user, userData } = useAuth()
  const pathname = usePathname()
  const [open, setOpen] = useState(false)
  const [history, setHistory] = useState<ApiMessage[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState<false | 'thinking' | 'looking'>(false)
  const [error, setError] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  const storageKey = user ? `mbms-chat:${user.uid}` : null

  // Restore this tab's conversation after a reload; forget it on sign-out.
  useEffect(() => {
    if (!storageKey) {
      setHistory([])
      setOpen(false)
      clearChatToolCache()
      return
    }
    try {
      const saved = sessionStorage.getItem(storageKey)
      if (saved) setHistory(JSON.parse(saved))
    } catch {
      /* ignore corrupt storage */
    }
  }, [storageKey])

  useEffect(() => {
    if (!storageKey) return
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(history))
    } catch {
      /* storage full — the chat still works in memory */
    }
  }, [history, storageKey])

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
  }, [history, busy, error, open])

  useEffect(() => {
    if (open) inputRef.current?.focus()
  }, [open])

  const display = useMemo(
    () =>
      history.flatMap((m, i): { key: number; role: 'user' | 'assistant'; text: string }[] => {
        const text = m.role === 'user' ? userText(m) : assistantText(m)
        return text ? [{ key: i, role: m.role, text }] : []
      }),
    [history]
  )

  const send = useCallback(
    async (text: string) => {
      const question = text.trim()
      if (!question || busy || !user) return
      setInput('')
      setError(null)

      let convo: ApiMessage[] = [...history, { role: 'user', content: question }]
      setHistory(convo)
      setBusy('thinking')

      try {
        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          const token = await user.getIdToken()
          const res = await fetch('/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ messages: convo }),
          })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(data.error || 'The assistant is temporarily unavailable.')

          const content = data.content as ContentBlock[]
          // Keep the full reply (thinking blocks included) so the next request replays it unchanged.
          convo = [...convo, { role: 'assistant', content: content as unknown as Anthropic.Beta.BetaMessageContentParam }]
          setHistory(convo)

          if (data.stop_reason === 'refusal') {
            setError("Sorry, I can't help with that request.")
            break
          }
          if (data.stop_reason !== 'tool_use') break

          setBusy('looking')
          const toolUses = content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use')
          const results = await Promise.all(toolUses.map(runChatTool))
          convo = [...convo, { role: 'user', content: results }]
          setHistory(convo)
          setBusy('thinking')
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Something went wrong.')
      } finally {
        setBusy(false)
      }
    },
    [busy, history, user]
  )

  const resetChat = () => {
    setHistory([])
    setError(null)
    clearChatToolCache()
    inputRef.current?.focus()
  }

  if (!user || !userData || pathname === '/login') return null

  const isAdmin = userData.role === 'admin'
  const suggestions = isAdmin ? SUGGESTIONS.admin : SUGGESTIONS.user

  return (
    <div className="print:hidden">
      {/* Chat panel */}
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: 16, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 16, scale: 0.97 }}
            transition={{ duration: 0.18, ease: 'easeOut' }}
            className="fixed z-[60] flex flex-col overflow-hidden border border-gray-200 bg-white shadow-2xl dark:border-gray-800 dark:bg-gray-950
                       inset-x-2 bottom-24 top-16 rounded-2xl
                       sm:inset-auto sm:bottom-24 sm:right-5 sm:h-[min(600px,calc(100vh-8rem))] sm:w-[400px]"
            role="dialog"
            aria-label="MBMS Assistant"
          >
            {/* Header */}
            <div className="flex items-center gap-3 border-b border-gray-100 bg-gradient-to-r from-blue-700 to-blue-600 px-4 py-3 text-white dark:border-gray-800">
              <img src={LOGO} alt="" className="h-9 w-9 rounded-full bg-white p-0.5" />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold leading-tight">MBMS Assistant</p>
                <p className="truncate text-xs text-blue-100">
                  TESDA Region VII · {isAdmin ? 'Admin help' : `${userData.department} help`}
                </p>
              </div>
              {history.length > 0 && (
                <button
                  onClick={resetChat}
                  disabled={!!busy}
                  className="rounded-lg p-1.5 text-blue-100 transition-colors hover:bg-white/15 hover:text-white disabled:opacity-50"
                  title="New chat"
                  aria-label="New chat"
                >
                  <RotateCcw className="h-4 w-4" />
                </button>
              )}
              <button
                onClick={() => setOpen(false)}
                className="rounded-lg p-1.5 text-blue-100 transition-colors hover:bg-white/15 hover:text-white"
                title="Close"
                aria-label="Close assistant"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Messages */}
            <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto bg-gray-50 px-3 py-4 text-sm dark:bg-gray-900/40">
              {display.length === 0 && (
                <div className="space-y-3">
                  <div className="flex gap-2">
                    <img src={LOGO} alt="" className="mt-0.5 h-7 w-7 shrink-0 rounded-full bg-white p-0.5 shadow-sm" />
                    <div className="rounded-2xl rounded-tl-sm bg-white px-3 py-2 text-gray-800 shadow-sm dark:bg-gray-800 dark:text-gray-100">
                      Hi {userData.username}! I can explain how MBMS works and look up memos for you. Ask me
                      something like <strong>&ldquo;What memo is CO-2026-ORD-0012 and who did it?&rdquo;</strong>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5 pl-9">
                    {suggestions.map((s) => (
                      <button
                        key={s}
                        onClick={() => void send(s)}
                        className="rounded-full border border-blue-200 bg-white px-2.5 py-1 text-xs text-blue-700 transition-colors hover:bg-blue-50 dark:border-blue-900 dark:bg-gray-900 dark:text-blue-300 dark:hover:bg-blue-950"
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {display.map((m) =>
                m.role === 'user' ? (
                  <div key={m.key} className="flex justify-end">
                    <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-tr-sm bg-blue-600 px-3 py-2 text-white">
                      {m.text}
                    </div>
                  </div>
                ) : (
                  <div key={m.key} className="flex gap-2">
                    <img src={LOGO} alt="" className="mt-0.5 h-7 w-7 shrink-0 rounded-full bg-white p-0.5 shadow-sm" />
                    <div className="max-w-[85%] rounded-2xl rounded-tl-sm bg-white px-3 py-2 text-gray-800 shadow-sm dark:bg-gray-800 dark:text-gray-100">
                      <ChatMarkdown text={m.text} />
                    </div>
                  </div>
                )
              )}

              {busy && (
                <div className="flex items-center gap-2 pl-9 text-xs text-gray-500 dark:text-gray-400">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {busy === 'looking' ? 'Looking up memos…' : 'Thinking…'}
                </div>
              )}

              {error && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
                  {error}
                </div>
              )}
            </div>

            {/* Input */}
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void send(input)
              }}
              className="flex items-end gap-2 border-t border-gray-100 bg-white p-2.5 dark:border-gray-800 dark:bg-gray-950"
            >
              <textarea
                ref={inputRef}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    void send(input)
                  }
                }}
                rows={1}
                maxLength={2000}
                placeholder="Ask about a memo or how to do something…"
                className="max-h-28 min-h-[38px] flex-1 resize-none rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20 dark:border-gray-700 dark:bg-gray-900"
              />
              <button
                type="submit"
                disabled={!input.trim() || !!busy}
                className="flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-xl bg-blue-600 text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40"
                aria-label="Send"
              >
                <Send className="h-4 w-4" />
              </button>
            </form>
          </motion.div>
        )}
      </AnimatePresence>

      {/* TESDA logo chat bubble */}
      <motion.button
        onClick={() => setOpen((o) => !o)}
        whileHover={{ scale: 1.06 }}
        whileTap={{ scale: 0.95 }}
        className={cn(
          'fixed bottom-5 right-5 z-[60] flex h-16 w-16 items-center justify-center rounded-full bg-white shadow-xl ring-2 ring-blue-600/80',
          'transition-shadow hover:shadow-2xl dark:bg-gray-100'
        )}
        aria-label={open ? 'Close MBMS Assistant' : 'Open MBMS Assistant'}
        title={open ? 'Close assistant' : 'Ask the MBMS Assistant'}
      >
        {!open && history.length === 0 && (
          <span className="absolute inset-0 animate-ping rounded-full bg-blue-500/25" aria-hidden />
        )}
        <img src={LOGO} alt="TESDA" className="relative h-[52px] w-[52px] rounded-full object-contain" />
        {open && (
          <span className="absolute -right-0.5 -top-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-gray-800 text-white shadow">
            <X className="h-3 w-3" />
          </span>
        )}
      </motion.button>
    </div>
  )
}
