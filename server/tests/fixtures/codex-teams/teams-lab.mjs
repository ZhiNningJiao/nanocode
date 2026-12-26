// An isolated nanocode server (cli-lab) with ChatGPT teams switched on, behind the loopback stand-in for OpenAI.
// NANOCODE_TEST_CODEX=<real codex 0.177+> runs the same tests on the real program instead of fake_codex.mjs.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { lab, sleep } from '../cli-lab/lab.mjs'
const HERE = dirname(fileURLToPath(import.meta.url))
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
/** What the Codex app on Windows leaves behind after signing in. */
export const browserLogin = (team, { dead = false } = {}) => {
  const jwt = [b64({ alg: 'RS256' }), b64({ exp: Math.floor(Date.now() / 1000) + (dead ? -60 : 3600), email: `${team}@example.com`, 'https://api.openai.com/auth': { chatgpt_account_id: `acct-${team}`, chatgpt_user_id: 'user-1', chatgpt_plan_type: 'business' } }), 'c2ln'].join('.')
  return JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: jwt, access_token: jwt, refresh_token: `rt1.${dead ? 'dead.' : ''}${team}`, account_id: `acct-${team}` }, last_refresh: new Date().toISOString() })
}
export async function teamsLab(tree, name, { builtin = true, dead = false, byTool = [], env = {} } = {}) {
  process.umask(0o022) // a usual one: privacy must not depend on the starter's
  const dir = mkdtempSync(join(tmpdir(), `teams-lab-${name}-`))
  const net = join(dir, 'net'), root = join(dir, 'teams'), win = join(dir, 'windows'), seen = join(dir, 'spawned.jsonl')
  for (const d of [net, win]) mkdirSync(d)
  const mock = spawn('python3', ['-I', join(HERE, 'mock_openai.py'), net], { stdio: 'ignore' })
  for (let i = 0; i < 100 && !existsSync(join(net, 'port')); i++) await sleep(100)
  const proxy = `http://127.0.0.1:${readFileSync(join(net, 'port'), 'utf8')}`
  writeFileSync(join(win, 'auth.json'), browserLogin('wwww', { dead }), { mode: 0o600 })
  symlinkSync(join(win, 'auth.json'), join(dir, 'other-auth.json')) // the host's login may itself be a link
  // What was put here before: a team directory with these two files, nothing else. { name, token } or { name, login }.
  byTool.forEach((t, i) => {
    const d = join(root, `team-${i + 1}`); mkdirSync(d, { recursive: true, mode: 0o700 })
    writeFileSync(join(d, 'auth.json'), t.login ? browserLogin(t.login, t) : JSON.stringify({ personal_access_token: t.token }), { mode: 0o600 })
    writeFileSync(join(d, 'team.json'), JSON.stringify({ name: t.name, last4: t.token ? t.token.slice(-4) : '', account: `acct-${t.login || t.token.split('-').at(-1)}`, plan: 'enterprise', added: '2026-01-02 03:04:05', astra: true, said: '能用 Astra 6.3', usedPercent: null }), { mode: 0o600 })
  })
  const config = join(dir, 'codex-teams.json')
  writeFileSync(config, JSON.stringify({ root, codexPath: process.env.NANOCODE_TEST_CODEX || join(HERE, 'fake_codex.mjs'), pathPrepend: [dirname(process.execPath)],
    env: { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, NO_PROXY: '127.0.0.1,localhost', CODEX_CA_CERTIFICATE: join(net, 'ca.pem'), CURL_CA_BUNDLE: join(net, 'ca.pem'), FAKE_CODEX_LOG: seen },
    ...(builtin ? { builtin: { id: 'host', name: '本机已登录', login: join(dir, 'other-auth.json') } } : {}) }))
  const L = await lab(tree, name, { env: { NANOCODE_CODEX_TEAMS_CONFIG: config, ...env } })
  const X = { ...L, L, dir, net, root, win, config, seen }
  X.call = async (method, path, body) => { const r = await fetch(`http://127.0.0.1:${L.port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(10_000) }); return { status: r.status, text: await r.clone().text(), body: await r.json().catch(() => null) } }
  X.teams = async () => (await X.call('GET', '/api/codex/teams')).body.teams
  X.team = async (id) => (await X.teams()).find((t) => t.id === id)
  X.done = (id, ms = 60_000) => L.until(async () => { const t = await X.team(id); return t && !t.checking ? t : null }, ms, 150)
  X.paste = async (name, token, days = 30) => { const r = await X.call('POST', '/api/codex/teams', { name, token, days }); if (r.status !== 200) throw new Error(r.text); return X.done(r.body.id) }
  X.login = async () => (await X.call('GET', '/api/codex/teams')).body.login
  /** Open a sign-in; -> its answer address for one team, as the browser would show it. */
  X.signIn = async (team) => {
    const r = await X.call('POST', '/api/codex/login', { team }); if (r.status !== 200) throw new Error(r.text)
    const q = new URL(r.body.login.link).searchParams
    return (code) => `${q.get('redirect_uri')}?code=ac_${code}&scope=openid+profile&state=${q.get('state')}`
  }
  X.answer = (url) => X.call('POST', '/api/codex/login/answer', { url })
  /** What the sign-in came to. */
  X.signedIn = (ms = 60_000) => L.until(async () => { const l = await X.login(); return ['done', 'failed'].includes(l?.phase) ? l : null }, ms, 150)
  X.openTab = async (profile, more = {}) => (await X.call('POST', `/api/projects/${L.P}/tabs`, { type: 'codex', codexProfile: profile, ...more })).body
  X.tab = async (id) => (await X.call('GET', `/api/projects/${L.P}/tabs`)).body.find((t) => t.id === id)
  /** What a page that opens this tab now is shown. */
  X.wsText = async (tabId) => {
    const ws = new WebSocket(`ws://127.0.0.1:${L.port}/ws/terminal`); let s = ''
    ws.on('message', (m) => { s += m }); ws.on('open', () => ws.send(JSON.stringify({ type: 'attach', projectId: L.P, sessionType: 'bash', tabType: 'codex', tabId, cols: 80, rows: 24 })))
    await sleep(800); ws.close(); return s
  }
  X.session = async (tabId) => (await L.get('/api/sessions')).sessions.find((s) => s.sessionKey === `${L.P}:codex:${tabId}`)
  X.say = async (tabId, text) => { const r = await L.post(`/api/sessions/${encodeURIComponent(`${L.P}:codex:${tabId}`)}/inject`, { text }); if (!r.ok) throw new Error(JSON.stringify(r)); await sleep(150); await L.until(async () => !(await X.session(tabId))?.busy, 30_000) }
  /** Every request a model got: which account asked, and what it was told. */
  X.asked = () => readFileSync(join(net, 'log.jsonl'), 'utf8').split('\n').slice(0, -1).map((l) => JSON.parse(l)).filter((r) => r.p.endsWith('/responses') && r.b?.input)
    .map((r) => ({ acct: r.acct, model: r.b.model, effort: r.b.reasoning?.effort, sealed: r.b.input.map((i) => i.encrypted_content).filter(Boolean), text: r.b.input.filter((i) => i.type === 'message' && i.role !== 'developer').map((i) => i.content.map((c) => c.text || '').join('')).filter((t) => !t.startsWith('<environment_context>')) }))
  X.rollouts = () => readdirSync(join(root, 'sessions'), { recursive: true }).filter((f) => f.endsWith('.jsonl'))
  // The log still says "running" from the first start, so ask the port.
  X.restart = async () => { await L.kill(); await L.start({ ensure: false }); await L.until(() => fetch(`http://127.0.0.1:${L.port}/api/health`).then(() => true, () => false), 15_000) }
  X.stop = async () => { await L.stop(); mock.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }) }
  return X
}
