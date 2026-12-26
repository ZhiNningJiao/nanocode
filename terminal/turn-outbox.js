/**
 * turn-outbox.js — messages accepted for a claude tab but not yet taken by a turn.
 *
 * A message is written here BEFORE anything else happens to it and removed only
 * once a claude process has really started working on it. So a failed spawn, a
 * process that dies at start, or a server restart cannot lose it. (An
 * in-memory queue that is emptied first and spawned second does: the spawn
 * throws, the tab stays "busy" and the messages are gone.)
 *
 * One JSON file per session under `dir`, rewritten atomically. `dir` null
 * (in-memory store, tests) keeps the same behaviour without the files.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { join } from 'node:path'

// Automatic notices kept inline per turn; older ones beyond this go to a file.
export const AUTO_INLINE_BYTES = 40_000
const SPILL_KEEP_MS = 14 * 86_400_000

// Who a message is from. Injected text carries a source tag at its start; that
// is the only thing telling them apart (all come through the same HTTP route).
//   owner — typed on the page, or relayed from Feishu: first in the turn, never moved to a file
//   auto  — the two periodic notifiers: may be moved to a file when they pile up
//   other — anything else (reminders, hand-over orders, /compact): never moved to a file
const OWNER_RE = /^\s*【飞书入站/
const AUTO_RE = /^\s*(?:【盯里程碑·自动|(?:‼\ufe0f?【异常禀报】[^\n]*\n\s*)?\[史官简报 )/
export function messageOrigin(text) {
  if (OWNER_RE.test(text)) return 'owner'
  return AUTO_RE.test(text) ? 'auto' : 'other'
}

// Claude Code only treats a slash command as one when it is the whole prompt,
// so it cannot share a turn. "/home/me/file ..." is not a command.
const isSlashCommand = (text) => /^\s*\/[a-z][\w:-]*(\s|$)/i.test(text)

export function createTurnOutbox({ dir = null } = {}) {
  // sessionKey -> [{ id, at, origin, text, mono }]. Order is the array's. `at` is
  // wall time, only ever shown; waiting time is counted on the monotonic clock
  // (`mono`, not saved) because a host's wall clock may jump back.
  const lists = new Map()
  const fileOf = (key) => join(dir, `${encodeURIComponent(key)}.json`)

  if (dir) {
    mkdirSync(join(dir, 'spill'), { recursive: true, mode: 0o700 })
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.json')) continue
      try {
        const { key, entries } = JSON.parse(readFileSync(join(dir, f), 'utf8'))
        if (key && Array.isArray(entries) && entries.length) {
          for (const e of entries) e.mono = performance.now() - Math.max(0, Date.now() - e.at)
          lists.set(key, entries)
        }
      } catch (err) {
        console.error(`[claude:outbox] unreadable ${join(dir, f)}: ${err?.message || err} — left in place`)
      }
    }
  }

  function save(key) {
    if (!dir) return
    const file = fileOf(key)
    try {
      const entries = lists.get(key) || []
      if (!entries.length) { try { unlinkSync(file) } catch (err) { if (err.code !== 'ENOENT') throw err } return }
      const fd = openSync(`${file}.tmp`, 'w', 0o600)
      try { writeFileSync(fd, JSON.stringify({ key, entries }, (k, v) => (k === 'mono' ? undefined : v))); fsyncSync(fd) } finally { closeSync(fd) }
      renameSync(`${file}.tmp`, file)
    } catch (err) {
      // Disk full etc.: the message is still in memory and still gets delivered.
      console.error(`[claude:outbox] ${key}: cannot write ${file}: ${err?.message || err} — queue is in memory only`)
    }
  }

  function spill(key, entries) {
    if (!dir) return null
    const folder = join(dir, 'spill')
    const file = join(folder, `${key.split(':').pop()}-${entries[0].id}-${entries.length}.md`)
    try {
      for (const f of readdirSync(folder)) {
        try { if (Date.now() - statSync(join(folder, f)).mtimeMs > SPILL_KEEP_MS) unlinkSync(join(folder, f)) } catch {}
      }
      writeFileSync(file, entries.map((e) => `## ${new Date(e.at).toLocaleString('sv-SE')}\n\n${e.text}\n`).join('\n'), { mode: 0o600 })
      return file
    } catch (err) {
      console.error(`[claude:outbox] ${key}: cannot write ${file}: ${err?.message || err} — sending everything inline`)
      return null
    }
  }

  return {
    keys: () => [...lists.keys()].filter((k) => lists.get(k).length),
    count: (key) => lists.get(key)?.length || 0,
    // except: ids already in the prompt of the running turn
    oldestWaitMs(key, except = []) {
      const first = lists.get(key)?.find((e) => !except.includes(e.id))
      return first ? performance.now() - first.mono : null
    },

    add(key, text, origin) {
      const list = lists.get(key) || []
      list.push({ id: randomUUID().slice(0, 8), at: Date.now(), mono: performance.now(), origin, text })
      lists.set(key, list)
      save(key)
    },

    /** The next turn's prompt and the ids it carries. Removes nothing. */
    nextBatch(key) {
      const all = lists.get(key) || []
      const ordered = [...all.filter((e) => e.origin === 'owner'), ...all.filter((e) => e.origin !== 'owner')]
      const cut = ordered.findIndex((e) => isSlashCommand(e.text))
      const batch = cut === 0 ? ordered.slice(0, 1) : cut > 0 ? ordered.slice(0, cut) : ordered

      const autos = batch.filter((e) => e.origin === 'auto')
      let keep = 0
      for (let size = 0; keep < autos.length; keep++) {
        size += Buffer.byteLength(autos[autos.length - 1 - keep].text)
        if (size > AUTO_INLINE_BYTES) break
      }
      const older = autos.slice(0, autos.length - keep)
      const file = older.length ? spill(key, older) : null
      const texts = batch.filter((e) => !file || !older.includes(e)).map((e) => e.text)
      if (file) {
        const owners = batch.filter((e) => e.origin === 'owner').length
        texts.splice(owners, 0, `【自动通知·攒多了】前面还有 ${older.length} 条较早的自动通知没贴在这里，按时间存在 ${file}，需要时去看。`)
      }
      return { ids: batch.map((e) => e.id), text: texts.join('\n\n') }
    },

    remove(key, ids) {
      const list = lists.get(key)
      if (!list) return
      lists.set(key, list.filter((e) => !ids.includes(e.id)))
      save(key)
    },

    clear(key) {
      const n = lists.get(key)?.length || 0
      lists.delete(key)
      if (n) save(key)
      return n
    },
  }
}
