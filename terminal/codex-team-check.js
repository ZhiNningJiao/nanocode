/**
 * codex-team-check.js — is this ChatGPT team login good for GPT-6.3-Astra?
 *
 * Asks OpenAI in the order the answers get more specific, and names every "no"
 * in words the owner can act on: who is this token (whoami) -> `codex login` ->
 * name, balance and model list (`codex app-server`) -> one real sentence on Astra.
 * A login made by signing in (codex-login.js) starts at the third step.
 *
 * The token travels over stdin only: never in argv, the environment or a log,
 * and `redact` runs over every text that leaves this module.
 */
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { summarizeRateLimits, isCodexLimitMessage } from './codex-rate-limits.js'

export const ASTRA = 'gpt-6.3-astra'
const WHOAMI_URL = 'https://auth.openai.com/api/accounts/v1/user-auth-credential/whoami'
const TOKENS_PAGE = 'https://chatgpt.com/admin/access-tokens'
const PERMISSIONS_PAGE = 'https://chatgpt.com/admin/permissions'

/**
 * kind -> what the page says and where to fix it. `keep`: the login itself may be fine, so hold on to it for "try again".
 * `mend`: signing in again may help.
 */
export const VERDICTS = {
  ok: { keep: true, say: '能用 Astra 6.3。' },
  wrong: { mend: true, say: '令牌贴错了：OpenAI 不认识它。回到建令牌的页面，整串重新复制；找不到了就新建一个。', where: TOKENS_PAGE },
  expired: { mend: true, say: '这个令牌过期了。去建令牌的页面新建一个，再贴进来。', where: TOKENS_PAGE },
  revoked: { mend: true, say: '这个令牌失效了，多半是被撤销了。去建令牌的页面新建一个，再贴进来。', where: TOKENS_PAGE },
  sameteam: { say: '这把令牌和已经放进来的一个是同一个团队，多半是网页上忘了切换。到 chatgpt.com 左下角切到另一个团队，再建一把。', where: TOKENS_PAGE },
  localoff: { keep: true, say: '这个团队没打开本机 Codex。请团队管理员在权限页打开「Allow members to use Codex locally」，然后回来点「再试」，不用重来。', where: PERMISSIONS_PAGE },
  noastra: { keep: true, say: '登录没问题，但这个团队用不了 Astra 6.3。请团队管理员在 ChatGPT 后台的模型设置里打开它，然后点「再试」；或者先用别的团队。', where: 'https://chatgpt.com/admin' },
  empty: { keep: true, say: '登录没问题，但这个团队的额度用完了。加了额度以后点「再试」，或者先用别的团队。', where: 'https://chatgpt.com/admin/billing' },
  relogin: { keep: true, mend: true, say: '这份登录失效了，要重新登录。' },
  unreachable: { keep: true, say: '连不上 OpenAI，不是登录的问题。可能是断网，或者服务器上的转发代理没在跑。过一会儿点「再试」。' },
  timeout: { keep: true, say: '55 秒内没等到结果，还不能说行不行。过一会儿点「再试」。' },
  other: { keep: true, mend: true, say: '没通过，但认不出是哪种原因，OpenAI 的原话在下面。' },
}

export function redact(text, token) {
  let s = String(text || '')
  if (token) s = s.split(token).join('[令牌]')
  return s.replace(/\b(?:at|sk|rt|ac)[-_.\d][\w.-]{8,}/g, '[令牌]').replace(/\b(code|id_token)=[^&\s]+/g, '$1=[打码]').replace(/\beyJ[\w.-]{10,}/g, '[令牌]').replace(/\s+/g, ' ').trim().slice(0, 300)
}

const isJwt = (t) => /^[\w-]+\.[\w-]+\.[\w-]+$/.test(t)

/** Seconds since the epoch, or null. Only the JWT form of a token says when it ends. */
export function tokenExpiry(token) {
  if (!isJwt(token)) return null
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).exp || null } catch { return null }
}

/** What OpenAI or codex said -> verdict kind. The order matters: "expired" wins over a generic 403. */
export function classify(text) {
  const s = String(text || '')
  if (isCodexLimitMessage(s) || /usage_limit_reached|insufficient_quota/i.test(s)) return 'empty'
  if (/model.{0,80}(?:not supported|not available|does not exist|not have access)|model_not_found/i.test(s)) return 'noastra'
  if (/refresh token|log ?in again|sign in again|token_invalidated|not logged in|401 unauthorized|unauthorized \(401\)/i.test(s)) return 'relogin'
  if (/unknown personal access token|invalid.{0,20}token|agent identity|malformed|failed to (?:parse|decode)/i.test(s)) return 'wrong'
  if (/token.{0,30}expired|expired.{0,30}token/i.test(s)) return 'expired'
  if (/revoked/i.test(s)) return 'revoked'
  if (/(?:codex|local).{0,60}(?:disabled|not enabled|not allowed|not permitted|turned off|suspended)|(?:disabled|not enabled|not allowed|suspended).{0,60}(?:codex|local)/i.test(s)) return 'localoff'
  if (/error sending request|stream disconnected|could not resolve|failed to connect|connection (?:refused|reset|timed out)|connect tunnel failed|proxy|status 5\d\d|service unavailable/i.test(s)) return 'unreachable'
  return 'other'
}

/** Did a turn fail over who is asking (rather than over what was asked)? codex often says no more than "status 403". */
export const isLoginError = (text) => /status:? 40[13]\b/i.test(text) || ['relogin', 'expired', 'revoked', 'localoff', 'wrong'].includes(classify(text))

/** Run a program, feed it `input`, collect its output. Kills the whole process group on abort. */
export function run(cmd, args, { env, input, signal, cwd }) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const p = spawn(cmd, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
    let out = '', err = ''
    const stop = () => { try { process.kill(-p.pid, 'SIGKILL') } catch { /* already gone */ } }
    signal.addEventListener('abort', stop, { once: true })
    p.stdout.on('data', (d) => { out += d })
    p.stderr.on('data', (d) => { err = (err + d).slice(-20_000) })
    p.stdin.on('error', () => { /* it quit before reading; the exit code tells */ })
    p.on('error', reject)
    p.on('close', (code) => {
      signal.removeEventListener('abort', stop)
      if (signal.aborted) reject(signal.reason)
      else resolve({ code, out, err })
    })
    p.stdin.end(input)
  })
}

/** Which team is this token of? -> { account, plan }, or why not (codex itself would only say "status 403"). */
async function whoami(token, { env, signal }) {
  const r = await run('curl', ['-sS', '-m', '20', '-H', '@-', '-w', '\n%{http_code}', WHOAMI_URL], { env, signal, input: `Authorization: Bearer ${token}\n` })
  if (r.code !== 0) return { kind: 'unreachable', raw: r.err }
  const at = r.out.lastIndexOf('\n')
  const status = Number(r.out.slice(at + 1))
  const body = r.out.slice(0, at)
  if (status === 200) {
    const o = JSON.parse(body)
    return { account: o.chatgpt_account_id, plan: o.chatgpt_plan_type }
  }
  const kind = classify(body)
  return { kind: kind === 'other' && status >= 500 ? 'unreachable' : kind, raw: `HTTP ${status} ${body}` }
}

/** Real name, plan, balance and model list of a login, over codex's own app-server. */
export async function readCodexAccount({ codexPath, env, signal }) {
  const p = spawn(codexPath, ['app-server'], { env, stdio: ['pipe', 'pipe', 'ignore'], detached: true })
  const stop = () => { try { process.kill(-p.pid, 'SIGKILL') } catch { /* already gone */ } }
  signal.addEventListener('abort', stop, { once: true })
  const answers = new Map()
  try {
    await new Promise((resolve, reject) => {
      let buf = ''
      p.on('error', reject)
      p.stdin.on('error', () => { /* 'close' reports it */ })
      p.on('close', () => reject(signal.aborted ? signal.reason : new Error('codex app-server quit')))
      p.stdout.on('data', (d) => {
        buf += d
        const lines = buf.split('\n')
        buf = lines.pop()
        try {
          for (const m of lines.map((l) => JSON.parse(l))) if (m.id !== undefined && !m.method) answers.set(m.id, m)
        } catch (err) { reject(err) }
        if (answers.size === 4) resolve()
      })
      const ask = (o) => p.stdin.write(`${JSON.stringify(o)}\n`)
      ask({ id: 0, method: 'initialize', params: { clientInfo: { name: 'nanocode', version: '1' } } })
      ask({ method: 'initialized' })
      ask({ id: 1, method: 'account/rateLimits/read' })
      ask({ id: 2, method: 'model/list', params: {} })
      ask({ id: 3, method: 'account/read', params: { refreshToken: false } })
    })
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
  }
  const r = answers.get(1).result?.rateLimits
  const who = answers.get(3).result?.account
  return {
    workspace: who?.workspaceName, ...(who?.planType ? { plan: who.planType } : {}),
    limits: r ? summarizeRateLimits({
      credits: r.credits && { balance: r.credits.balance, has_credits: r.credits.hasCredits, unlimited: r.credits.unlimited },
      primary: r.primary && { used_percent: r.primary.usedPercent },
      secondary: r.secondary && { used_percent: r.secondary.usedPercent },
      plan_type: r.planType, rate_limit_reached_type: r.rateLimitReachedType, spend_control_reached: r.spendControlReached,
    }, new Date().toISOString()) : null,
    models: (answers.get(2).result?.data || []).filter((m) => !m.hidden)
      .map((m) => ({ slug: m.id, efforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort) })),
  }
}

/** One sentence on Astra. Returns null when it answered, else the verdict. */
async function tryAstra({ codexPath, env, signal, dir }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const r = await run(codexPath, ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only', '-C', dir, '-m', ASTRA,
    '-c', 'model_reasoning_effort="low"', '-c', 'features.apps=false', '-c', 'features.plugins=false', '-'],
    { env, signal, input: 'Reply with the single word: ok' })
  const events = r.out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l))
  if (events.some((e) => e.type === 'turn.completed')) return null
  const said = events.filter((e) => e.type === 'turn.failed' || e.type === 'error').map((e) => e.error?.message || e.message).pop() || r.err
  return { kind: classify(said), raw: said }
}

/**
 * Check one login. `token` = a newly pasted one (it is logged in to env.CODEX_HOME
 * first); null = the login that is already there, whose token, if it is one, comes as
 * `stored`; without one it came from signing in.
 * `sameTeam(account)` names the team that already has this account, if any.
 * -> { kind, ok, say, where, raw, at, limits, models, workspace, account, plan }
 */
export async function checkCodexLogin({ codexPath, env, token = null, stored = null, sameTeam = () => undefined, dir, timeoutMs = 55_000 }) {
  const signal = AbortSignal.timeout(timeoutMs)
  const signedIn = token === null && stored === null
  let who = {}
  let account = { limits: null, models: [] }
  const verdict = (found, raw = '') => {
    let kind = found
    if (signedIn && ['wrong', 'expired', 'revoked'].includes(found)) kind = 'relogin'
    if (!signedIn && found === 'relogin') kind = /expired/i.test(raw) ? 'expired' : 'revoked'
    const { say, where = null } = VERDICTS[kind]
    return { kind, ok: kind === 'ok', say, where, raw: kind === 'ok' ? '' : redact(raw, token ?? stored), at: new Date().toISOString(), ...account, ...who }
  }
  try {
    if (token !== null) {
      if (!token.startsWith('at-') && !isJwt(token)) return verdict('wrong', token.startsWith('sk-') ? '这是 API 密钥（sk- 开头），不是团队的访问令牌' : '访问令牌是 at- 开头的一长串')
    }
    if ((token ?? stored)?.startsWith('at-')) {
      const r = await whoami(token ?? stored, { env, signal })
      if (r.kind) return verdict(r.kind, r.raw)
      who = r
      const other = token !== null && sameTeam(r.account)
      if (other) {
        const v = verdict('sameteam')
        return { ...v, say: v.say.replace('已经放进来的一个', `「${other}」`) }
      }
    }
    if (token !== null) {
      const login = await run(codexPath, ['login', '--with-access-token'], { env, signal, input: token })
      if (login.code !== 0) return verdict(classify(login.err), login.err)
    }
    account = await readCodexAccount({ codexPath, env, signal })
    const no = await tryAstra({ codexPath, env, signal, dir })
    if (no) return verdict(no.kind, no.raw)
    // It answered, so it is not spent, whatever the figures look like (an enterprise team reports none).
    if (account.limits) Object.assign(account.limits, { limitReached: false, reason: null })
    return verdict('ok')
  } catch (err) {
    if (signal.aborted) return verdict('timeout')
    return verdict('other', err?.message || String(err))
  }
}
