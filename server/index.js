import express from 'express'
import compression from 'compression'
import { createServer } from 'http'
import { createConnection } from 'net'
import { fileURLToPath } from 'url'
import path from 'path'
import os from 'os'
import { readFileSync, writeFileSync } from 'fs'
import { execFile, execSync } from 'child_process'
import { promisify } from 'util'
const execFileAsync = promisify(execFile)
import { WebSocketServer } from 'ws'
import { getStore } from './store.js'
import { createTerminalRoutes } from '../terminal/routes.js'
import { createFileRoutes } from '../terminal/files.js'
import { seedRemoteDefaults } from '../terminal/remote.js'
import { startQaWatcher, setNtfyStore, pushNtfyTurnComplete, pushNtfyMessage, isNtfyConfigured, pushNtfyLinearImportant } from './qa-watcher.js'
import { startLinearNotifier, stopLinearNotifier, pushNtfyTest, runLinearPoll, isDesignatedLinearPushInstance } from './linear-notif.js'
import { createAgentHealthMonitor } from '../terminal/agent-health-monitor.js'
import { loadPersonalConfig } from '../terminal/personal-config.js'
import { timedFs } from '../terminal/bounded-scan.js'
import { getAkariUrls, fetchAkariState, checkAkariReachable, getAkariServiceEntry } from './akari-proxy.js'
import { readArmyStatus, readWakerLogTail, getWakerHealth, collectBriefing } from './historian.js'
import { startWaker, stopWaker, restartWaker, getWakerControlState, setInterval as setWakerInterval } from './waker-control.js'
import { loadMachinesConfig, collectAllMachines, recommendHeavyWorkloadTarget } from './machines.js'
import { PLUGINS_SETTING_KEY, isPluginEnabled } from './plugins-state.js'
import { createCommandCenterRoutes } from './command-center.js'
import { createPoolLoginRoutes } from './pool-login-routes.js'
import { createPromptSkillsRoutes } from './prompt-skills-routes.js'
import { createCodexTeamRoutes } from './codex-team-routes.js'
import { createGeminiWebRoutes } from './gemini-web-routes.js'
import { isSystemModeEnabled } from './system-mode-flag.js'
import { installLogFile } from './log-file.js'
import { AUTH_SETTING_KEY, LOGIN_PATH, LOGIN_API_PATH, createTokenAuth, markRemoteEntrySocket } from './token-auth.js'

// Own log file next to the data (data/logs/nanocode-<port>.log; two servers can
// share one data dir): a host journal may keep only minutes. First, so every
// later line is in it.
installLogFile({ dir: path.resolve('data/logs'), name: `nanocode-${process.env.PORT || 9475}` })

// ── P0: Process-level exception guards ───────────────────────────────────────
// TTS failures (fetch timeout, connection refused, bad response, stream errors)
// must NEVER crash the server or cause an unhandledRejection that kills the
// process. These handlers are the final safety net.
//
// Strategy: log + keep alive for ALL unhandled errors.
// Rationale: Node.js exits on unhandledRejection by default (since v15).
// In a single-user dev server like nanocode, any unhandled rejection
// (even from a TTS side-channel) would kill the process and lose all session
// state. The only errors that *should* crash are EADDRINUSE / EACCES at startup
// — those happen synchronously before these handlers can fire, so they still
// surface as normal startup failures. Runtime errors (TTS, fetch, stream) are
// all recoverable: we log them and continue serving.
process.on('uncaughtException', (err, origin) => {
  // Never exit — log and continue.  A TTS or network error must not kill the
  // server and cause session-record loss.
  console.error(`[CRITICAL] uncaughtException (${origin}):`, err?.message || err)
  console.error(err?.stack || '')
})

process.on('unhandledRejection', (reason, promise) => {
  // Same policy: log, keep alive.
  console.error('[CRITICAL] unhandledRejection:', reason?.message || reason)
  if (reason?.stack) console.error(reason.stack)
})

// ── Cache busting version string ─────────────────────────────────────────────
// Computed once at startup: short git SHA or fallback timestamp.
// Every HTML asset reference (?v=xxx) uses this so iOS Safari cache
// invalidates automatically after each server restart (new deploy).
let ASSET_VERSION = String(Date.now())
try {
  ASSET_VERSION = execSync('git rev-parse --short HEAD', { encoding: 'utf8', timeout: 3000 }).trim()
} catch { /* non-git env — use timestamp */ }

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(__dirname, '..')
const PORT = process.env.PORT || 9475
const HOST = process.env.HOST || '0.0.0.0'
// Remote entry: optional second listener, bound to 127.0.0.1 only,
// where every request needs the token — the landing point for an ssh reverse
// tunnel (see server/token-auth.js). Unset = not opened.
const REMOTE_PORT = parseRemotePort(process.env.NANOCODE_REMOTE_PORT, PORT)

function parseRemotePort(raw, mainPort) {
  if (raw === undefined || raw === '') return null
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1 || n > 65535 || n === Number(mainPort)) {
    console.error(`[remote-entry] invalid NANOCODE_REMOTE_PORT=${raw} (needs 1-65535, != PORT)`)
    process.exit(1)
  }
  return n
}

// System mode: this process becomes the router. Workers are spawned
// per-user by `nanocode login` (via the setuid helper) and reach us via
// the control socket. See docs/system-mode-design.md.
// isSystemModeEnabled() is the one explicit, default-off switch (README
// "Deployment"): off, router-mode.js is never imported — nothing below this
// branch exists for a single-user install.
if (isSystemModeEnabled()) {
  const { startRouterMode } = await import('./router-mode.js')
  startRouterMode({ host: HOST, port: Number(PORT) })
  // Skip single-user setup below — the import above defines its own server.
} else {
  await startSingleUserMode()
}

async function startSingleUserMode() {

const app = express()
// gzip on every response
app.use(compression())
app.use(express.json())

// ── P2: asyncWrap — Express 4 does NOT auto-propagate async rejections to the
// error middleware; each async handler must call next(err) on failure.
// Wrapping every async route with asyncWrap guarantees that any rejection is
// forwarded to Express's error pipeline (and ultimately the globalErrorMiddleware
// below) rather than becoming an unhandledRejection that exits the process.
//
// Usage:  app.get('/path', asyncWrap(async (req, res) => { ... }))
const asyncWrap = fn => (req, res, next) => fn(req, res, next).catch(next)

// ── P4: Cache busting — serve index.html with ?v= version strings injected ──
// iOS Safari aggressively caches static assets. We serve index.html via a
// dynamic route so we can inject the asset version string into CSS/JS URLs.
// All other public files use Cache-Control: no-store to prevent stale caches.
const _indexHtmlPath = path.join(root, 'public', 'index.html')
let _indexHtmlTemplate = ''
try { _indexHtmlTemplate = readFileSync(_indexHtmlPath, 'utf8') } catch {}

function getVersionedIndexHtml() {
  // Inject ?v=<sha> into style.css and app.js / tts.js references
  return _indexHtmlTemplate
    .replace(/(href="\/style\.css)(")/g, `$1?v=${ASSET_VERSION}$2`)
    .replace(/(src="\/js\/([^"?]+\.js))(")/g, `$1?v=${ASSET_VERSION}$3`)
}

// Dev-mode: no-store for all /js/* and /style.css so browser never caches JS/CSS
app.use((req, res, next) => {
  const url = req.path
  if (url === '/style.css' || url.startsWith('/js/') || url === '/manifest.json' || url === '/sw.js') {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
  }
  next()
})

// /api/* never goes through express.static: serve-static fs.stat()s every
// request it sees on a libuv pool worker, so while a stalled /jfs held the pool
// even /api/health and /api/sessions queued behind it (REPORT_nanolock_0730.md).
// '/' is the app shell: served by the versioned route below, behind the token gate.
const servePublic = express.static(path.join(root, 'public'))
app.use((req, res, next) => (req.path.startsWith('/api/') || req.path === '/' ? next() : servePublic(req, res, next)))

const vendorOpts = { maxAge: '365d', immutable: true }
const vendorMap = {
  '/vendor/xterm': path.join(root, 'node_modules/@xterm/xterm'),
  '/vendor/xterm-addon-fit': path.join(root, 'node_modules/@xterm/addon-fit'),
  '/vendor/xterm-addon-web-links': path.join(root, 'node_modules/@xterm/addon-web-links'),
  '/vendor/marked': path.join(root, 'node_modules/marked/lib'),
  '/vendor/dompurify': path.join(root, 'node_modules/dompurify/dist'),
  '/vendor/three': path.join(root, 'node_modules/three'),
}
for (const [route, dir] of Object.entries(vendorMap)) {
  app.use(route, express.static(dir, vendorOpts))
}

const store = getStore()
store.migrateProjectsJson(path.join(root, 'terminal', 'projects.json'))
store.ensureStarterProject()
// Prime the personal-config cache before listen(): loadPersonalConfig() reads
// ~/.config/nanocode/personal.json + key files synchronously, once per path,
// then serves from memory. Primed here, no request ever pays that sync read on
// the shared /jfs home (REPORT_nanolock_0730.md).
loadPersonalConfig()
// 需求16: seed the master's resident secretary favorites + life assistant
// into the home project (cwd === os.homedir()). Idempotent one-time reconcile
// gated by `secretary_favorites_seeded_v1` — see store.seedSecretaryFavorites.
try { store.seedSecretaryFavorites(os.homedir()) } catch (err) {
  console.warn('[store] seedSecretaryFavorites failed:', err?.message || err)
}
// MES-13781: seed the remote address book with an example SSH dev machine
// (dev-212) so others can copy the shape. Idempotent via a settings flag.
try { seedRemoteDefaults(store) } catch (err) { console.warn('[seedRemoteDefaults]', err?.message) }
setNtfyStore(store)

const {
  router: terminalRouter,
  handleTerminalWs,
  handleTabsWs,
  setAgentHealthMonitor,
  handleRemoteSshWs,
  sessionController,
} = createTerminalRoutes(store, { port: PORT })

// ─── Token auth gate ───────────────────────────────────────────
// One trust rule for HTTP and WebSocket — server/token-auth.js. Mounted after
// the static/vendor middleware, so assets (login page, manifest, sw.js, icons,
// js, css) stay public and every route registered below is gated. /api/health
// and the login endpoints are exempt.
const tokenAuth = createTokenAuth({
  getToken: () => store.getSetting(AUTH_SETTING_KEY) || '',
  setToken: (token) => store.setSetting(AUTH_SETTING_KEY, token),
})
app.use(tokenAuth.httpGate)

app.get(LOGIN_PATH, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.sendFile(path.join(root, 'public', 'token-login.html'))
})
app.post(LOGIN_API_PATH, tokenAuth.loginHandler)
app.post('/api/auth/token', tokenAuth.setTokenHandler)

app.get('/', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.send(getVersionedIndexHtml())
})

app.use(terminalRouter)
app.use(createFileRoutes(store))

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok' })
})

// ─── Version endpoint — used by the browser to detect server restarts ─────────
// Returns the same ASSET_VERSION computed at startup (git SHA or timestamp).
// The browser records this on page load and polls / checks on WS reconnect;
// when the version changes it knows the server was updated and shows a banner.
app.get('/api/version', (_req, res) => {
  res.json({ version: ASSET_VERSION })
})

// ─── Turn-complete ntfy push ──────────────────────────────────────────────────
// Front-end calls this after detecting elapsed > threshold.
// Backend does the actual ntfy push so the API key / URL stays server-side.

app.post('/api/notify/turn-complete', (req, res) => {
  const { elapsed, elapsedSec } = req.body || {}
  const sec = elapsedSec ?? (elapsed != null ? (elapsed / 1000).toFixed(0) : '?')
  pushNtfyTurnComplete({ elapsedSec: sec })
  res.json({ ok: true })
})

app.post('/api/notify/ntfy-publish', async (req, res) => {
  if (!isNtfyConfigured()) {
    return res.status(400).json({ error: 'ntfy not configured — run Initialize first' })
  }
  const { message, title, priority, tags } = req.body || {}
  if (!message || typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: 'message required' })
  }
  const result = await pushNtfyMessage({ message, title, priority, tags })
  if (!result.ok) {
    return res.status(502).json({ error: 'ntfy push failed: ' + (result.reason || 'unknown') })
  }
  res.json({ ok: true })
})

// ─── Linear important-post ntfy push ────────────────────────────────────────
// AI agents call this after posting an important Linear comment (PASS/blocker/
// owner decision). The actual ntfy push runs server-side so keys stay server-side.
app.post('/api/notify/linear-important', (req, res) => {
  const { identifier, summary, reason } = req.body || {}
  if (!identifier || !summary) {
    return res.status(400).json({ error: 'identifier and summary required' })
  }
  pushNtfyLinearImportant({ identifier, summary, reason })
    .then((result) => res.json({ ok: true, ...result }))
    .catch((err) => {
      console.warn('[linear-notif] important push failed:', err.message)
      res.status(500).json({ ok: false, error: 'push failed' })
    })
})

// ─── ntfy channel test ──────────────────────────────────────────────────────
// Lets the owner verify the server can reach the internal ntfy server before
// relying on B/C notifications.
app.post('/api/notify/test-ntfy', asyncWrap(async (_req, res) => {
  const result = await pushNtfyTest()
  res.json({ ok: true, ...result })
}))

// ─── Manual Linear poll trigger (for testing) ────────────────────────────────
app.post('/api/notify/linear-poll', asyncWrap(async (_req, res) => {
  const result = await runLinearPoll()
  res.json({ ok: true, ...result })
}))
// ─── Settings ─────────────────────────────────────────────────────────────

const VALID_CLI_PROVIDERS = new Set(['claude', 'agent', 'opencode', 'codex', 'meshy-aigw', 'fable5'])

app.get('/api/settings', (_req, res) => {
  const { [AUTH_SETTING_KEY]: _token, ...settings } = store.getAllSettings()
  res.json(settings)
})

app.put('/api/settings', (req, res) => {
  const { key, value } = req.body || {}
  if (!key || value === undefined) {
    return res.status(400).json({ error: 'key and value required' })
  }
  if (key === 'cli_provider' && !VALID_CLI_PROVIDERS.has(value)) {
    return res.status(400).json({ error: `Invalid cli_provider: ${value}` })
  }
  if (key === AUTH_SETTING_KEY) {
    return res.status(400).json({ error: 'the auth token is set only from the local machine: tools/set-auth-token.mjs' })
  }
  store.setSetting(key, value)
  if (key === PLUGINS_SETTING_KEY) syncPluginBackgroundWork()
  res.json({ ok: true })
})

// ─── TTS proxy — forwards text to a local GPT-SoVITS v3 service ──────────

const TTS_BASE = process.env.TTS_URL || 'http://127.0.0.1:9880'

// ── P3: TTS circuit breaker ───────────────────────────────────────────────────
// GPT-SoVITS宕机时每次都要等15s超时再503，严重拖慢队列。
// Circuit breaker: 连续3次失败 → 30s内快速拒绝(open状态)，节省等待时间。
// 状态机: closed(正常) → open(快速拒绝30s) → half-open(试探1次) → closed/open
const TTS_CB = {
  failures: 0,
  threshold: 3,          // 连续失败N次后打开
  cooldownMs: 30_000,    // open状态持续时间
  openAt: 0,             // 上次打开时间戳 (0=closed)
  isOpen() {
    if (this.openAt === 0) return false
    if (Date.now() - this.openAt > this.cooldownMs) {
      // cooldown过了 → 进入half-open，允许一次试探
      this.openAt = 0
      return false
    }
    return true
  },
  recordSuccess() { this.failures = 0; this.openAt = 0 },
  recordFailure() {
    this.failures++
    if (this.failures >= this.threshold) {
      this.openAt = Date.now()
      console.warn(`[TTS circuit] OPEN — ${this.failures} consecutive failures; fast-rejecting for ${this.cooldownMs / 1000}s`)
    }
  },
}

function getTtsConfig() {
  const s = store.getAllSettings()
  return {
    // No universal default reference-audio path exists (it's a per-install
    // GPT-SoVITS asset) — unset means "not configured yet", not a guess.
    ref_audio_path: s.tts_ref_audio || '',
    prompt_text: s.tts_prompt_text || '这是猫娘秘书的声音喵，主人你好呀',
    prompt_lang: s.tts_prompt_lang || 'zh',
    text_lang: s.tts_text_lang || 'en',
    media_type: s.tts_media_type || 'ogg',
  }
}

// Serial queue for GPT-SoVITS (single-threaded inference, no concurrency)
// Defense layer: every task is wrapped in its own try/catch so a single
// failing task cannot corrupt the queue tail or produce an unhandled rejection
// that escapes to the process level.
let ttsQueueTail = Promise.resolve()
function ttsSerialize(fn) {
  // Wrap fn so that any thrown error is always caught and never escapes the
  // queue chain.  The queue tail is always reset to a resolved promise so
  // subsequent tasks are not blocked by a previous failure.
  const safeFn = async () => {
    try {
      return await fn()
    } catch (err) {
      // Log but swallow — the individual handler already sent a 5xx response.
      console.warn('[TTS queue] task error (swallowed to protect queue):', err?.message)
    }
  }
  const p = ttsQueueTail.then(safeFn, safeFn)
  ttsQueueTail = p.catch(() => {})
  return p
}

// Non-streaming TTS — POST /tts, returns full audio (with retry)
app.post('/api/tts', (req, res) => {
  const { text } = req.body || {}
  if (!text) return res.status(400).json({ error: 'text required' })
  ttsSerialize(() => handleTts(req, res))
})

async function handleTts(req, res) {
  // Outer try/catch: guarantee that NO exception can escape this function and
  // become an unhandledRejection.  All error paths return a 5xx JSON response.
  try {
    // Circuit breaker: fast-reject when GPT-SoVITS is known-down
    if (TTS_CB.isOpen()) {
      const retryIn = Math.ceil((TTS_CB.cooldownMs - (Date.now() - TTS_CB.openAt)) / 1000)
      if (!res.headersSent) res.status(503).json({ error: 'TTS circuit open — service down', retryAfter: retryIn })
      return
    }
    const { text } = req.body || {}
    const cfg = getTtsConfig()
    const payload = {
      text,
      text_lang: cfg.text_lang,
      ref_audio_path: cfg.ref_audio_path,
      prompt_text: cfg.prompt_text,
      prompt_lang: cfg.prompt_lang,
      media_type: cfg.media_type,
      streaming_mode: false,
    }
    const maxRetries = 2
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        // Timeout reduced to 15 s per attempt (was 60 s).  GPT-SoVITS should
        // respond well within this window; a hung connection will be aborted
        // before it blocks the queue indefinitely.
        const controller = new AbortController()
        const timeoutId = setTimeout(() => controller.abort(new Error('TTS fetch timeout (15s)')), 15000)
        let ttsRes
        try {
          ttsRes = await fetch(`${TTS_BASE}/tts`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: controller.signal,
          })
        } finally {
          clearTimeout(timeoutId)
        }
        if (!ttsRes.ok) {
          const detail = await ttsRes.text().catch(() => '')
          console.warn(`[TTS] attempt ${attempt}: service returned ${ttsRes.status}`, detail.slice(0, 200))
          if (attempt < maxRetries) continue
          TTS_CB.recordFailure()
          if (!res.headersSent) {
            return res.status(502).json({ error: `TTS service returned ${ttsRes.status}`, detail: detail.slice(0, 200) })
          }
          return
        }
        TTS_CB.recordSuccess()
        res.set('Content-Type', ttsRes.headers.get('content-type') || `audio/${cfg.media_type}`)
        const arrayBuf = await ttsRes.arrayBuffer()
        if (!res.headersSent) res.send(Buffer.from(arrayBuf))
        return
      } catch (err) {
        console.warn(`[TTS] attempt ${attempt}: ${err.message}`)
        if (attempt < maxRetries) continue
        TTS_CB.recordFailure()
        if (!res.headersSent) {
          res.status(503).json({ error: 'TTS service unavailable', detail: err.message })
        }
      }
    }
  } catch (outerErr) {
    // Absolute last resort: something threw outside the retry loop.
    console.error('[TTS] handleTts unexpected error:', outerErr?.message, outerErr?.stack)
    try {
      if (!res.headersSent) res.status(500).json({ error: 'TTS internal error', detail: outerErr?.message })
    } catch { /* res already gone — ignore */ }
  }
}

// Streaming TTS — proxies chunked audio from GPT-SoVITS GET /tts endpoint
app.get('/api/tts/stream', asyncWrap(async (req, res) => {
  // Outer try/catch: guarantee NO exception escapes to process level.
  try {
    const { text } = req.query
    if (!text) return res.status(400).json({ error: 'text required' })
    // Circuit breaker fast-reject
    if (TTS_CB.isOpen()) {
      const retryIn = Math.ceil((TTS_CB.cooldownMs - (Date.now() - TTS_CB.openAt)) / 1000)
      return res.status(503).json({ error: 'TTS circuit open — service down', retryAfter: retryIn })
    }
    const cfg = getTtsConfig()
    const params = new URLSearchParams({
      text,
      text_lang: cfg.text_lang,
      ref_audio_path: cfg.ref_audio_path,
      prompt_text: cfg.prompt_text,
      prompt_lang: cfg.prompt_lang,
      media_type: cfg.media_type,
      streaming_mode: 'true',
    })
    // AbortController shared between the fetch timeout and the req.close handler
    const controller = new AbortController()
    // 15 s timeout for the initial connection to GPT-SoVITS
    const timeoutId = setTimeout(() => controller.abort(new Error('TTS stream connect timeout (15s)')), 15000)
    let ttsRes
    try {
      ttsRes = await fetch(`${TTS_BASE}/tts?${params}`, { signal: controller.signal })
    } finally {
      clearTimeout(timeoutId)
    }
    if (!ttsRes.ok) {
      if (!res.headersSent) return res.status(502).json({ error: `TTS service returned ${ttsRes.status}` })
      return
    }
    res.set('Content-Type', ttsRes.headers.get('content-type') || `audio/${cfg.media_type}`)
    res.set('Transfer-Encoding', 'chunked')
    const reader = ttsRes.body.getReader()
    // Cancel the upstream reader if the client disconnects
    req.on('close', () => { try { reader.cancel() } catch {} })
    const pump = async () => {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) { if (!res.writableEnded) res.end(); return }
          if (res.writableEnded) { try { reader.cancel() } catch {}; return }
          if (!res.write(value)) {
            await new Promise(resolve => res.once('drain', resolve))
          }
        }
      } catch (pumpErr) {
        // Stream read error (client disconnect, upstream closed unexpectedly, etc.)
        // Log and close cleanly — never let this escape as an unhandled rejection.
        console.warn('[TTS stream] pump error (safe):', pumpErr?.message)
        try { if (!res.writableEnded) res.end() } catch {}
      }
    }
    pump()  // intentionally not awaited; errors are caught inside pump()
  } catch (err) {
    // Catch-all for fetch errors, timeout aborts, and any other synchronous throws
    console.warn('[TTS stream] error:', err?.message)
    try {
      if (!res.headersSent) res.status(503).json({ error: 'TTS service unavailable', detail: err?.message })
      else if (!res.writableEnded) res.end()
    } catch { /* res already gone */ }
  }
}))

// Voice reference configuration
app.post('/api/tts/voice', asyncWrap(async (req, res) => {
  const { ref_audio_path, prompt_text, prompt_lang } = req.body || {}
  if (!ref_audio_path) return res.status(400).json({ error: 'ref_audio_path required' })
  try {
    const params = new URLSearchParams({ refer_audio_path: ref_audio_path })
    const r = await fetch(`${TTS_BASE}/set_refer_audio?${params}`)
    if (!r.ok) return res.status(502).json({ error: `set_refer_audio returned ${r.status}` })
    store.setSetting('tts_ref_audio', ref_audio_path)
    if (prompt_text) store.setSetting('tts_prompt_text', prompt_text)
    if (prompt_lang) store.setSetting('tts_prompt_lang', prompt_lang)
    res.json({ ok: true })
  } catch (err) {
    res.status(503).json({ error: 'TTS service unavailable', detail: err.message })
  }
}))

app.get('/api/tts/status', asyncWrap(async (_req, res) => {
  try {
    const r = await fetch(`${TTS_BASE}/tts`, { signal: AbortSignal.timeout(2000) })
    res.json({ available: true, config: getTtsConfig() })
  } catch {
    res.json({ available: false, config: getTtsConfig() })
  }
}))

// ─── Service port health checker ─────────────────────────────────────────────

// Deployment-specific service hosts (internal addresses) never belong in the
// tracked default — see services-config.json (neutral, localhost-only). A
// site adds its own services by dropping a services-config.local.json next
// to it (gitignored); that file wins when present.
const SERVICES_CONFIG_LOCAL_PATH = path.join(__dirname, 'services-config.local.json')
const SERVICES_CONFIG_PATH = path.join(__dirname, 'services-config.json')
const DEFAULT_SERVICES = [
  { name: 'nanocode', host: 'localhost', port: 9475 },
  { name: 'TTS',      host: 'localhost', port: 9880 },
]

let watchedServices = DEFAULT_SERVICES
try {
  watchedServices = JSON.parse(readFileSync(SERVICES_CONFIG_LOCAL_PATH, 'utf8'))
} catch {
  try { watchedServices = JSON.parse(readFileSync(SERVICES_CONFIG_PATH, 'utf8')) }
  catch { console.warn(`[services-config] no local or tracked config readable, using built-in default (${DEFAULT_SERVICES.length} services)`) }
}

const SERVICE_CHECK_MS = 30_000
const serviceStatus = {}
for (const s of watchedServices) serviceStatus[s.name] = { status: 'unknown', checkedAt: null }

// ─── akari dispatch server (MES-14049) ───────────────────────────────────────
// The akari server URL is personal-config driven (personal.akari.serverUrl /
// AKARI_SERVER_URL, default http://127.0.0.1:9481). Re-read on each call so an
// operator URL change propagates without a server restart. The akari row in the
// Port Health grid is a MANAGED entry (up/down via the real /api/health HTTP
// probe, not a bare TCP connect) — injected into /api/services-config fresh on
// every read and never persisted to services-config.json.
function akariUrls() { return getAkariUrls(loadPersonalConfig()) }
serviceStatus['akari'] = { status: 'unknown', checkedAt: null }

// ─── Agent manager ───────────────────────────────────────────────────────────

// Same local-override convention as services-config above: a site's real
// agent roster goes in agents-config.local.json (gitignored); the tracked
// file stays an empty placeholder.
const AGENTS_CONFIG_LOCAL_PATH = path.join(__dirname, 'agents-config.local.json')
const AGENTS_CONFIG_PATH = path.join(__dirname, 'agents-config.json')
let agentsConfig = []
try { agentsConfig = JSON.parse(readFileSync(AGENTS_CONFIG_LOCAL_PATH, 'utf8')) }
catch { try { agentsConfig = JSON.parse(readFileSync(AGENTS_CONFIG_PATH, 'utf8')) } catch {} }

async function checkTmuxWindow(target) {
  if (!target) return 'unknown'
  try { await execFileAsync('tmux', ['has-session', '-t', target], { timeout: 2000 }); return 'running' }
  catch { return 'stopped' }
}

// ─────────────────────────────────────────────────────────────────────────────

function getLocalIPs() {
  const ips = []
  for (const iface of Object.values(os.networkInterfaces())) {
    for (const addr of iface) {
      if (!addr.internal && addr.family === 'IPv4') ips.push(addr.address)
    }
  }
  return ips
}

function checkPort(host, port) {
  return new Promise((resolve) => {
    const sock = createConnection({ host, port }, () => { sock.destroy(); resolve(true) })
    sock.setTimeout(2000)
    sock.on('timeout', () => { sock.destroy(); resolve(false) })
    sock.on('error', () => resolve(false))
  })
}

async function runServiceChecks(broadcast) {
  for (const svc of watchedServices) {
    const prev = serviceStatus[svc.name]?.status
    const up = await checkPort(svc.host, svc.port)
    const status = up ? 'up' : 'down'
    const checkedAt = new Date().toISOString()
    serviceStatus[svc.name] = { status, checkedAt }
    if (prev !== 'unknown' && prev !== status) {
      console.warn(`[health] ${svc.name}:${svc.port} ${prev} → ${status}`)
      broadcast({ type: 'service_status', name: svc.name, status, checkedAt })
    }
  }
  // akari managed entry: up/down via the real /api/health HTTP probe (MES-14049).
  const { serverUrl } = akariUrls()
  const prevAk = serviceStatus['akari']?.status
  const akUp = await checkAkariReachable(serverUrl).catch(() => false)
  const akStatus = akUp ? 'up' : 'down'
  const akAt = new Date().toISOString()
  serviceStatus['akari'] = { status: akStatus, checkedAt: akAt }
  if (prevAk !== 'unknown' && prevAk !== akStatus) {
    console.warn(`[health] akari ${prevAk} → ${akStatus}`)
    broadcast({ type: 'service_status', name: 'akari', status: akStatus, checkedAt: akAt })
  }
}

app.get('/api/services', (_req, res) => {
  res.json(serviceStatus)
})

app.get('/api/services-config', (_req, res) => {
  // MES-14049: inject the managed akari entry (read-only) derived from the live
  // akari server URL, so the Port Health grid shows an `akari` row without the
  // user having to add it and without ever persisting a stale entry.
  const { serverUrl } = akariUrls()
  res.json({
    services: watchedServices,
    managed: [getAkariServiceEntry(serverUrl)],
    localIPs: getLocalIPs(),
  })
})

// ─── akari dispatch-server proxy (MES-14049) ─────────────────────────────────
// Same-origin proxy: the browser cannot reach akari directly (no CORS), so the
// nanocode server proxies the four read-only observability endpoints. The
// server URL is personal-config driven; /api/akari/config returns it (plus the
// lens URL for the one-click jump button) and /api/akari/state bundles health +
// concurrency + workers + lanes for a single gentle poll (≥10s in the panel).

// Relay where.json URLs for the PWA offline page (tools/reach/, public/sw.js).
app.get('/api/reach', (_req, res) => {
  res.json({ where: loadPersonalConfig().reach.where })
})

app.get('/api/akari/config', (_req, res) => {
  const { serverUrl, lensUrl } = akariUrls()
  res.json({ serverUrl, lensUrl })
})

app.get('/api/akari/state', asyncWrap(async (_req, res) => {
  const { serverUrl } = akariUrls()
  const state = await fetchAkariState(serverUrl)
  res.json(state)
}))

// ─── Historian waker plugin (reads army_status.json, waker.log, waker health) ─
// Bundled state endpoint: one poll from the panel fetches everything.

app.get('/api/historian/state', asyncWrap(async (_req, res) => {
  const ak = akariUrls()
  const [army, logTail, wakerHealth, akariUp] = await Promise.all([
    readArmyStatus(),
    readWakerLogTail(30),
    getWakerHealth(),
    ak.serverUrl
      ? checkAkariReachable(ak.serverUrl, { timeout: 3000 }).catch(() => false)
      : Promise.resolve(false),
  ])
  res.json({ army, logTail, wakerHealth, akariUp })
}))

app.get('/api/historian/briefing', asyncWrap(async (_req, res) => {
  const briefing = await collectBriefing()
  res.json(briefing)
}))

// ─── Machine board (nanomach_1645) ───────────────────────────────────────────
// "还能放多少" — one ssh (or local) read per watched machine every 60s. Each
// machine's failure is isolated (collectAllMachines uses allSettled): an
// unreachable machine shows "unreachable + last success" without blanking the
// others (PRD P0-8). The watched hosts never get anything installed; this
// server only runs a short read-only shell command against each of them.
const MACHINES_POLL_MS = 60_000
let machinesSnapshot = { machines: [], checkedAt: null, recommended: null }
let machinesLastGood = new Map() // id -> last reachable snapshot

async function pollMachines() {
  const configured = loadMachinesConfig()
  if (configured.length === 0) {
    machinesSnapshot = { machines: [], checkedAt: new Date().toISOString(), recommended: null }
    return
  }
  const results = await collectAllMachines(configured)
  const merged = results.map((m) => {
    if (m.reachable) {
      machinesLastGood.set(m.id, m)
      return m
    }
    const prevGood = machinesLastGood.get(m.id)
    return { ...m, lastSuccessAt: prevGood?.checkedAt || null }
  })
  machinesSnapshot = {
    machines: merged,
    checkedAt: new Date().toISOString(),
    recommended: recommendHeavyWorkloadTarget(merged),
  }
}

app.get('/api/machines', (_req, res) => {
  res.json(machinesSnapshot)
})

// ─── Command Center (指挥舱 phase 1) — see server/command-center.js ─────────
app.use(createCommandCenterRoutes())

// ─── One-click pool login (nanologin_2250) — see server/pool-login-routes.js ─
app.use(createPoolLoginRoutes())

// ─── Prompt skills (nanoskill_1730) — see server/prompt-skills-routes.js ────
// Mounted whatever the page plugin switch says: the dispatcher pulls the
// production text from /api/prompt-skills/:name/prompt even when nobody has
// the page open.
app.use(createPromptSkillsRoutes())

// ─── ChatGPT teams for codex tabs — see terminal/codex-teams.js ─────────────
app.use(createCodexTeamRoutes())

// ─── Gemini tabs: the local gemini-web service — see server/gemini-web-routes.js ───
app.use(createGeminiWebRoutes())

// The machine board is an optional plugin (default off): its SSH poll runs
// only while the plugin is switched on (plugins_enabled), not "whether or not
// anyone looks" as before.
let machinesTimer = null
function syncMachinesPoll() {
  const on = isPluginEnabled(store, 'machines')
  if (on && !machinesTimer) {
    const tick = () => { pollMachines().catch((e) => console.error('[machines] poll failed:', e.message)) }
    setTimeout(tick, 2000)
    machinesTimer = setInterval(tick, MACHINES_POLL_MS)
  } else if (!on && machinesTimer) {
    clearInterval(machinesTimer)
    machinesTimer = null
    machinesSnapshot = { machines: [], checkedAt: null, recommended: null }
  }
}

// The services (Port Health) grid is an optional plugin (default off): its TCP
// poll runs only while the plugin is switched on, same gating as the machine
// board above (owner 2026-11-22: he doesn't watch port liveness himself, doesn't
// want it running "whether or not anyone looks"; asking the agent covers the rare check).
let servicesTimer = null
function syncServicesPoll() {
  const on = isPluginEnabled(store, 'services')
  if (on && !servicesTimer) {
    const tick = () => { runServiceChecks(broadcastNotify).catch((e) => console.error('[services] check failed:', e.message)) }
    setTimeout(tick, 5000)
    servicesTimer = setInterval(tick, SERVICE_CHECK_MS)
  } else if (!on && servicesTimer) {
    clearInterval(servicesTimer)
    servicesTimer = null
    for (const name of Object.keys(serviceStatus)) serviceStatus[name] = { status: 'unknown', checkedAt: null }
  }
}

app.post('/api/historian/waker/start', asyncWrap(async (req, res) => {
  const { live } = req.body || {}
  const result = await startWaker({ live: !!live })
  res.json(result)
}))

app.post('/api/historian/waker/stop', asyncWrap(async (_req, res) => {
  const result = await stopWaker()
  res.json(result)
}))

app.post('/api/historian/waker/restart', asyncWrap(async (req, res) => {
  const { live } = req.body || {}
  const result = await restartWaker({ live: !!live })
  res.json(result)
}))

app.post('/api/historian/waker/interval', asyncWrap(async (req, res) => {
  const { seconds } = req.body || {}
  const result = await setWakerInterval(Number(seconds) || 0)
  res.json(result)
}))

app.get('/api/historian/waker/control', asyncWrap(async (_req, res) => {
  const state = await getWakerControlState()
  res.json(state)
}))

// ─── Secretary duty status (~/code/duty-status.json) ─────────────────────────
// Read-only snapshot of the secretary team handoff file written by
// switch-secretary.sh (see tools/secretary/). Fail-loud by design: a missing
// or unparseable duty file means "duty unknown" — we answer 503 instead of
// fabricating a duty state, so monitors can alert on it.

const DUTY_STATUS_PATH = path.join(os.homedir(), 'code', 'duty-status.json')

app.get('/api/duty', async (_req, res) => {
  let raw, mtimeMs
  try {
    mtimeMs = (await timedFs.stat(DUTY_STATUS_PATH)).mtimeMs
    raw = await timedFs.readFile(DUTY_STATUS_PATH, 'utf8')
  } catch (err) {
    return res.status(503).json({ ok: false, error: `duty status file unreadable (${DUTY_STATUS_PATH}): ${err.message}` })
  }
  let duty
  try {
    duty = JSON.parse(raw)
  } catch (err) {
    return res.status(503).json({ ok: false, error: `duty status file is not valid JSON: ${err.message}` })
  }
  res.json({ ok: true, duty, age_seconds: Math.floor((Date.now() - mtimeMs) / 1000) })
})

app.get('/api/agents', asyncWrap(async (_req, res) => {
  // P1: async handler wrapped with asyncWrap — an unhandled rejection from
  // checkTmuxWindow (e.g. tmux not installed, SIGCHLD race) is forwarded to the
  // Express error middleware rather than escaping to the process level.
  const agents = await Promise.all(agentsConfig.map(async a => ({
    ...a,
    status: await checkTmuxWindow(a.tmuxWindow),
  })))
  res.json(agents)
}))

app.put('/api/agents', (req, res) => {
  const agents = req.body
  if (!Array.isArray(agents)) return res.status(400).json({ error: 'expected array' })
  agentsConfig = agents
  try { writeFileSync(AGENTS_CONFIG_PATH, JSON.stringify(agents, null, 2)) } catch {}
  res.json({ ok: true })
})

// 【保留·暂隐藏】Discovered = 扫描 tmux 窗口发现外部 agent。当前工作流已全在 nanocode 内，面板入口隐藏以保持清爽；功能代码保留，以后做"监控 subagent"(自动发现并监控 tmux agent)会用到。
app.get('/api/agents/discover', asyncWrap(async (_req, res) => {
  try {
    const { stdout } = await execFileAsync(
      'tmux', ['list-windows', '-a', '-F', '#{session_name}:#{window_name}\t#{pane_current_command}'],
      { timeout: 5000 }
    )
    const windows = stdout.trim().split('\n').filter(Boolean).map(line => {
      const [target, cmd] = line.split('\t')
      const name = target.split(':').slice(1).join(':') || target
      const lc = (name + ' ' + (cmd || '')).toLowerCase()
      let type = 'other'
      if (lc.includes('claude')) type = 'claude'
      else if (lc.includes('codex')) type = 'codex'
      else if (lc.includes('cursor')) type = 'cursor'
      return { name, type, tmuxWindow: target, cmd: cmd || '' }
    })
    res.json(windows)
  } catch { res.json([]) }
}))

// ─── Tmux session browser ─────────────────────────────────────────────────────
// List all tmux sessions with a short capture-pane preview (last 5 lines)
// and the current pane command (so the UI can badge claude/codex/bash sessions).
app.get('/api/tmux/list', asyncWrap(async (_req, res) => {
  try {
    const { stdout: listOut } = await execFileAsync(
      'tmux', ['list-sessions', '-F', '#{session_name}\t#{session_windows}\t#{session_created}\t#{pane_current_command}'],
      { timeout: 5000 }
    )
    const sessions = []
    for (const line of listOut.trim().split('\n').filter(Boolean)) {
      const parts = line.split('\t')
      const name = parts[0]
      const windowsStr = parts[1]
      const createdStr = parts[2]
      const paneCmd = parts[3] || ''
      if (!name) continue
      let preview = ''
      try {
        const { stdout: paneOut } = await execFileAsync(
          'tmux', ['capture-pane', '-t', `${name}:0`, '-p', '-J'],
          { timeout: 3000 }
        )
        const lines = paneOut.split('\n').filter(l => l.trim())
        preview = lines.slice(-5).join('\n')
      } catch { /* session may have no pane or restricted access */ }
      sessions.push({
        name,
        windows: parseInt(windowsStr, 10) || 1,
        created: parseInt(createdStr, 10) ? new Date(parseInt(createdStr, 10) * 1000).toISOString() : null,
        paneCommand: paneCmd,
        preview,
      })
    }
    res.json(sessions)
  } catch { res.json([]) }
}))

// Kill a tmux session by name
app.delete('/api/tmux/kill', asyncWrap(async (req, res) => {
  const { name } = req.body || {}
  if (!name || typeof name !== 'string') return res.status(400).json({ error: 'name required' })
  // Prevent command injection: only allow alphanumeric, dash, underscore, dot
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) return res.status(400).json({ error: 'invalid session name' })
  try {
    await execFileAsync('tmux', ['kill-session', '-t', name], { timeout: 5000 })
    res.json({ ok: true, name })
  } catch (err) {
    res.status(404).json({ error: err.message?.slice(0, 200) || 'kill failed' })
  }
}))

// ─── Agent health monitor ─────────────────────────────────────────────────────
// Tracks idle/stuck/approval/rate-limited/crashed state for active claude and
// codex sessions. Events are fed via sessionController hooks in routes.js.
// Results are broadcast over /ws/notify (type=agent_health) and exposed via
// GET /api/agents/health for initial front-end seeding.

const agentHealthMonitor = createAgentHealthMonitor({ store })

// Wire the monitor's notifier to the global broadcastNotify.
// broadcastNotify is defined below when the WS server is set up; we use a
// closure so the reference resolves at call time (after broadcastNotify is
// declared).
agentHealthMonitor.setNotifier((payload) => {
  try { broadcastNotify(payload) } catch {}
})

// Register the monitor with the session controller so claude/codex events flow
// into it automatically. setAgentHealthMonitor is exported from routes.js.
if (typeof setAgentHealthMonitor === 'function') {
  setAgentHealthMonitor(agentHealthMonitor)
}

app.get('/api/agents/health', asyncWrap(async (_req, res) => {
  res.json(agentHealthMonitor.listSnapshot())
}))

// List running sub-agents for an active Claude session.
// If no sessionKey is provided, returns sub-agents across all sessions.
app.get('/api/agents/subagents', asyncWrap(async (req, res) => {
  const { sessionKey } = req.query || {}
  res.json({
    generated_at: new Date().toISOString(),
    subagents: agentHealthMonitor.listSubagents(sessionKey || undefined),
  })
}))

// Stop (SIGTERM by default) a single sub-agent process.
app.post('/api/agents/subagents/stop', (req, res) => {
  const { sessionKey, pid, signal } = req.body || {}
  const result = agentHealthMonitor.stopSubagent(sessionKey, pid, signal || 'SIGTERM')
  res.status(result.ok ? 200 : 400).json(result)
})

app.put('/api/services-config', (req, res) => {
  const { services } = req.body
  if (!Array.isArray(services)) return res.status(400).json({ error: 'services must be array' })
  for (const s of services) {
    if (!s.name || !s.host || !Number.isInteger(s.port) || s.port < 1 || s.port > 65535) {
      return res.status(400).json({ error: `invalid entry: ${JSON.stringify(s)}` })
    }
  }
  watchedServices = services
  for (const s of services) {
    if (!serviceStatus[s.name]) serviceStatus[s.name] = { status: 'unknown', checkedAt: null }
  }
  for (const name of Object.keys(serviceStatus)) {
    if (!services.find(s => s.name === name)) delete serviceStatus[name]
  }
  // To the file that wins when read, so an edit is still there after a restart.
  try { writeFileSync(SERVICES_CONFIG_LOCAL_PATH, JSON.stringify(services, null, 2)) } catch (e) {
    console.error('[services-config] write failed:', e)
  }
  res.json({ ok: true })
})

const server = createServer(app)

const deflateOpts = {
  zlibDeflateOptions: { level: 1 },
  zlibInflateOptions: { chunkSize: 16 * 1024 },
  threshold: 128,
}
const terminalWss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: deflateOpts,
})
const tabsWss = new WebSocketServer({ noServer: true })
const notifyWss = new WebSocketServer({ noServer: true })
const remoteSshWss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: deflateOpts,
})

function handleUpgrade(req, socket, head) {
  const { pathname } = new URL(req.url, 'http://nanocode.invalid')

  // Same trust rule as HTTP: cookie / ?token= / header, loopback on main port free.
  const decision = tokenAuth.checkUpgrade(req)
  if (!decision.ok) {
    const reason = decision.status === 403 ? 'Forbidden' : 'Unauthorized'
    socket.write(`HTTP/1.1 ${decision.status} ${reason}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${decision.code}`)
    socket.destroy()
    return
  }

  if (pathname === '/ws/terminal') {
    terminalWss.handleUpgrade(req, socket, head, (ws) => {
      terminalWss.emit('connection', ws, req)
    })
  } else if (pathname === '/ws/tabs') {
    tabsWss.handleUpgrade(req, socket, head, (ws) => {
      tabsWss.emit('connection', ws, req)
    })
  } else if (pathname === '/ws/notify') {
    notifyWss.handleUpgrade(req, socket, head, (ws) => {
      notifyWss.emit('connection', ws, req)
    })
  } else if (pathname === '/ws/remote-ssh') {
    remoteSshWss.handleUpgrade(req, socket, head, (ws) => {
      remoteSshWss.emit('connection', ws, req)
    })
  } else {
    socket.destroy()
  }
}
server.on('upgrade', handleUpgrade)

terminalWss.on('connection', (ws) => handleTerminalWs(ws))
tabsWss.on('connection', (ws) => handleTabsWs(ws))
remoteSshWss.on('connection', (ws) => handleRemoteSshWs(ws))
notifyWss.on('connection', (ws) => {
  ws.on('error', () => {})
  // Push server version immediately on every (re)connect so the browser can
  // detect whether the server was restarted while the page was open.
  if (ws.readyState === 1) {
    try { ws.send(JSON.stringify({ type: 'server_version', version: ASSET_VERSION })) } catch {}
  } else {
    ws.once('open', () => {
      try { ws.send(JSON.stringify({ type: 'server_version', version: ASSET_VERSION })) } catch {}
    })
  }
})

function broadcastNotify(msg) {
  const data = JSON.stringify(msg)
  for (const ws of notifyWss.clients) {
    if (ws.readyState === 1) ws.send(data)
  }
}

startQaWatcher(broadcastNotify)

// Start the Linear → ntfy polling bridge (no webhook, all keys server-side).
// Reads poll interval and API key from the store; gracefully degrades if
// Linear key or lanes.json is unavailable.
// Background work of optional plugins follows the one plugin switch: machine
// board SSH poll ('machines'), Linear → ntfy notifier ('linear-mobile-push';
// also needs a Linear key, and only the designated instance runs it so two
// nanocode processes sharing a data dir don't each push the same event —
// see isDesignatedLinearPushInstance). Re-synced whenever the browser saves
// plugins_enabled.
function syncPluginBackgroundWork() {
  syncMachinesPoll()
  syncServicesPoll()
  if (isPluginEnabled(store, 'linear-mobile-push') && isDesignatedLinearPushInstance(PORT)) {
    startLinearNotifier({ store, broadcastNotify })
  } else {
    stopLinearNotifier()
  }
}
syncPluginBackgroundWork()

// P2 兜底 error middleware（必须在所有 route 之后）— 接住 asyncWrap .catch(next) 传出的 rejection，
// 统一 log + 返回 500，绝不让路由层错误冒泡成 unhandledRejection 把进程 crash。Express 靠 4 个参数识别 error handler。
app.use((err, req, res, _next) => {
  console.error('[route error]', req?.method, req?.path, err?.message, err?.stack)
  if (!res.headersSent) res.status(500).json({ error: err?.message || 'internal error' })
})

server.listen(PORT, HOST, () => {
  console.log(`Nanocode running on http://${HOST}:${PORT}`)
  // Messages a previous run accepted but never got into a turn.
  sessionController.recoverOutbox()
  sessionController.recoverCodexQueues()
})

if (REMOTE_PORT) {
  const remoteServer = createServer(app)
  remoteServer.on('connection', markRemoteEntrySocket)
  remoteServer.on('upgrade', handleUpgrade)
  remoteServer.on('error', (err) => {
    console.error(`[remote-entry] FAILED on 127.0.0.1:${REMOTE_PORT}: ${err?.message || err} — remote entry is DOWN`)
  })
  remoteServer.listen(REMOTE_PORT, '127.0.0.1', () => {
    console.log(`Nanocode remote entry (token always required) on http://127.0.0.1:${REMOTE_PORT}`)
  })
}

} // end startSingleUserMode
