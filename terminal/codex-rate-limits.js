/**
 * codex-rate-limits.js — what a codex turn left of the account's quota.
 *
 * codex writes one `event_msg` / `token_count` line per model call into the
 * thread's rollout file; its `rate_limits` is the only place the balance shows
 * up (the SDK's event stream does not carry it). Read-only: never touches the
 * login, never calls the network.
 */

import { open } from 'node:fs/promises'
import { resolveCodexRolloutPath } from './codex-history.js'

// The last token_count sits within one model reply of the end of the file.
const TAIL_BYTES = 1024 * 1024

const LIMIT_MESSAGE = /spend cap|usage limit|out of credits|insufficient credits|quota exceeded/i

/** True when a codex error message says the account ran into its cap. */
export function isCodexLimitMessage(message) {
  return LIMIT_MESSAGE.test(String(message || ''))
}

/** Normalize a raw `rate_limits` object into the event the frontend renders. */
export function summarizeRateLimits(raw, at = null) {
  const credits = raw?.credits || null
  // Number(null) and Number('') are 0: an absent balance must stay "unknown", not "empty".
  const balance = credits?.balance == null || credits.balance === '' ? NaN : Number(credits.balance)
  const reached = raw?.rate_limit_reached_type || raw?.spend_control_reached || null
  const exhausted = credits?.has_credits === false && credits?.unlimited !== true
  return {
    type: 'nanocode:rate-limits',
    at,
    balance: Number.isFinite(balance) ? balance : null,
    planType: raw?.plan_type || null,
    primaryUsedPercent: raw?.primary?.used_percent ?? null,
    secondaryUsedPercent: raw?.secondary?.used_percent ?? null,
    limitReached: !!reached || exhausted,
    reason: reached ? String(reached) : exhausted ? 'no credits left' : null,
  }
}

/** The newest rate_limits of a thread, or null when its rollout has none. */
export async function readCodexRateLimits({ home, codexHome, threadId }) {
  const path = resolveCodexRolloutPath(home, threadId, codexHome)
  if (!path) return null
  const file = await open(path, 'r')
  let text
  try {
    const { size } = await file.stat()
    const start = Math.max(0, size - TAIL_BYTES)
    const { buffer, bytesRead } = await file.read(Buffer.alloc(size - start), 0, size - start, start)
    text = buffer.toString('utf-8', 0, bytesRead)
  } finally {
    await file.close()
  }
  for (const line of text.split('\n').reverse()) {
    if (!line.includes('"rate_limits"')) continue
    let entry
    try { entry = JSON.parse(line) } catch { continue } // the cut first line of the tail
    const raw = entry.payload?.rate_limits
    if (entry.payload?.type === 'token_count' && raw) return summarizeRateLimits(raw, entry.timestamp || null)
  }
  return null
}
