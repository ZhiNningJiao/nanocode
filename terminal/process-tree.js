/**
 * process-tree.js — is a process still working, whose child is it, end all of it.
 *
 * Reads /proc/<pid>/stat and …/children only (`markedChild` also the environment of a process that was
 * just born): unlike cmdline or maps, that never blocks on a process that hangs in
 * the kernel, e.g. on a stalled network mount.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { platform } from 'node:os'

/** Fields of /proc/<pid>/stat from the third on: state, ppid, … */
const statOf = (pid) => {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')
}

/**
 * Is this process unable to do anything any more? A process whose main thread has
 * exited while another thread hangs in the kernel stays in the table but has no
 * memory left (vsize 0), and node gets no 'exit' until the kernel lets go.
 */
export function processGone(pid) {
  if (!pid) return true
  try {
    const f = statOf(pid)
    return f[0] === 'Z' || f[0] === 'X' || f[20] === '0'
  } catch {
    if (platform() === 'linux') return true
    try { process.kill(pid, 0); return false } catch { return true }
  }
}

/** When a process was started (clock ticks since boot), null when there is none. With the pid it names one process for good. */
export const birthOf = (pid) => { try { return statOf(pid)[19] } catch { return null } }

/** Pids of the direct children. The kernel's own list where it keeps one, else a look at every process (slow: ~50 µs each). */
export function childrenOf(pid) {
  try {
    return readdirSync(`/proc/${pid}/task`).flatMap((t) => {
      try { return readFileSync(`/proc/${pid}/task/${t}/children`, 'utf8').split(' ').filter(Boolean).map(Number) } catch (err) { if (existsSync(`/proc/${pid}/task/${t}/stat`)) throw err; return [] }
    })
  } catch { /* gone, or a kernel without that list */ }
  let entries = []
  try { entries = existsSync(`/proc/${pid}`) ? readdirSync('/proc') : [] } catch { /* not linux */ }
  return entries.filter((e) => { try { return /^\d+$/.test(e) && Number(statOf(e)[1]) === pid } catch { return false } }).map(Number)
}

/** Among our own children not in `known`: the one started with `mark` (a NAME=value) in its environment. */
export function markedChild(mark, known) {
  return childrenOf(process.pid).find((pid) => {
    if (known.has(pid)) return false
    try { return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(mark) } catch { return false }
  }) ?? null
}

/**
 * SIGKILL a process and everything below it. Each is stopped before its children are
 * listed, so that none starts another between the look and the kill. What has left the tree on purpose
 * (nohup, systemd-run) is not touched.
 */
export function killTree(pid) {
  const signal = (p, sig) => { try { process.kill(p, sig) } catch { /* gone */ } }
  const tree = new Set([pid]) // grows while it is walked
  for (const p of tree) { signal(p, 'SIGSTOP'); for (const c of childrenOf(p)) tree.add(c) }
  for (const p of tree) signal(p, 'SIGKILL')
  return [...tree]
}
