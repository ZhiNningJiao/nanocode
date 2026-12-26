/**
 * codex-teams.js — the ChatGPT teams a codex tab can run on.
 *
 * Each team is a run profile (codex-profile.js) named `team:<id>`: its own
 * CODEX_HOME, hence its own login, while the conversations are one directory all
 * of them link to:
 *
 *   <root>/sessions/  state/      the conversations, shared by every team
 *   <root>/team-<n>/sessions   -> ../sessions
 *   <root>/team-<n>/auth.json     this team's login (0600), written by `codex login`
 *   <root>/team-<n>/team.json     name, real name, last four, expiry, last check — no secret
 *   <root>/team-<n>/token         a pasted token that is not logged in yet (0600)
 *   <root>/.login/                the sign-in that is open now (codex-login.js)
 *
 * A login is made by signing in or from a pasted token; only the latter has a last
 * four and an expiry. Both take the same checks and the same card.
 *
 * The first `codexteam` command line tool wrote the same auth.json + team.json
 * (name, last4, account, plan, added, astra, said, usedPercent); those fields are
 * kept up here, and what else a check found sits next to them.
 *
 * The builtin first team is the ChatGPT login this host already has. Its
 * auth.json is a LINK, never a copy: the refresh token in it works for one file
 * only, and codex refreshes through the link. Once that login is dead, the owner may
 * sign the first team in here instead (`own`): then it has a file like the others.
 *
 * `config/codex-teams.local.json` says where all this lives. Without that file
 * the feature is off and nothing here runs.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TeamError, createCodexLogin, writePrivate } from './codex-login.js'
import { ASTRA, VERDICTS, checkCodexLogin, isLoginError, tokenExpiry } from './codex-team-check.js'

export { TeamError }
export const TEAM_PREFIX = 'team:'
/** Is this the run profile of a secretary's seat (see seats() below)? */
export function isSeatProfile(name) {
  if (!name) return false
  try { return !!codexTeams()?.seats().some((s) => s.profile === name) } catch (err) { console.error(`[codex-teams] ${err.message}`); return false }
}
export const isTeamProfile = (name) => typeof name === 'string' && name.startsWith(TEAM_PREFIX)
const CONFIG_PATH = process.env.NANOCODE_CODEX_TEAMS_CONFIG || join(dirname(fileURLToPath(import.meta.url)), '..', 'config', 'codex-teams.local.json')
const DAY = 86_400
const NUMERALS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十']

const localTime = (ms) => { const d = new Date(ms); return new Date(ms - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 19).replace('T', ' ') }
const expiry = (fromMs, days) => (Number(days) > 0 ? Math.floor(fromMs / 1000) + Number(days) * DAY : null)

export function createCodexTeams({ config, check = checkCodexLogin, loginSeconds, now = Date.now }) {
  const { root, codexPath, pathPrepend = [], env = {}, builtin, seats: seatsFile } = config
  const at = (id, file) => join(root, id, file)
  const checking = new Map() // id -> promise of the check that runs now

  const number = (id) => (id === builtin?.id ? 0 : Number(/^team-(\d+)$/.exec(id)?.[1] ?? NaN))
  /** Every team, the builtin one first, then in the order they were added. */
  const load = () => readdirSync(root).filter((id) => !Number.isNaN(number(id)) && existsSync(at(id, 'team.json')))
    .sort((a, b) => number(a) - number(b)).map((id) => ({ ...JSON.parse(readFileSync(at(id, 'team.json'), 'utf8')), id }))
  function find(id) {
    const team = load().find((t) => t.id === id)
    if (!team) throw new TeamError(404, '没有这个团队，可能已经删掉了')
    return team
  }
  /** Change one team. A team deleted meanwhile stays deleted. */
  function update(id, patch) {
    if (!existsSync(at(id, 'team.json'))) return
    const { id: _, ...team } = { ...find(id), ...patch }
    writePrivate(at(id, 'team.json'), JSON.stringify(team, null, 1))
  }
  const newId = () => `team-${Math.max(0, ...load().map((t) => number(t.id))) + 1}`
  /** What a check found, in our words and in the fields `codexteam` reads. */
  const verdictFields = (v) => ({ check: v, astra: v.ok, said: v.say })
  const checkOf = (t) => t.check ?? (t.said ? { kind: t.astra ? 'ok' : 'other', ok: !!t.astra, say: t.said, where: null, raw: '', at: t.added } : null)
  /** All a finished check has to say about a team. */
  const newsOf = ({ limits, models, account, plan, workspace, ...verdict }) => ({
    ...verdictFields(verdict), ...(account ? { account } : {}), ...(plan ? { plan } : {}), ...(workspace ? { workspace } : {}),
    ...(limits ? { limits, usedPercent: limits.primaryUsedPercent } : {}), ...(models.length ? { models } : {}),
  })
  const canRetry = (id) => id === builtin?.id || existsSync(at(id, 'auth.json')) || existsSync(at(id, 'token'))
  /** Signed in, as opposed to a token: codex renews it by itself. */
  const signedIn = (t) => t.id === builtin?.id || (existsSync(at(t.id, 'auth.json')) && !t.last4)
  /** May signing in again help this team? */
  const canMend = (t) => !canRetry(t.id) || !!VERDICTS[checkOf(t)?.kind]?.mend
  const loginOf = (id) => (existsSync(at(id, 'auth.json')) ? JSON.parse(readFileSync(at(id, 'auth.json'), 'utf8')) : {})
  const accountOf = (t) => loginOf(t.id).tokens?.account_id || t.account
  /** The real name for a team its owner did not name; two teams never share one. */
  function realName(team, workspace) {
    if (!workspace || !team.auto) return team.name
    const taken = load().filter((t) => t.id !== team.id).map((t) => t.name)
    for (let i = 1; ; i++) { const n = i > 1 ? `${workspace} ${i}` : workspace; if (!taken.includes(n)) return n }
  }
  /** Until the real name is known: 一队、二队… */
  function freeName() {
    const taken = load().map((t) => t.name)
    for (let i = 0; ; i++) { const n = `${NUMERALS[i] ?? i + 1}队`; if (!taken.includes(n)) return n }
  }

  /**
   * The secretary seats that run on these teams, as whoever set them up wrote them
   * down (config `seats`): { S1: { engine, team, name, profile, home, tab } }.
   * No file = no seats. A seat's auth.json is a link to that of its team.
   */
  function seats() {
    if (!seatsFile || !existsSync(seatsFile)) return []
    try {
      return Object.entries(JSON.parse(readFileSync(seatsFile, 'utf8'))).map(([seat, s]) => ({ ...s, seat }))
    } catch (err) { console.error(`[codex-teams] ${seatsFile} is not readable: ${err.message}`); return [] }
  }
  /** The team whose login the CODEX_HOME `home` links to, or null. */
  function teamOfHome(home) {
    try {
      const dir = dirname(resolve(home, readlinkSync(join(home, 'auth.json'))))
      return load().find((t) => realpathSync(join(root, t.id)) === realpathSync(dir))?.id ?? null
    } catch { return null } // no such link: a login of its own
  }

  function makeHome(id) {
    for (const d of ['sessions', 'state', id]) mkdirSync(join(root, d), { recursive: true, mode: 0o700 })
    if (!existsSync(at(id, 'sessions'))) symlinkSync('../sessions', at(id, 'sessions'))
  }

  /** The run profile of a team; codex-profile.js validates it like any other. */
  function profile(id, sandbox) {
    find(id)
    makeHome(id) // one that `codexteam` put here has only its login
    return {
      codexPath, codexHome: join(root, id), sandbox, model: ASTRA, effort: 'high', pathPrepend,
      env: { ...env, CODEX_SQLITE_HOME: join(root, 'state'), CODEX_ACCESS_TOKEN: null, OPENAI_API_KEY: null, CODEX_API_KEY: null },
    }
  }

  function childEnv(home) {
    const e = { ...process.env, ...env, CODEX_HOME: home, CODEX_SQLITE_HOME: join(root, 'state') }
    for (const k of ['CODEX_ACCESS_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY']) delete e[k]
    e.PATH = [...pathPrepend, process.env.PATH].join(':')
    return e
  }

  async function runCheck(id, scratch) {
    makeHome(id)
    const team = find(id)
    const pending = at(id, 'token')
    const login = at(id, 'auth.json')
    const token = existsSync(pending) ? readFileSync(pending, 'utf8') : null
    const stored = token === null ? loginOf(id).personal_access_token ?? null : null
    rmSync(scratch, { recursive: true, force: true })
    mkdirSync(scratch, { mode: 0o700 })
    const verdict = await check({
      codexPath, env: childEnv(token === null ? join(root, id) : scratch), token, stored, dir: join(scratch, 'ws'),
      sameTeam: (acct) => load().find((t) => t.id !== id && accountOf(t) === acct)?.name,
    })
    const news = newsOf(verdict)
    if (token === null) return update(id, { ...news, name: realName(find(id), verdict.workspace) })
    if (!verdict.ok && existsSync(login) && checkOf(team)?.ok) { // the old login stays in use
      rmSync(pending)
      return update(id, { replaceFailed: news.check })
    }
    if (!VERDICTS[verdict.kind].keep) {
      rmSync(login, { force: true })
      rmSync(pending)
      return update(id, { ...verdictFields(news.check), last4: null, account: '', expiresAt: null, replaceFailed: null })
    }
    if (existsSync(join(scratch, 'auth.json'))) {
      renameSync(join(scratch, 'auth.json'), login)
      rmSync(pending)
    } else rmSync(login, { force: true })
    update(id, { ...news, name: realName(find(id), verdict.workspace), last4: token.slice(-4), added: localTime(now()), expiresAt: tokenExpiry(token) || team.pendingExpiresAt, replaceFailed: null })
  }

  /**
   * Check a team in the background; the page polls list(). A pasted token waits in
   * its `token` file (so a restart does not lose it) and is logged in to a scratch
   * home: it only takes the team over when it is good — or when the login it would
   * replace is not.
   */
  function startCheck(id) {
    if (checking.has(id)) throw new TeamError(409, '这个团队正在验，等它出结果')
    const scratch = join(root, `.check-${id}`)
    const run = runCheck(id, scratch).catch((err) => {
      console.error(`[codex-teams] ${id}: check failed: ${err?.message || err}`)
      update(id, verdictFields({ kind: 'other', ok: false, say: `没验成：${err?.message || err}`, where: null, raw: '', at: new Date().toISOString() }))
    }).finally(() => { rmSync(scratch, { recursive: true, force: true }); checking.delete(id) })
    checking.set(id, run)
    return run
  }

  /**
   * A sign-in just succeeded in `home`: which team is it, is it good, and only then
   * move it (never copy) to that team. `wanted` = the team whose card asked for it.
   */
  async function adopt(home, wanted) {
    const account = JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8')).tokens.account_id
    const asked = load().find((t) => t.id === wanted)
    let mine = load().find((t) => accountOf(t) === account)
    if (mine && mine.id !== wanted) {
      await (checking.get(mine.id) ?? startCheck(mine.id)) // is its login dead, as of now?
      mine = load().find((t) => t.id === mine.id)
      if (mine && !canMend(mine)) throw new TeamError(409, `和「${mine.name}」是同一个 team，在 ChatGPT 那页切到另一个再来一次。`)
    } else if (!mine && asked && accountOf(asked)) throw new TeamError(409, `这次选的不是「${asked.name}」那个 team。在 ChatGPT 那页切到它再来一次；要加新的，点最上面的「登录一个 team」。`)
    const old = mine ?? asked
    if (!old) return place(home, null, account)
    await checking.get(old.id)
    const run = place(home, old, account)
    checking.set(old.id, run)
    return run.finally(() => checking.delete(old.id))
  }
  async function place(home, old, account) {
    const verdict = await check({ codexPath, env: childEnv(home), dir: join(home, 'ws') })
    const news = newsOf(verdict)
    if (!VERDICTS[verdict.kind].keep || verdict.kind === 'relogin') throw new TeamError(409, `这次登录 OpenAI 不认。${old ? '原来的没动。' : ''}再来一次就行。`, verdict.raw)
    if (old && !verdict.ok && checkOf(find(old.id))?.ok) { // the old login stays in use
      update(old.id, { replaceFailed: news.check })
      throw new TeamError(409, `新的没换上，「${old.name}」还在用原来的：${verdict.say}`, verdict.raw)
    }
    const id = old?.id ?? newId()
    makeHome(id)
    chmodSync(join(home, 'auth.json'), 0o600)
    renameSync(join(home, 'auth.json'), at(id, 'auth.json')) // for the builtin team: in place of the link, not through it
    rmSync(at(id, 'token'), { force: true })
    const own = id === builtin?.id
    const team = { ...(old ? find(id) : { name: freeName(), auto: true }), ...(own ? { own, auto: true } : {}), id }
    const { id: _, ...rest } = { ...team, ...news, account, name: realName(team, verdict.workspace), last4: null, expiresAt: null, added: localTime(now()), replaceFailed: null }
    writePrivate(at(id, 'team.json'), JSON.stringify(rest, null, 1))
    return id
  }

  function takeToken(id, token, days) {
    if (id === builtin?.id) throw new TeamError(400, '自带的这一份不收令牌，掉线了点「重新登录」就行；要加新的团队请换个名字')
    if (checking.has(id)) throw new TeamError(409, '这个团队正在验，等它出结果')
    writePrivate(at(id, 'token'), token)
    update(id, { pendingExpiresAt: expiry(now(), days) })
    startCheck(id)
  }

  const cleanName = (name) => {
    const n = String(name ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 40)
    if (/^(?:at-|sk-|eyJ)/.test(n)) throw new TeamError(400, '名字那一栏里像是一把令牌，贴到令牌框里')
    return n
  }
  const cleanToken = (token) => {
    const s = String(token ?? '').replace(/[\x00-\x20\x7f]/g, '')
    if (!s) throw new TeamError(400, '还没贴令牌')
    if (s.length > 8000) throw new TeamError(400, '贴进来的东西太长了，不像令牌，重新复制一次')
    return s
  }
  mkdirSync(root, { recursive: true, mode: 0o700 })
  chmodSync(root, 0o700)
  if (builtin) {
    makeHome(builtin.id)
    if (!existsSync(at(builtin.id, 'team.json'))) writePrivate(at(builtin.id, 'team.json'), JSON.stringify({ name: builtin.name, last4: null }))
    if (!find(builtin.id).own) {
      // Straight to the real file: codex replaces the file its link points at.
      rmSync(at(builtin.id, 'auth.json'), { force: true })
      symlinkSync(existsSync(builtin.login) ? realpathSync(builtin.login) : builtin.login, at(builtin.id, 'auth.json'))
    }
  }
  // Not looked at by this code yet, or before it asked for the real name.
  for (const t of load()) if ((!t.check || t.workspace === undefined) && canRetry(t.id)) startCheck(t.id)
  const login = createCodexLogin({ dir: join(root, '.login'), codexPath, env: childEnv, adopt, lifeSeconds: loginSeconds, now })

  return {
    profile,
    seats,
    teamOfHome,
    /** The one sign-in: start(team?), paste(address), cancel(), view(). */
    login: { ...login, start: (id) => { if (id) find(id); return login.start(id) } },
    /** What the page may see. Never a token or an address: only the last four. */
    list: () => load().map((t) => ({
      id: t.id, name: t.name, workspace: t.workspace || null, builtin: t.id === builtin?.id, followsWindows: t.id === builtin?.id && !t.own,
      signedIn: signedIn(t), canMend: canMend(t), last4: t.last4 || null, added: t.added || null, expiresAt: t.expiresAt || null,
      daysLeft: t.expiresAt ? Math.ceil((t.expiresAt - now() / 1000) / DAY) : null,
      checking: checking.has(t.id), canRetry: canRetry(t.id), check: checkOf(t), replaceFailed: t.replaceFailed || null,
      limits: t.limits || null, models: t.models || [], seats: seats().filter((s) => s.team === t.id).map((s) => s.seat),
    })),
    /** A new team, or — same name again — a new token for that one. No name = its real one, once known. Returns its id. */
    put({ name, token, days }) {
      const given = cleanName(name)
      // Nameless again after a paste that failed = another try for that one.
      const n = given || load().find((t) => !checking.has(t.id) && !canRetry(t.id))?.name || freeName()
      const secret = cleanToken(token)
      const old = load().find((t) => t.name === n)
      const id = old?.id ?? newId()
      if (!old) {
        makeHome(id)
        writePrivate(at(id, 'team.json'), JSON.stringify({ name: n, auto: !given, last4: null, account: '' }))
      }
      takeToken(id, secret, days)
      return id
    },
    /** New name, and/or how many days the token was made for (counted from the day it came in). */
    edit(id, { name, days }) {
      const team = find(id)
      const n = cleanName(name)
      if (!n) throw new TeamError(400, '给这个团队起个名字')
      if (load().some((t) => t.name === n && t.id !== id)) throw new TeamError(409, '已经有一个团队叫这个名字')
      update(id, { name: n, ...(n !== team.name ? { auto: false } : {}), ...(days ? { expiresAt: expiry(Date.parse(team.added.replace(' ', 'T')), days) } : {}) })
    },
    replaceToken(id, { token, days }) { find(id); takeToken(id, cleanToken(token), days) },
    recheck(id) {
      find(id)
      if (!canRetry(id)) throw new TeamError(409, '上次那个令牌不能用，没有存下来，重新贴一次')
      startCheck(id)
    },
    remove(id) {
      find(id)
      if (id === builtin?.id) throw new TeamError(400, '这一份是这台电脑自带的登录，不能在这里删')
      if (checking.has(id)) throw new TeamError(409, '这个团队正在验，等它出结果再删')
      rmSync(join(root, id), { recursive: true, force: true }) // `sessions` in it is a link: the conversations stay
    },
    /** What a finished turn told: the balance, or that the login no longer works (then find out why). */
    noteTurn(id, { limits, error }) {
      // An answer without figures leaves the last known ones, but it does prove the team is not spent.
      const figures = limits && (limits.limitReached || [limits.balance, limits.primaryUsedPercent, limits.secondaryUsedPercent].some((n) => n != null))
      if (figures) update(id, { limits: { ...limits, at: limits.at || new Date().toISOString() }, usedPercent: limits.primaryUsedPercent })
      else if (!error && existsSync(at(id, 'team.json')) && find(id).limits?.limitReached) update(id, { limits: null })
      if (error && isLoginError(error) && !checking.has(id) && existsSync(at(id, 'team.json'))) startCheck(id)
    },
  }
}

let shared // undefined = not looked yet, null = this host has no teams
/** The teams of this host, or null when it has no config/codex-teams.local.json. */
export function codexTeams() {
  if (shared === undefined) shared = existsSync(CONFIG_PATH) ? createCodexTeams({ config: JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) }) : null
  return shared
}
