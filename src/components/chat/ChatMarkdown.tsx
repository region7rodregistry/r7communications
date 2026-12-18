'use client'

import React from 'react'

/**
 * Minimal, safe Markdown for assistant replies: paragraphs, bullet and numbered
 * lists, **bold**, *italic*, `code` and [links](url). Builds React elements
 * (no innerHTML). Links open in a new tab; only app paths and http(s) are allowed.
 */

const INLINE_RE = /(\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|`([^`]+)`|\*([^*\s][^*]*)\*)/g

function safeHref(href: string): string | null {
  if (href.startsWith('/') && !href.startsWith('//')) return href
  if (/^https?:\/\//i.test(href)) return href
  return null
}

function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const out: React.ReactNode[] = []
  let last = 0
  let i = 0
  for (const match of text.matchAll(INLINE_RE)) {
    const start = match.index ?? 0
    if (start > last) out.push(text.slice(last, start))
    const key = `${keyPrefix}-${i++}`
    const [, , linkText, linkHref, bold, code, italic] = match
    if (linkText !== undefined) {
      const href = safeHref(linkHref)
      out.push(
        href ? (
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-blue-600 underline underline-offset-2 hover:text-blue-700 dark:text-blue-400"
          >
            {linkText}
          </a>
        ) : (
          linkText
        )
      )
    } else if (bold !== undefined) {
      out.push(<strong key={key} className="font-semibold">{renderInline(bold, key)}</strong>)
    } else if (code !== undefined) {
      out.push(
        <code key={key} className="rounded bg-gray-100 px-1 py-0.5 text-[0.85em] dark:bg-gray-800">{code}</code>
      )
    } else if (italic !== undefined) {
      out.push(<em key={key}>{italic}</em>)
    }
    last = start + match[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

type Block =
  | { kind: 'p'; lines: string[] }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: string[] }

function parseBlocks(text: string): Block[] {
  const blocks: Block[] = []
  for (const rawLine of text.replace(/\r/g, '').split('\n')) {
    const line = rawLine.trimEnd()
    const bullet = line.match(/^\s*[-*•]\s+(.*)$/)
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/)
    const prev = blocks[blocks.length - 1]
    if (!line.trim()) {
      blocks.push({ kind: 'p', lines: [] })
    } else if (bullet) {
      if (prev?.kind === 'ul') prev.items.push(bullet[1])
      else blocks.push({ kind: 'ul', items: [bullet[1]] })
    } else if (numbered) {
      if (prev?.kind === 'ol') prev.items.push(numbered[1])
      else blocks.push({ kind: 'ol', items: [numbered[1]] })
    } else {
      // Headings render as bold paragraphs.
      const heading = line.match(/^#{1,6}\s+(.*)$/)
      const content = heading ? `**${heading[1]}**` : line
      if (prev?.kind === 'p' && prev.lines.length) prev.lines.push(content)
      else blocks.push({ kind: 'p', lines: [content] })
    }
  }
  return blocks.filter((b) => (b.kind === 'p' ? b.lines.length > 0 : true))
}

export function ChatMarkdown({ text }: { text: string }) {
  return (
    <div className="space-y-2 break-words">
      {parseBlocks(text).map((block, bi) => {
        const key = `b${bi}`
        if (block.kind === 'ul') {
          return (
            <ul key={key} className="list-disc space-y-1 pl-4">
              {block.items.map((item, ii) => <li key={ii}>{renderInline(item, `${key}-${ii}`)}</li>)}
            </ul>
          )
        }
        if (block.kind === 'ol') {
          return (
            <ol key={key} className="list-decimal space-y-1 pl-4">
              {block.items.map((item, ii) => <li key={ii}>{renderInline(item, `${key}-${ii}`)}</li>)}
            </ol>
          )
        }
        return (
          <p key={key}>
            {block.lines.map((l, li) => (
              <React.Fragment key={li}>
                {li > 0 && <br />}
                {renderInline(l, `${key}-${li}`)}
              </React.Fragment>
            ))}
          </p>
        )
      })}
    </div>
  )
}
