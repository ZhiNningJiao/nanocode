/**
 * ChatGPT teams inside the workspace: the dialog that picks team + model +
 * thinking depth (for a new tab, or to change a running one) and the bar on top
 * of a team tab that says which team it runs on, what is left and until when.
 */
import { balanceText, esc, expiryText, realName, teamApi, usable } from './codex-team-format.js'

const ASTRA = 'gpt-6.3-astra'
const FALLBACK_MODELS = [{ slug: ASTRA, efforts: ['low', 'medium', 'high', 'xhigh'] }] // until a check has read the team's own list
const DEPTH = { minimal: '最浅', low: '浅，快', medium: '中等', high: '深', xhigh: '更深', max: '最深', ultra: '最深，还会自己分工' }

const modelsOf = (team) => (team?.models.length ? team.models : FALLBACK_MODELS)
const whyNot = (team) => (!team.check ? '还没验过' : !team.check.ok ? '没验过关' : team.limits?.limitReached ? '额度用完了' : '已到期')
const option = (value, text, selected, disabled) => `<option value="${esc(value)}"${selected ? ' selected' : ''}${disabled ? ' disabled' : ''}>${esc(text)}</option>`

/** Ask for team, model and depth. Resolves to { team, model, effort }, or null when closed. */
export function pickTeam(teams, { team, model = ASTRA, effort = 'high', title, action }) {
  return new Promise((resolve) => {
    const box = document.createElement('div')
    box.className = 'claude-resume-picker ctb-dialog'
    box.innerHTML = `<form class="claude-resume-picker-card">
      <div class="claude-resume-picker-header"><div class="claude-resume-picker-title">${esc(title)}</div><button type="button" class="claude-resume-picker-close" aria-label="关闭">×</button></div>
      <div class="ctb-fields">
        <label>团队<select name="team" required>${teams.map((t) => option(t.id, [t.name, realName(t), usable(t) ? balanceText(t.limits) : whyNot(t)].filter(Boolean).join(' · '), t.id === team, !usable(t) && t.id !== team)).join('')}</select></label>
        <label>模型<select name="model" required></select></label>
        <label>思考深度<select name="effort" required></select></label>
      </div>
      <div class="ctb-foot"><a href="/login">管理团队</a><button type="submit" class="ctb-go">${esc(action)}</button></div>
    </form>`
    const form = box.firstElementChild
    const f = form.elements
    const fill = () => {
      const models = modelsOf(teams.find((t) => t.id === f.team.value))
      const m = models.find((x) => x.slug === (f.model.value || model)) || models[0]
      f.model.innerHTML = models.map((x) => option(x.slug, x.slug === ASTRA ? 'Astra 6.3' : x.slug, x === m)).join('')
      const e = m.efforts.includes(f.effort.value || effort) ? f.effort.value || effort : m.efforts.includes('high') ? 'high' : m.efforts[0]
      f.effort.innerHTML = m.efforts.map((x) => option(x, DEPTH[x] ? `${DEPTH[x]}（${x}）` : x, x === e)).join('')
    }
    fill()
    form.addEventListener('change', fill)
    const close = (result) => { box.remove(); resolve(result) }
    box.addEventListener('click', (e) => { if (e.target === box || e.target.closest('.claude-resume-picker-close')) close(null) })
    box.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(null) })
    form.addEventListener('submit', (e) => { e.preventDefault(); close({ team: f.team.value, model: f.model.value, effort: f.effort.value }) })
    document.body.appendChild(box)
    f.team.focus()
  })
}

/** The "+" menu's way in: options for a new tab, or null. */
export async function pickTeamForNewTab() {
  const { teams } = await teamApi('GET')
  const picked = await pickTeam(teams, { team: teams.find(usable)?.id, title: '用 ChatGPT 团队开一个 Codex 标签', action: '打开' })
  return picked && { codexProfile: `team:${picked.team}`, modelOverride: picked.model, effortOverride: picked.effort }
}

async function send(method, url, body) {
  const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  if (!res.ok) throw new Error((await res.json()).error)
}

/**
 * The bar of one team tab. `tab` is tab-manager's live record of it (codexProfile,
 * modelOverride, effortOverride); call refresh() when that changed.
 */
export function mountTeamBar(pane, { projectId, tab }) {
  const bar = document.createElement('div')
  bar.className = 'ctb'
  pane.prepend(bar)
  const url = `/api/projects/${projectId}/tabs/${tab.id}`
  const teamId = () => tab.codexProfile.slice('team:'.length)
  let teams = []
  let note = ''
  let timer = null

  function draw() {
    const team = teams.find((t) => t.id === teamId())
    const next = teams.find((t) => t.id !== teamId() && usable(t))
    const broken = !!team?.check && !team.check.ok
    const spent = !team || broken || team.limits?.limitReached || (team.daysLeft != null && team.daysLeft <= 0)
    bar.classList.toggle('ctb-spent', spent)
    const facts = broken ? [realName(team), team.check.say] : team
      ? [realName(team), balanceText(team.limits), expiryText(team), (tab.modelOverride || ASTRA) === ASTRA ? 'Astra 6.3' : tab.modelOverride, tab.effortOverride || 'high']
      : ['这个团队已经删掉了']
    bar.innerHTML = `<b>${esc(team?.name || '没有团队')}</b><span>${facts.filter(Boolean).map(esc).join(' · ')}</span>` +
      (team?.canMend ? '<a href="/login">去重新登录</a>' : '') +
      (spent && next ? `<button type="button" data-act="next">换到「${esc(next.name)}」</button>` : '') +
      (spent && !next && !team?.canMend ? '<a href="/login">没有别的能用的团队，去加一个</a>' : '') +
      '<button type="button" data-act="pick">换团队、模型</button>' +
      (note ? `<em role="status">${esc(note)}</em>` : '')
    bar.querySelector('[data-act="next"]')?.addEventListener('click', () => change({ team: next.id }))
    bar.querySelector('[data-act="pick"]').addEventListener('click', open)
  }
  let loading = null
  const refresh = () => (loading ??= load().finally(() => { loading = null })) // a page that opens replays every past turn at once
  async function load() {
    try { teams = (await teamApi('GET')).teams } catch (err) { note = `读不到团队的状态：${err.message}` }
    draw()
    clearTimeout(timer)
    if (teams.find((t) => t.id === teamId())?.checking) timer = setTimeout(refresh, 1500)
  }
  async function change({ team, model, effort }) {
    const moved = team !== teamId()
    try {
      if (model && (model !== tab.modelOverride || effort !== tab.effortOverride)) await send('PATCH', `${url}/model`, { modelOverride: model, effortOverride: effort })
      if (moved) await send('POST', `${url}/codex/team`, { team })
      note = moved ? `已换到「${teams.find((t) => t.id === team)?.name}」，前面的话都在，直接接着说` : '换好了，下一句开始用'
    } catch (err) { note = `没换成：${err.message}` }
    await loading
    refresh()
  }
  async function open() {
    await refresh()
    const picked = await pickTeam(teams, { team: teamId(), model: tab.modelOverride || ASTRA, effort: tab.effortOverride || 'high', title: '换团队、模型、思考深度', action: '换过去' })
    if (picked) change(picked)
  }
  pane.addEventListener('nanocode:codex-team', () => { note = ''; refresh() }) // a turn just ended
  refresh()
  return { refresh, open }
}
