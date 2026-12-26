// rescue_web — 救援网页 /rescue。serve.mjs 单独起它，也可以挂进你自己的反向代理：会话服务、飞书桥都死了它还在。
//
// 只做：核口令、限速、点了先确认、把四个固定动作交给 rescuectl.py、把它的进度给页面看。不救任何东西，不接受任何命令。
//
// 口令 = 会话页现在那串数字：直接读会话服务存在本机盘上的设置文件，不问会话服务。核对用的函数来自会话服务自己的
//   token-auth.js（install.sh 原样拷成 ./token-auth.mjs，不另写一份）。已经登录会话页的浏览器带着它的登录凭证，直接进。
// 进门以后发的是本页自己的随机凭证（rescue_sid），只在 /rescue 下有效；改了口令，旧凭证全部作废。
// 限速是全局的：经过转发进来的访客地址可能全是 127.0.0.1，分不出谁是谁。连错 5 次锁 1 分钟，再错加倍，最多 15 分钟；
//   锁着的时候对的口令也不认（不然锁就成了试口令的提示）。已经进门的不受影响。
// 口令只从 POST 正文进来：不看网址参数，不写日志。
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { readFile, writeFile, rename, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const { AUTH_COOKIE, AUTH_SETTING_KEY, cookieValueForToken, parseCookies, safeEqual } =
  await import('./token-auth.mjs').catch(() => import('../../../server/token-auth.js'))   // 后一个：直接在仓里跑

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SID_COOKIE = 'rescue_sid'
const SID_MAX_AGE_SEC = 90 * 24 * 3600
const FAIL_MAX = 5
const FAIL_WINDOW_MS = 10 * 60_000
const LOCK_MIN_MS = 60_000
const LOCK_MAX_MS = 15 * 60_000
const CONFIRM_TTL_MS = 60_000
const STATUS_FRESH_MS = 5_000
export const WEB_ACTIONS = ['revive', 'switch', 'restart-nanocode', 'restart-bridge']

const sha = (s) => createHash('sha256').update(s).digest('hex')

/**
 * @param {object} o
 * @param {string} o.storeFile  会话服务的设置文件（里面有口令）
 * @param {string} o.stateDir   本页自己的小状态（进门凭证的指纹）
 * @param {string} o.ctl        rescuectl.py
 * @param {(…a: any[]) => void} o.log
 */
export function createRescueWeb({ storeFile, stateDir, ctl, python = 'python3', log = () => {}, now = Date.now }) {
  // ── 口令 ──
  let tokenCache = { key: '', token: '' }
  async function currentToken() {
    try {
      const st = await stat(storeFile)
      const key = `${st.mtimeMs}:${st.size}:${st.ino}`
      if (key !== tokenCache.key) {
        const t = JSON.parse(await readFile(storeFile, 'utf8'))?.settings?.[AUTH_SETTING_KEY]
        tokenCache = { key, token: typeof t === 'string' ? t : '' }
      }
    } catch (e) {
      log('rescue: store unreadable', e.code || e.name)   // 会话服务正在写它时会读到半截：接着用上次读到的
    }
    return tokenCache.token
  }

  // ── 限速 ──
  let fails = []
  let lockedUntil = 0
  let lockMs = LOCK_MIN_MS
  const lockLeftSec = () => Math.max(0, Math.ceil((lockedUntil - now()) / 1000))
  function countFail() {
    const t = now()
    if (t - lockedUntil > LOCK_MAX_MS) lockMs = LOCK_MIN_MS
    fails = fails.filter((x) => t - x < FAIL_WINDOW_MS)
    fails.push(t)
    if (fails.length < FAIL_MAX) return
    fails = []
    lockedUntil = t + lockMs
    log('rescue: login locked', lockMs / 1000, 's')
    lockMs = Math.min(lockMs * 2, LOCK_MAX_MS)
  }

  // ── 进门凭证：只存指纹 ──
  const sidFile = path.join(stateDir, 'web_sessions.json')
  let sids = null
  async function loadSids() {
    if (!sids) { try { sids = JSON.parse(await readFile(sidFile, 'utf8')) } catch { sids = {} } }
    return sids
  }
  async function issueSid(token, who) {
    const all = await loadSids()
    const sid = randomBytes(24).toString('base64url')
    for (const [k, v] of Object.entries(all)) if (v.exp < now()) delete all[k]
    all[sha(sid)] = { tok: sha(cookieValueForToken(token)), who, exp: now() + SID_MAX_AGE_SEC * 1000 }
    try {
      await writeFile(`${sidFile}.tmp`, JSON.stringify(all), { mode: 0o600 })
      await rename(`${sidFile}.tmp`, sidFile)
    } catch (e) { log('rescue: session file not saved', e.code) }
    return `${SID_COOKIE}=${sid}; Path=/rescue; Max-Age=${SID_MAX_AGE_SEC}; HttpOnly; SameSite=Strict`
  }

  const badCookies = new Set()   // 同一个过期的会话页凭证只算错一次，不然页面自己刷新就把主人锁在外面
  /** → { who, setCookie? } | null */
  async function authed(req) {
    const token = await currentToken()
    if (!token) return null
    const cookies = parseCookies(req.headers.cookie)
    const rec = cookies[SID_COOKIE] && (await loadSids())[sha(cookies[SID_COOKIE])]
    if (rec && rec.exp > now() && rec.tok === sha(cookieValueForToken(token))) return { who: rec.who }
    const nano = cookies[AUTH_COOKIE]
    if (!nano || lockLeftSec() > 0 || badCookies.has(sha(nano))) return null
    if (safeEqual(nano, cookieValueForToken(token))) return { who: 'web', setCookie: await issueSid(token, 'web') }
    if (badCookies.size > 1000) badCookies.clear()
    badCookies.add(sha(nano))
    countFail()
    return null
  }

  // ── rescuectl ──
  function callCtl(args, timeout) {
    return new Promise((resolve) => {
      execFile(python, ['-s', ctl, ...args], { timeout, cwd: stateDir, maxBuffer: 1 << 20 }, (err, stdout) => {
        try { resolve(JSON.parse(stdout)) } catch {
          log('rescue: rescuectl failed', args[0], err?.code ?? err?.signal ?? 'bad output')
          resolve(null)
        }
      })
    })
  }
  let labels = null      // 页面上的几个名字、谁算「帮手」：都在配置里，只问一次
  const getLabels = async () => (labels ??= await callCtl(['labels'], 15_000)) || {}
  const isHelper = async (who) => ((await getLabels()).helpers || []).includes(who)
  let status = { at: 0, data: null, busy: null }
  // 刚做完一件事时，做完之前看的那一眼不能再给他看（会一边说「好了」一边说「没在跑」）→ null，页面显示「正在看」
  function freshStatus(job) {
    const doneAt = job?.ended ? (job.ended + 1) * 1000 : 0
    const stale = status.at < doneAt
    if (!status.busy && (now() - status.at > STATUS_FRESH_MS || (stale && now() >= doneAt))) {
      const at = now()
      status.busy = callCtl(['status'], 60_000).then((data) => { status = { at, data: data || status.data, busy: null } })
    }
    return stale ? null : status.data
  }

  const confirms = new Map()   // 确认号 → { action, seat, exp }
  function arm(action, seat) {
    for (const [k, v] of confirms) if (v.exp < now()) confirms.delete(k)
    const nonce = randomBytes(12).toString('base64url')
    confirms.set(nonce, { action, seat, exp: now() + CONFIRM_TTL_MS })
    return nonce
  }
  function takeConfirm(nonce, action, seat) {
    const c = confirms.get(nonce)
    confirms.delete(nonce)      // 一个确认号只能用一次
    return Boolean(c && c.exp >= now() && c.action === action && c.seat === seat)
  }

  // ── HTTP ──
  function send(res, code, body, headers = {}) {
    const buf = Buffer.from(JSON.stringify(body))
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': buf.length, ...headers })
    res.end(buf)
  }
  function readBody(req) {
    return new Promise((resolve) => {
      const chunks = []
      let n = 0
      req.on('data', (c) => { n += c.length; if (n > 4096) { resolve(null); req.destroy() } else chunks.push(c) })
      req.on('end', () => { try { const b = JSON.parse(Buffer.concat(chunks).toString() || '{}'); resolve(b && typeof b === 'object' ? b : null) } catch { resolve(null) } })
      req.on('error', () => resolve(null))
    })
  }
  const sameOrigin = (req) => {
    if (!req.headers.origin) return true
    try { return new URL(req.headers.origin).host === req.headers.host } catch { return false }
  }
  async function page(res) {
    const nonce = randomBytes(16).toString('base64')
    const esc = (t) => String(t).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
    const l = await getLabels()
    const html = (await readFile(path.join(HERE, 'page.html'), 'utf8')).replaceAll('__NONCE__', nonce)
      .replaceAll('__NET__', esc(l.net_hint || '连不上这台机器。')).replaceAll('__DISK__', esc(l.disk_name || '共享盘'))
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
    })
    res.end(html)
  }

  async function login(req, res) {
    const body = await readBody(req)
    if (lockLeftSec() > 0) return send(res, 429, { error: `错太多次了，${lockLeftSec()} 秒后再试` })
    const token = await currentToken()
    if (!token) return send(res, 503, { error: '读不到口令，进不去。从飞书救，或者上电脑救。' })
    const given = typeof body?.token === 'string' ? body.token.trim() : ''
    if (!given || !safeEqual(given, token)) {
      countFail()
      log('rescue: login failed')
      return send(res, 401, { error: '口令不对' })
    }
    fails = []
    log('rescue: login ok')
    send(res, 200, { ok: true }, { 'Set-Cookie': await issueSid(token, await isHelper(body.who) ? body.who : 'web') })
  }

  async function handle(req, res) {
    const route = req.url.split(/[?#]/, 1)[0]
    if (req.method === 'GET' && (route === '/rescue' || route === '/rescue/')) return page(res)
    if (req.method === 'GET' && route === '/rescue/api/ping') return send(res, 200, { ok: true, service: 'rescue' })
    if (req.method === 'POST' && !sameOrigin(req)) return send(res, 403, { error: '来路不对' })
    if (req.method === 'POST' && route === '/rescue/api/login') return login(req, res)

    const who = await authed(req)
    const extra = who?.setCookie ? { 'Set-Cookie': who.setCookie } : {}
    if (!who) return send(res, 401, { error: '要先输口令' })
    if (req.method === 'GET' && route === '/rescue/api/state') {
      const job = (await callCtl(['job'], 15_000))?.job ?? null
      return send(res, 200, { now: Math.floor(now() / 1000), status: freshStatus(job), job }, extra)
    }
    if (req.method !== 'POST' || !['/rescue/api/arm', '/rescue/api/go'].includes(route)) return send(res, 404, { error: '没有这个地址' }, extra)

    const body = await readBody(req)
    const action = body?.action
    const seat = who.who !== 'web' && typeof body?.seat === 'string' ? body.seat : ''   // 点名席位只有帮手能传，网页就四个按钮
    if (!WEB_ACTIONS.includes(action)) return send(res, 400, { error: '没有这个动作' }, extra)
    if (route === '/rescue/api/arm') return send(res, 200, { ok: true, nonce: arm(action, seat) }, extra)
    if (!takeConfirm(body.nonce, action, seat)) return send(res, 409, { error: '没确认，或者确认过期了，请重新点一次' }, extra)
    const args = ['start', action, '--by', who.who]
    if (seat) args.push(`--seat=${seat}`)
    if (seat && body.owner_named === true) args.push('--owner-named')
    log('rescue: start', action, seat, 'by', who.who)
    const r = await callCtl(args, 45_000)
    if (!r) return send(res, 500, { error: '救援程序没回话，不知道起没起来，看看上面有没有在跑' }, extra)
    status.at = 0
    return send(res, r.ok ? 200 : 409, r.ok ? r : { error: r.text, code: r.code, job: r.job }, extra)
  }

  return {
    /** 归不归本页管：只认写死的原样路径，别的（含 /rescue/../api/…）照旧走代理的检查 */
    owns: (url) => /^\/rescue(\/?|\/api\/[a-z]+)([?#]|$)/.test(url),
    handle: (req, res) => handle(req, res).catch((e) => {
      log('rescue: error', e.name, e.code || '')
      if (!res.headersSent) send(res, 500, { error: '救援页自己出错了' }); else res.destroy()
    }),
  }
}
