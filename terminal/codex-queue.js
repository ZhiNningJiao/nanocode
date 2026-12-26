/**
 * codex-queue.js — what waits for a codex seat, on disk, so that a restart loses none of it.
 *
 * One JSON file per tab: { key, queue: [text] }. `dir` null (in-memory store, tests) = nothing is kept.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writePrivate } from './codex-login.js'

export function createCodexQueueFiles({ dir }) {
  const fileOf = (key) => join(dir, `${encodeURIComponent(key)}.json`)
  const read = (file) => {
    try { return JSON.parse(readFileSync(file, 'utf8')) } catch (err) { console.error(`[codex:queue] ${file} is not readable: ${err.message} — left in place`); return { queue: [] } }
  }
  if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 })
  return {
    keys: () => (dir ? readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => read(join(dir, f)).key).filter(Boolean) : []),
    load: (key) => (dir && existsSync(fileOf(key)) ? read(fileOf(key)).queue : []),
    save(key, queue) {
      if (!dir) return
      try {
        if (queue.length) writePrivate(fileOf(key), JSON.stringify({ key, queue }))
        else rmSync(fileOf(key), { force: true })
      } catch (err) { console.error(`[codex:queue] ${key}: not written: ${err.message} — the queue is in memory only`) } // it is still delivered
    },
  }
}
