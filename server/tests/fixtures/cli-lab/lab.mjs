// Isolated nanocode server: own port, own HOME, own data dir, fake claude. Never touches a real host.
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, openSync, rmSync, existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { OWNED_NODE_ARGS, ownerEnvRemoving } from '../owner-watch.mjs'
const HERE = dirname(fileURLToPath(import.meta.url))
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const freePort = () => new Promise((res) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)) }) })
export async function lab(tree, name, { token = false, env = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), `cli-lab-${name}-`))
  for (const d of ['home/.claude', 'run/data', 'ws']) mkdirSync(join(root, d), { recursive: true })
  const P = 'p1', T = 't1', home = join(root, 'home'), sid = '11111111-2222-4333-8444-555555555555'
  mkdirSync(join(home, 'tok')); writeFileSync(join(home, 'tok/T5.token'), 'not-a-token', { mode: 0o600 })
  writeFileSync(join(root, 'run/data/nanocode.json'), JSON.stringify({ projects: [{ id: P, name: 'lab', cwd: join(root, 'ws'), created_at: 1 }],
    settings: { claude_driver: 'cli' }, tabs: { [P]: [{ id: T, type: 'claude', label: 'seat', claudeSessionId: sid, claudeSessionStarted: true, ...(token ? { claudeConfigDir: join(home, '.claude-team5') } : {}) }] } }))
  const L = { root, home, P, T, sid, key: `${P}:claude:${T}`, port: await freePort(), dataFile: join(root, 'run/data/nanocode.json') }
  L.start = async ({ ensure = true } = {}) => {
    const log = openSync(join(root, 'server.log'), 'a')
    L.proc = spawn(process.execPath, [...OWNED_NODE_ARGS, '-r', join(HERE, 'preload.cjs'), join(tree, 'server/index.js')], { cwd: join(root, 'run'), stdio: ['ignore', log, log],
      env: { ...ownerEnvRemoving(root), TMPDIR: tmpdir(), HOME: home, PATH: dirname(process.execPath) + ':/usr/bin:/bin', HOST: '127.0.0.1', PORT: String(L.port), LANG: 'C.UTF-8', CLAUDE_OAUTH_TOKEN_DIR: join(home, 'tok'), NANOCODE_CLAUDE_CODE_EXECUTABLE: join(HERE, 'fake_claude.py'), ...env } })
    const up = await L.until(() => L.log().includes(`running on http://127.0.0.1:${L.port}`) ? 'up' : L.log().includes(`EADDRINUSE: address already in use 127.0.0.1:${L.port}`) ? 'taken' : null, 15_000)
    if (up === 'taken') { await L.kill(); L.port = await freePort(); return L.start({ ensure }) } // another test got the port between the probe and listen
    if (!up) throw new Error('server did not start:\n' + L.log().slice(-2000))
    if (!ensure) return
    const r = await L.post(`/api/projects/${P}/tabs/${T}/claude-session`, {}); if (!r.ok) throw new Error('ensure: ' + JSON.stringify(r))
  }
  L.get = async (u) => (await fetch(`http://127.0.0.1:${L.port}${u}`, { signal: AbortSignal.timeout(5000) })).json()
  L.post = async (u, b, method = 'POST') => (await fetch(`http://127.0.0.1:${L.port}${u}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(b), signal: AbortSignal.timeout(5000) })).json()
  L.say = async (text, sendNow = false) => { const r = await L.post(`/api/sessions/${encodeURIComponent(L.key)}/inject`, { text, sendNow }); if (!r.ok) throw new Error('inject refused: ' + JSON.stringify(r)); return r }
  L.row = async () => (await L.get('/api/sessions')).sessions.find((s) => s.sessionKey === L.key)
  L.ctl = (k, v) => k === 'hold' ? writeFileSync(join(home, 'ctl.json'), JSON.stringify({ hold: v })) : writeFileSync(join(home, 'ctl.' + k), typeof v === 'object' ? JSON.stringify(v) : String(v))
  // slice: the line being written right now is not complete yet
  L.rec = () => existsSync(join(home, 'received.jsonl')) ? readFileSync(join(home, 'received.jsonl'), 'utf8').split('\n').slice(0, -1).map((l) => JSON.parse(l)) : []
  L.turns = () => L.rec().filter((r) => r.kind === 'turn').map((r) => r.prompt)
  // every text claude got, plus what the prompt pointed to in a file
  L.seen = () => { const d = join(root, 'run/data/outbox', String(L.port), 'spill'); return L.turns().join('\n') + (existsSync(d) ? readdirSync(d).map((f) => readFileSync(join(d, f), 'utf8')).join('\n') : '') }
  L.log = () => readFileSync(join(root, 'server.log'), 'utf8')
  L.until = async (fn, ms, step = 50) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(step) } return null }
  L.kill = async (sig = 'SIGKILL') => { const p = L.proc; if (p && p.exitCode === null && p.signalCode === null) { const d = new Promise((r) => p.once('exit', r)); p.kill(sig); await d } }
  L.stop = async () => { await L.kill(); for (const r of L.rec()) { try { if (readFileSync(`/proc/${r.pid}/stat`, 'utf8').includes('fake_claude')) process.kill(r.pid, 'SIGKILL') } catch {} }
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }) }
  await L.start(); return L
}
