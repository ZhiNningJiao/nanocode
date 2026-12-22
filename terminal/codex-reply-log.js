/**
 * codex-reply-log.js — append each reply of a profiled codex tab to a daily file.
 *
 * A read-only tab cannot write anything itself, so the server writes its
 * replies down: <dir>/<YYYY-MM-DD>.md (local date), one section per turn. This
 * is the tab's only output besides the screen.
 */

import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

const PROMPT_LINE_MAX = 160
const pad = (n) => String(n).padStart(2, '0')

export function formatReplyEntry({ prompt, reply, error, balance, unit = '', at }) {
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`
  // The first line that says something: injected texts open with a "[source HH:MM]" line of their own.
  const firstLine = prompt.split('\n').map((l) => l.trim()).find(Boolean) || ''
  const shown = firstLine.length > PROMPT_LINE_MAX ? `${firstLine.slice(0, PROMPT_LINE_MAX)}…` : firstLine
  const head = `## ${time}${balance == null ? '' : ` · balance ${balance.toFixed(1)}${unit}`}\n\n> ${shown}\n`
  const body = [reply?.trim(), error ? `[Error: ${error}]` : ''].filter(Boolean).join('\n\n') || '[no reply]'
  return `${head}\n${body}\n\n`
}

export async function appendReply(dir, entry) {
  const at = entry.at || new Date()
  const file = join(dir, `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}.md`)
  await mkdir(dir, { recursive: true })
  await appendFile(file, formatReplyEntry({ ...entry, at }))
  return file
}
