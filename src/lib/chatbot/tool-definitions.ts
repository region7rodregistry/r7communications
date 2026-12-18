/**
 * Tools the MBMS assistant can call. The model asks for them on the server
 * (/api/chat); they are executed in the browser by client-tools.ts with the
 * signed-in user's own Firebase session, so the assistant can only read what
 * that user can already see in the app.
 */

import type Anthropic from '@anthropic-ai/sdk'

const STATUSES = ['pending', 'signed', 'approved', 'cancelled', 'archived']
const TYPES = ['PO', 'CO', 'Office Order', 'Advisory', 'AdvisoryBulletin', 'Bulletin', 'Acknowledgment']
const DEPARTMENTS = ['ORD', 'ROD', 'FASD', 'Administration']

export const CHAT_TOOLS: Anthropic.Beta.BetaToolUnion[] = [
  {
    name: 'search_memos',
    description:
      'Search MBMS memos. Matches a full or partial memo number (e.g. "CO-2026-ORD-0012" or "0012"), words in the title/description, ' +
      'author/focal, signatory, recipient, creator or receiver name. Optional filters narrow by status, type, department and created-date range. ' +
      'Returns the best matches (newest first among equal matches): link, number, title, type, department, stage (plain-language status), ' +
      'created date, creating account, author with division, signatory. Call with no query to list recent memos matching the filters.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Memo number, words from the title, or a person/office name.' },
        author: { type: 'string', description: 'Only memos whose Author/Focal matches this name (any order, e.g. "Marlou Parba" or "Parba").' },
        status: { type: 'string', enum: STATUSES },
        memo_type: { type: 'string', enum: TYPES },
        department: { type: 'string', enum: DEPARTMENTS },
        date_from: { type: 'string', description: 'Created on or after this date, YYYY-MM-DD.' },
        date_to: { type: 'string', description: 'Created on or before this date, YYYY-MM-DD.' },
        limit: { type: 'integer', description: 'Max results, 1–20. Default 8.' },
      },
      required: [],
    },
  },
  {
    name: 'get_memo_details',
    description:
      'Full record of ONE memo: every field, who created/authored/signed it, release and receipt (date and name), action taken, ' +
      'PDF attachment, time to sign, and the complete activity log (who did what, when). ' +
      'Accepts the memo document id, a /memo/<id> link, or an exact memo number.',
    input_schema: {
      type: 'object',
      properties: {
        memo: { type: 'string', description: 'Document id, /memo/<id> link, or exact memo number such as PO-2026-ROD-0045.' },
      },
      required: ['memo'],
    },
  },
  {
    name: 'get_memo_stats',
    description:
      'Counts of memos created in a year, largest first: by stage (pending, signed, approved-not-released, released-waiting-for-receipt, ' +
      'received, archived, cancelled), by type, by department, top 10 authors, with PDF, action taken.',
    input_schema: {
      type: 'object',
      properties: {
        year: { type: 'integer', description: 'Calendar year. Defaults to the current year.' },
      },
      required: [],
    },
  },
  {
    name: 'get_author_summary',
    description:
      'Authors (Author/Focal) and their memos. With an author name: their division, total memos, counts by stage and type, and their 5 latest memos with links. ' +
      'Without a name: every author ranked by number of memos, with division, pending count and latest memo date. Optional year filter.',
    input_schema: {
      type: 'object',
      properties: {
        author: { type: 'string', description: 'Name in any order, e.g. "Parba", "Marlou Parba", "PARBA, MARLOU G.". Omit to list all authors.' },
        year: { type: 'integer', description: 'Only memos created in this year. Omit for all years.' },
      },
      required: [],
    },
  },
]
