/**
 * log-file.js — copy of everything the server prints, in its own file.
 *
 * The system journal is size-capped and may keep only minutes, so the reason a
 * tab got stuck can be gone before anyone looks. Rotated by size;
 * a rotated file is deleted only by age, never by count, so the last
 * `keepDays` are always there. Writes are async and in order: a slow disk
 * delays the log, not the server.
 */
import { closeSync, mkdirSync, openSync, statSync, writeSync } from 'node:fs'
import { open, readdir, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const MAX_BUFFER = 8 * 1024 * 1024 // a stuck disk must not eat the heap

export function installLogFile({ dir, name = 'nanocode', maxBytes = 20 * 1024 * 1024, keepDays = 14, streams = [process.stdout, process.stderr] } = {}) {
  const file = join(dir, `${name}.log`)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    closeSync(openSync(file, 'a', 0o600))
  } catch (err) {
    console.error(`[log-file] ${file} not writable, logging to stdout only: ${err?.message || err}`)
    return null
  }
  let size = statSync(file).size
  let pending = []
  let pendingBytes = 0
  let writing = '' // handed to the disk, not confirmed yet
  let rotations = 0
  let dropped = 0
  let working = false
  let failed = false

  async function rotate() {
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 17)
    // pid + counter: two rotations in one millisecond, or a clock stepped back, must not overwrite.
    await rename(file, join(dir, `${name}-${stamp}-${process.pid}-${++rotations}.log`))
    size = 0
    for (const f of await readdir(dir)) {
      if (!f.startsWith(`${name}-`) || !f.endsWith('.log')) continue
      const p = join(dir, f)
      if (Date.now() - (await stat(p)).mtimeMs > keepDays * 86_400_000) await unlink(p)
    }
  }

  async function drain() {
    if (working) return
    working = true
    try {
      while (pending.length) {
        if (size >= maxBytes) await rotate()
        writing = pending.join('')
        pending = []; pendingBytes = 0
        const fh = await open(file, 'a', 0o600)
        try { await fh.writeFile(writing) } finally { await fh.close() }
        size += Buffer.byteLength(writing)
        writing = ''
        failed = false
      }
    } catch (err) {
      if (writing) { pending.unshift(writing); pendingBytes += writing.length; writing = '' } // retried with the next line
      // Straight to the original stream: going through the tap would loop.
      if (!failed) raw[raw.length - 1](`[log-file] write failed: ${err?.message || err}\n`)
      failed = true
    } finally {
      working = false
    }
  }

  let lineStart = true
  function append(chunk, enc) {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(typeof enc === 'string' ? enc : 'utf8')
    if (!text) return
    if (pendingBytes > MAX_BUFFER) { dropped++; return }
    const stamp = new Date().toLocaleString('sv-SE')
    let out = (lineStart ? `${stamp} ` : '') + text.slice(0, -1).replace(/\n/g, `\n${stamp} `) + text.slice(-1)
    if (dropped) { out = `${stamp} [log-file] ${dropped} write(s) dropped while the disk was stuck\n${out}`; dropped = 0 }
    lineStart = text.endsWith('\n')
    pending.push(out); pendingBytes += out.length
    drain()
  }

  const raw = streams.map((s) => s.write.bind(s))
  streams.forEach((s, i) => { s.write = (chunk, enc, cb) => { append(chunk, enc); return raw[i](chunk, enc, cb) } })
  // Last words when the process goes. A chunk still being written may end up in
  // the file twice; losing the reason for the exit would be worse.
  process.on('exit', () => {
    const rest = writing + pending.join('')
    if (!rest) return
    try { const fd = openSync(file, 'a', 0o600); writeSync(fd, rest); closeSync(fd) } catch {}
  })
  return file
}
