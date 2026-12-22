/**
 * agy-quota.js — how much of the Antigravity plan is left, from `agy usage --json`
 * (asks Google for the numbers; sends no prompt, spends no quota).
 *
 * As a program it writes one line in the format codex_quota_probe.py uses, for
 * the scripts that decide whether to send the tab anything:
 *
 *   node agy-quota.js --agy <program> --home <HOME of agy> --write <file> [--min 20]
 *     → `MM-DD HH:MM AGY: verdict=OK balance=82 …`   (balance = percent left)
 */

import { execFile } from 'node:child_process'
import { rename, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const TIMEOUT_MS = 40_000
const LIMIT_MESSAGE = /quota (reached|exceeded|exhausted)|QUOTA_EXHAUSTED|QUOTA_EXCEEDED|credits balance is too low/i
const OTHER_MODELS = /claude|gpt|3p|third[-_ ]?party/i // separate buckets; a Gemini tab does not draw on them

/** True when an agy error message says the plan's quota is used up. */
export function isAgyLimitMessage(message) {
  return LIMIT_MESSAGE.test(String(message || ''))
}

/**
 * Every quota bucket in the report: any object with a numeric remaining_fraction,
 * wherever it sits, named by the path of keys / names leading to it. The layout
 * around the buckets is not documented; the field names are.
 */
export function agyQuotaBuckets(report) {
  const buckets = []
  const walk = (node, trail) => {
    if (Array.isArray(node)) return node.forEach((v) => walk(v, trail))
    if (!node || typeof node !== 'object') return
    const own = ['id', 'bucket_id', 'group', 'name', 'display_name', 'model_group', 'limit', 'window']
      .map((k) => node[k]).filter((v) => typeof v === 'string' && v)
    const here = [...trail, ...own]
    if (typeof node.remaining_fraction === 'number' && node.disabled !== true) {
      buckets.push({ name: here.join(' / '), percentLeft: node.remaining_fraction * 100, resetTime: node.reset_time || null })
    }
    for (const [k, v] of Object.entries(node)) if (v && typeof v === 'object') walk(v, Array.isArray(node) ? here : [...here, k])
  }
  walk(report, [])
  return buckets
}

/** The event the tab shows: the tightest Gemini bucket decides. Unknown stays unknown, never 0. */
export function summarizeAgyQuota(report, at = new Date().toISOString()) {
  const buckets = agyQuotaBuckets(report).filter((b) => !OTHER_MODELS.test(b.name))
  const tightest = buckets.reduce((a, b) => (a && a.percentLeft <= b.percentLeft ? a : b), null)
  const spent = !!tightest && tightest.percentLeft <= 0
  return {
    type: 'nanocode:rate-limits',
    at,
    balance: tightest ? tightest.percentLeft : null,
    source: 'agy',
    unit: '%',
    resetTime: tightest?.resetTime || null,
    limitReached: spent,
    reason: spent ? `${tightest.name} used up` : null,
  }
}

export function readAgyQuota({ agyPath, env }) {
  return new Promise((resolve, reject) => {
    execFile(agyPath, ['usage', '--json'], { env, timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`agy usage failed: ${(stderr || err.message).trim().slice(-300)}`))
      try { resolve(summarizeAgyQuota(JSON.parse(stdout))) } catch (e) { reject(new Error(`agy usage printed no JSON: ${e.message}`)) }
    }).stdin.end()
  })
}

async function main() {
  const { values: o } = parseArgs({ options: { agy: { type: 'string' }, home: { type: 'string' }, write: { type: 'string' }, min: { type: 'string', default: '20' } } })
  if (!o.agy || !o.home || !o.write) throw new Error('need --agy, --home and --write')
  let fields
  try {
    const q = await readAgyQuota({ agyPath: o.agy, env: { ...process.env, HOME: o.home } })
    const verdict = q.balance === null ? 'NO_DATA' : q.limitReached ? 'LIMIT_REACHED' : q.balance < Number(o.min) ? 'NEAR_LIMIT' : 'OK'
    fields = `verdict=${verdict} balance=${q.balance === null ? '?' : Math.floor(q.balance)} reset=${q.resetTime || '?'}`
  } catch (err) {
    fields = `verdict=ERROR balance=? error=${JSON.stringify(err.message)}`
  }
  const d = new Date()
  const two = (n) => String(n).padStart(2, '0')
  const line = `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())} AGY: ${fields}\n`
  await writeFile(`${o.write}.new`, line)
  await rename(`${o.write}.new`, o.write)
  process.stdout.write(line)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
