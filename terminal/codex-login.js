/**
 * codex-login.js — the one sign-in to a ChatGPT team that may be open at a time.
 *
 * `codex login` does the signing in: it prints a link and waits on 127.0.0.1:1455
 * for the answer ChatGPT sends the browser to. That browser usually runs on another
 * machine, so the address it could not open is pasted into our page and handed to
 * 1455 from here. A browser on this machine reaches 1455 by itself.
 *
 *   <dir>/config.toml, auth.json   the CODEX_HOME of that sign-in
 *   <dir>/state.json               link, phase, what came of it (0600)
 *
 * All state is in that file: a page may come back later, and a host may run two
 * servers on the same teams. The code in an answer works once and is a secret all
 * the same: it goes from the request body to 1455, and is never logged or stored.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { join } from 'node:path'
import { classify, redact, run } from './codex-team-check.js'

const PORT = 1455 // written into the link by codex; OpenAI sends the browser nowhere else
const LINK = /(https:\/\/\S+\/oauth\/authorize\?\S+)\s/
const ANSWER = /(?:127\.0\.0\.1|localhost):1455(\/auth\/callback\?[^#]+)/i
const RESULT_SHOWN_MS = 10 * 60_000
const AGAIN = '再来一次就行。'

export class TeamError extends Error {
  /** `raw`: what OpenAI or codex said, already redacted. */
  constructor(status, message, raw = '') { super(message); this.status = status; this.raw = raw }
}

export function writePrivate(path, text) {
  const tmp = `${path}.${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, text, { mode: 0o600 })
  renameSync(tmp, path)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }

/** Who listens on 1455? null = nobody, else its name ('' when it is not ours to see). */
async function holderOfPort() {
  const taken = await new Promise((resolve) => {
    const s = net.connect(PORT, '127.0.0.1')
    s.on('connect', () => { s.destroy(); resolve(true) })
    s.on('error', () => resolve(false))
  })
  if (!taken) return null
  const { out } = await run('ss', ['-Hltnp', `sport = :${PORT}`], { env: process.env, signal: AbortSignal.timeout(3000) }).catch(() => ({ out: '' }))
  return /\(\("([^"]+)"/.exec(out)?.[1] ?? ''
}

/** Hand the answer to the waiting `codex login`, as the browser would have, redirect to its last page included. */
function deliver(path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path, timeout: 60_000 }, (res) => {
      res.resume()
      const next = res.headers.location && new URL(res.headers.location, `http://127.0.0.1:${PORT}`)
      if (next && Number(next.port) === PORT) deliver(next.pathname + next.search).then(resolve, reject)
      else res.on('end', resolve)
    }).on('timeout', function () { this.destroy(new Error('timed out')) }).on('error', reject)
  })
}

/**
 * @param dir       where the sign-in lives; wiped for each new one
 * @param env       (home) => environment of codex with that CODEX_HOME
 * @param adopt     async (home, team) => id of the team that now has the login in home/auth.json; throws TeamError to refuse
 */
export function createCodexLogin({ dir, codexPath, env, adopt, lifeSeconds = 1800, now = Date.now }) {
  const file = join(dir, 'state.json')
  const read = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null)
  const open = (s) => ['opening', 'waiting', 'checking'].includes(s?.phase)
  let turn = Promise.resolve()
  const oneByOne = (act) => (...args) => (turn = turn.catch(() => {}).then(() => act(...args)))

  /** The end of a sign-in: only what to tell stays. */
  function finish(s, result) {
    if (read()?.nonce !== s.nonce) return // a newer one took its place
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { mode: 0o700 })
    writePrivate(file, JSON.stringify({ nonce: s.nonce, state: s.state, team: s.team, at: now(), ...result }))
  }
  const fail = (s, say, raw = '') => finish(s, { phase: 'failed', say, raw })

  async function settle(s) {
    try {
      finish(s, { phase: 'done', team: await adopt(dir, s.team) })
    } catch (err) {
      if (!err.status) console.error(`[codex-login] ${redact(err.message)}`)
      fail(s, err.status ? err.message : `登录拿到了，但没放成：${redact(err.message)}`, err.raw)
    }
  }

  function ended(nonce, code, said) {
    const s = read()
    if (s?.nonce !== nonce || !['waiting', 'checking'].includes(s.phase)) return
    if (code === 0 && existsSync(join(dir, 'auth.json'))) {
      writePrivate(file, JSON.stringify({ ...s, phase: 'checking' }))
      settle(s)
    } else if (code === 124 || code === 137) fail(s, `半小时没人接着做，这次登录收掉了。${AGAIN}`)
    else if (/login cancelled/i.test(said)) fail(s, `这台电脑上另开了一个 Codex 登录，把这一次顶掉了。${AGAIN}`)
    else {
      const raw = redact(said.split('\n').filter((l) => /^(?:Error|OAuth)/.test(l)).pop() || said)
      const say = /callback error/i.test(said) ? `ChatGPT 那一页没让登录。${AGAIN}`
        : /status 4\d\d/i.test(raw) ? `OpenAI 不认这串地址，多半是放太久了。${AGAIN}`
          : classify(raw) === 'unreachable' ? `连不上 OpenAI，这次没登成。过一会儿${AGAIN}` : `没登成，原话在下面。${AGAIN}`
      fail(s, say, raw)
    }
  }

  /** Kill the sign-in that is open, whichever server opened it, and wait until 1455 is free of it. */
  async function drop(s) {
    rmSync(file, { force: true }) // so that nobody reports its end
    const ours = () => { try { return readFileSync(`/proc/${s.pid}/cmdline`, 'utf8').split('\0').includes(codexPath) } catch { return false } }
    if (!ours()) return
    try {
      process.kill(-s.pid, 'SIGKILL')
      for (let i = 0; i < 60; i++) { await sleep(50); process.kill(-s.pid, 0) } // the whole group: codex itself has the port, not `timeout`
    } catch { /* all gone */ }
  }

  const start = oneByOne(async (team = null) => {
    if (view()?.phase === 'checking') throw new TeamError(409, '刚才那次登录正在核对，等它出结果')
    if (read()) await drop(read())
    const holder = await holderOfPort()
    if (holder !== null) throw new TeamError(409, `1455 端口被别的程序占着${holder && `（${holder}）`}，ChatGPT 的回执送不进来。先关掉那个程序，再点一次。`)
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(dir, 'config.toml'), 'cli_auth_credentials_store = "file"\n', { mode: 0o600 })
    // `timeout` ends it even when this server is gone. BROWSER: codex must not open a window of its own.
    const p = spawn('timeout', ['-k', '5', String(lifeSeconds), codexPath, 'login'], { env: { ...env(dir), BROWSER: '/bin/true' }, stdio: ['ignore', 'ignore', 'pipe'], detached: true })
    const nonce = randomBytes(8).toString('hex')
    const s = { nonce, phase: 'opening', team, pid: p.pid, server: process.pid, at: now() }
    writePrivate(file, JSON.stringify(s))
    let said = ''
    const link = await new Promise((resolve, reject) => {
      const no = (why) => { try { process.kill(-p.pid, 'SIGKILL') } catch { /* never started, or gone */ } reject(new TeamError(502, 'codex 没给出登录链接，再点一次。', redact(why))) }
      const timer = setTimeout(() => no(said || 'no link after 15 s'), 15_000)
      p.on('error', (err) => no(err.message))
      p.on('close', (code) => { clearTimeout(timer); no(said); ended(nonce, code, said) })
      p.stderr.on('data', (d) => {
        said = (said + d).slice(-20_000)
        const m = LINK.exec(said)
        if (m) { clearTimeout(timer); resolve(m[1]) }
      })
    }).catch((err) => { rmSync(dir, { recursive: true, force: true }); throw err })
    const q = new URL(link).searchParams
    if (new URL(q.get('redirect_uri')).port !== String(PORT)) { // taken in this very moment: codex moved to another port
      await drop(s)
      throw new TeamError(409, '1455 端口刚被别的程序占了，ChatGPT 的回执送不进来。先关掉那个程序，再点一次。')
    }
    writePrivate(file, JSON.stringify({ ...s, phase: 'waiting', link, state: q.get('state') }))
  })

  const paste = oneByOne(async (text) => {
    const given = String(text ?? '').replace(/[\x00-\x20\x7f]/g, '')
    if (!given) throw new TeamError(400, '还没贴地址')
    if (/^(?:at-|eyJ)/.test(given)) throw new TeamError(400, '这是一把令牌，不是地址。贴到「有令牌就贴这里」那个框。')
    const path = ANSWER.exec(given)?.[1]
    if (!path) {
      throw new TeamError(400, /auth\.openai\.com|chatgpt\.com/i.test(given) ? '这还是 ChatGPT 自己的页面。在那里选好 team、点确认，等它跳到打不开的那一页，再复制地址。'
        : '不是这个地址。要的是打不开的那一页的，以 http://127.0.0.1:1455/auth/callback 开头，整串复制。')
    }
    const q = new URLSearchParams(path.slice(path.indexOf('?')))
    if (!q.get('state') || !(q.get('code') || q.get('error'))) throw new TeamError(400, '地址没复制全。点一下那一页的地址栏，全选，再复制一次。')
    const s = read()
    if (!s?.state) throw new TeamError(409, '现在没有开着的登录，先点「登录一个 team」。')
    if (q.get('state') !== s.state) throw new TeamError(400, '这是上一个链接的地址，已经作废了。用最新打开的那一页，或者换个新链接再来。')
    if (view()?.phase !== 'waiting') throw new TeamError(409, open(s) ? '这串地址已经收到了，正在登录。' : `这串地址已经用过了，一串只能用一次。${AGAIN}`)
    writePrivate(file, JSON.stringify({ ...s, phase: 'checking' }))
    deliver(path).catch((err) => { // codex quits as it answers; if it did not, it never will
      if (read()?.nonce !== s.nonce || !alive(s.pid)) return
      fail(s, `地址递不进去（${err.code || err.message}）。${AGAIN}`)
      try { process.kill(-s.pid, 'SIGKILL') } catch { /* gone meanwhile */ }
    })
  })

  const cancel = oneByOne(async () => {
    if (view()?.phase === 'checking') throw new TeamError(409, '已经在登录了，等它出结果')
    if (read()) await drop(read())
    rmSync(dir, { recursive: true, force: true })
  })

  /** What the page may see. */
  function view() {
    const s = read()
    if (!s || s.phase === 'opening' || now() - s.at > (open(s) ? lifeSeconds * 1000 + 120_000 : RESULT_SHOWN_MS)) return null
    return { phase: s.phase, team: s.team, say: s.say || null, raw: s.raw || '', ...(s.phase === 'waiting' ? { link: s.link } : {}) }
  }

  // Left open by a server that is gone.
  const left = read()
  if (open(left) && !alive(left.server)) {
    const s = { ...left, server: process.pid }
    if (existsSync(join(dir, 'auth.json'))) { // signed in, not looked at yet
      writePrivate(file, JSON.stringify({ ...s, phase: 'checking' }))
      setImmediate(settle, s)
    } else drop(left).then(() => { writePrivate(file, JSON.stringify(s)); fail(s, `服务重启过，这次登录断了。${AGAIN}`) })
  }

  return { start, paste, cancel, view }
}
