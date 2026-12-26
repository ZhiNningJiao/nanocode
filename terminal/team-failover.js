/**
 * team-failover.js — quota failover for secretary sessions (opt-in per tab).
 *
 * When a claude session with `allowTeamFailover` hits a 429 / usage-limit, the
 * driver switches CLAUDE_CONFIG_DIR to the other team, COPIES the transcript
 * into that team's projects dir, and resumes the same session on the other org's
 * quota. Only the account changes: the tab keeps its model and effort (see
 * moveSessionToTeam). When the original team recovers (OAuth 5h + weekly windows
 * have headroom) the next turn switches back.
 *
 * Session-id / transcript are LOCAL files, not server-bound — verified 2026-07-13
 * (copy jsonl to team2 dir + CLAUDE_CONFIG_DIR=team2 --resume → continues on
 * team2). See memory project_nanocode_team_failover.
 *
 * Workers never fail over: the flag defaults OFF; only sessions the user opts in
 * (secretary) carry it, and child tabs inherit it.
 */
import { join } from 'node:path'
import { homedir } from 'node:os'
import { listTeamsAsync, fetchClaudeOAuthUsage } from './usage.js'
import { pathExists, timedFs } from './bounded-scan.js'

// claude project-dir slug: cwd with '/' and '.' → '-'
export function cwdSlug(cwd) {
  return String(cwd || '').replace(/[/.]/g, '-')
}

// True when an error message looks like a rate-limit / usage-limit / org spend
// cap. IMPORTANT: Team1/Fable burns the org's MONTHLY credits (not the sub
// pool), so its real wall is an "org monthly spend limit" error, not a classic
// 429 — catch that too. See memory feedback_team1_fable_burns_org_credits.
export function isRateLimitError(text) {
  const s = String(text || '')
  return /\b429\b/.test(s)
    || /rate[\s_-]?limit/i.test(s)
    || /too many requests/i.test(s)
    || /usage limit|quota|out of (credits|usage)/i.test(s)
    || /5-?hour limit|weekly limit|resets_at/i.test(s)
    || /(monthly |org(anization)?[\s_-]?)?spend limit/i.test(s)
    || /credit balance|insufficient credit|monthly limit/i.test(s)
}

// The other existing team's configDir (the one that is not `currentConfigDir`).
// Returns null when there is no distinct second team to fail over to.
export async function pickFallbackTeam(currentConfigDir, { home = homedir(), store } = {}) {
  const cur = currentConfigDir || join(home, '.claude')
  const { teams } = await listTeamsAsync(home, store)
  const other = (teams || []).find((t) => t.exists && t.path !== cur)
  return other ? other.path : null
}

// What a tab that never picked a model runs on once it is moved to another team.
export const SWITCH_DEFAULT = { model: 'claude-opus-5-6', effort: 'high' }

// Put a session on another team. The ONE place every kind of switch goes through
// (manual, automatic failover, fail-back). Only the account changes: a model the
// tab picked stays, together with its effort (none picked → still the global
// setting). A tab without a model gets SWITCH_DEFAULT, whatever the team.
export function moveSessionToTeam(cs, configDir) {
  if (!cs.claudeModelOverride) {
    cs.claudeModelOverride = SWITCH_DEFAULT.model
    cs.claudeEffortOverride = cs.claudeEffortOverride || SWITCH_DEFAULT.effort
  }
  cs.claudeConfigDir = configDir
  cs.explicitSessionId = true // resume the copied transcript there
  return cs.claudeModelOverride
}

// Copy a session transcript into a target team's projects dir (same slug) so
// `claude --resume <sid>` finds it under CLAUDE_CONFIG_DIR=targetDir.
// A copy that was written to more recently than the source is kept (the session
// already went on there). Resolves true on success. Never rejects. Async: both team dirs sit under the
// shared home and the transcript can be tens of MB.
export async function copyTranscriptToTeam(sid, cwd, fromConfigDir, toConfigDir) {
  try {
    if (!sid || !fromConfigDir || !toConfigDir) return false
    const slug = cwdSlug(cwd)
    const src = join(fromConfigDir, 'projects', slug, `${sid}.jsonl`)
    if (!(await pathExists(src))) return false
    const dstDir = join(toConfigDir, 'projects', slug)
    const dst = join(dstDir, `${sid}.jsonl`)
    const [from, to] = await Promise.all([timedFs.stat(src), timedFs.stat(dst).catch(() => null)])
    if (to && to.mtimeMs > from.mtimeMs && to.size >= from.size) return true   // shorter = a copy that was cut off or missed the tail
    await timedFs.mkdir(dstDir, { recursive: true })
    await timedFs.copyFile(src, dst)
    return true
  } catch { return false }
}

// True when a team's OAuth 5h + weekly windows both have headroom (< threshold%),
// i.e. it has recovered enough to switch back. Degrades to false (stay on
// fallback) if OAuth usage is unavailable. Never throws.
export async function teamHasHeadroom(configDir, { threshold = 95, fetchImpl } = {}) {
  try {
    const res = await fetchClaudeOAuthUsage(configDir, { fetchImpl })
    if (!res || !res.data) return false
    const util = (w) => (w && typeof w.utilization === 'number') ? w.utilization : 0
    const five = util(res.data.five_hour)
    const week = util(res.data.seven_day)
    return five < threshold && week < threshold
  } catch { return false }
}
