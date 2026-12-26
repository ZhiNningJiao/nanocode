/**
 * codex-thread-carry.js — let another ChatGPT team continue a codex conversation.
 *
 * All teams read the same sessions directory, but a rollout also holds pieces
 * only the team that made them can read back: `encrypted_content`. Sending those
 * from another team gets the whole request refused (invalid_encrypted_content).
 * So the new team continues a COPY without them, under a new thread id; the
 * original stays as it was.
 *
 * Lost: the model's private reasoning. Kept: everything said and every command
 * with its output. A compacted conversation keeps its past only as an encrypted
 * summary, so there the summary is replaced by what was actually said.
 */
import { createReadStream, createWriteStream } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { pipeline } from 'node:stream/promises'
import { randomUUID } from 'node:crypto'
import { resolveCodexRolloutPath } from './codex-history.js'

const TRANSCRIPT_CHARS = 200_000 // about a fifth of the model's context
const OWNER_KEYS = ['creator_user_id', 'creator_account_id', 'account_scoped']

const textOf = (item) => (Array.isArray(item.content) ? item.content.map((c) => c?.text || '').join('') : '')

/** A response item without anything encrypted, or null when nothing is left of it. */
function plain(item) {
  if (item.type === 'reasoning') return null
  if (Array.isArray(item.content) && item.content.some((c) => c?.encrypted_content)) {
    const content = item.content.filter((c) => !c?.encrypted_content)
    return content.length ? { ...item, content } : null
  }
  return item.encrypted_content ? null : item
}

function transcriptItem(said) {
  let text = said.join('\n\n')
  if (text.length > TRANSCRIPT_CHARS) text = `[earlier part left out]\n${text.slice(-TRANSCRIPT_CHARS)}`
  return { type: 'message', role: 'user', content: [{ type: 'input_text', text: `<earlier_conversation>\nWhat was said in this conversation so far, word for word:\n\n${text}\n</earlier_conversation>` }] }
}

/** Rollout lines in, the lines of the other team's copy out. */
async function* carried(source, { threadId, newId }) {
  const said = []
  for await (const line of createInterface({ input: source, crlfDelay: Infinity })) {
    let entry
    try { entry = JSON.parse(line) } catch { continue } // empty, or cut short when a turn was killed mid-write
    const p = entry.payload
    if (entry.type === 'session_meta') {
      for (const k of OWNER_KEYS) delete p[k]
    } else if (entry.type === 'response_item') {
      if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) said.push(`${p.role}: ${textOf(p)}`)
      entry.payload = plain(p)
      if (!entry.payload) continue
    } else if (entry.type === 'compacted' && p.replacement_history) {
      p.replacement_history = p.replacement_history.map((i) => (/compaction/.test(i.type) ? transcriptItem(said) : plain(i))).filter(Boolean)
    }
    yield `${JSON.stringify(entry).replaceAll(threadId, newId)}\n`
  }
}

/** Copy thread `threadId` under `codexHome` for another team. Returns the new thread id. */
export async function carryThread({ codexHome, threadId }) {
  const source = resolveCodexRolloutPath(null, threadId, codexHome)
  if (!source) throw new Error(`no rollout file for thread ${threadId}`)
  // The time half of the id stays, so the copy sorts next to the original.
  const newId = threadId.slice(0, 24) + randomUUID().slice(24)
  const target = source.replace(threadId, newId)
  const tmp = `${target}.tmp`
  try {
    await pipeline(createReadStream(source), (src) => carried(src, { threadId, newId }), createWriteStream(tmp, { mode: 0o600, flags: 'wx' }))
    await rename(tmp, target)
  } catch (err) {
    await rm(tmp, { force: true })
    throw err
  }
  return newId
}
