/** Words for a ChatGPT team's state — shared by the /login page and the codex tab. */

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

/** What is left on the account, in points or as a share of the window; an enterprise team reports no figures. */
export function balanceText(limits) {
  if (limits?.limitReached) return '额度用完了'
  if (limits?.balance != null) return `剩 ${Math.round(limits.balance * 10) / 10} 点`
  const used = [limits?.primaryUsedPercent, limits?.secondaryUsedPercent].filter((n) => n != null)
  return used.length ? `用了 ${Math.round(Math.max(...used))}%` : '额度没给'
}

export function expiryText(team) {
  if (team.signedIn) return '自动续期'
  if (team.expiresAt == null) return '到期日没填'
  if (team.daysLeft <= 0) return '已到期'
  const d = new Date(team.expiresAt * 1000)
  return `还有 ${team.daysLeft} 天到期（${d.getMonth() + 1} 月 ${d.getDate()} 日）`
}

/** The team's name at ChatGPT, where the owner calls it something else here. */
export const realName = (team) => (team.workspace && team.workspace !== team.name ? team.workspace : '')

/** A team a new message can run on. */
export const usable = (team) => !!team.check?.ok && !team.limits?.limitReached && !(team.daysLeft != null && team.daysLeft <= 0)

/** `path` below /api/codex: "teams…" or "login…". */
export async function teamApi(method, path = 'teams', body) {
  const res = await fetch(`/api/codex/${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
  const data = await res.json()
  if (!res.ok) throw Object.assign(new Error(data.error), { raw: data.raw })
  return data
}
