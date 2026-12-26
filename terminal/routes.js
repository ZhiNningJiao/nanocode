/** Terminal routes — Express Router + WebSocket handler. */

import { Router } from 'express'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path, { resolve, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { currentPlatform, listDirectory, listDrives } from './fsbrowse.js'
import * as sessions from './sessions.js'
import { createClaudeHistoryService, resolveSessionJsonlAsync } from './claude-history.js'
import { createClaudeSessionController } from './claude-session-controller.js'
import { createRecentAgentsService } from './recent-agents.js'
import { scanClaudeUsage, scanAllOpencodeUsage, listTeamsAsync, listAigwModels, probeAigwCost, effectiveClaudeConfigDir, buildUsageSummary } from './usage.js'
import { listMemoryTreeAsync, listMemoryFiles, readMemoryFile, searchMemory, saveMemoryFile } from './memory.js'
import { listPersonas, readPersona, listSkills } from './personas.js'
import { listBranches, diffOverview, fileDiff } from './compare.js'
import { listSessions, previewSession } from './sessions-browser.js'
import { createScanCache, readTextSafe, timedFs } from './bounded-scan.js'
import { buildCheckpoints, rewindConversation } from './rewind.js'
import { listMachines, addMachine, updateMachine, deleteMachine, buildConnectUri, getMachine, buildSshCommand, mergePersonalMachines } from './remote.js'
import { createRemoteSshHandler, resolveSshpass } from './remote-ssh.js'
import { loadPersonalConfig, projectForPlugin } from './personal-config.js'
import { builtinPlugin } from '../public/js/plugins-registry.js'
import { exportToEvents } from './opencode-adapter.js'
import { listOpencodeSessions, opencodeCliEnv } from './opencode-sessions.js'
import { createReposRoutes } from './repos-routes.js'
import { createClaudeModelProbe, claudeSdkVersion } from './claude-models-probe.js'
import { spawnInDir } from './spawn-in-dir.js'
import { resolveCodexProfile } from './codex-profile.js'
import { isLocalOrigin } from '../server/token-auth.js'

/**
 * Create terminal routes backed by the given store.
 */
export function createTerminalRoutes(store, opts = {}) {
  const router = Router()
  const home = opts?.home || homedir()
  const recentAgents = createRecentAgentsService({ home })
  const sessionController = createClaudeSessionController({
    store,
    home,
    recentAgents,
    port: opts?.port ?? null,
    // Test seam only: forwarded to createClaudeSdkDriver so send-now race
    // tests can inject a deterministic mock query. Undefined in production.
    testQueryImpl: opts?.testQueryImpl,
    // Test seam only: speed up the lock-watch poll for fast integration tests.
    // Undefined in production (defaults to 3s in the controller).
    lockWatchIntervalMs: opts?.lockWatchIntervalMs,
    // Test seam only: shorten the bounded lock wait on attach/steal/close.
    // Undefined in production (LOCK_OP_TIMEOUT_MS in session-lock.js).
    lockOpTimeoutMs: opts?.lockOpTimeoutMs,
  })
  // On server shutdown / test end, tear down all in-process SDK streaming
  // sessions so their child-process handles release and the process can exit.
  // (Reload-survives is preserved: this only fires from store.close(), not from
  // a WS drop.) See controller.disposeClaudeSessions.
  if (typeof store.registerCloseHook === 'function') {
    store.registerCloseHook(() => sessionController.disposeClaudeSessions())
  }
  const historyService = createClaudeHistoryService({
    store,
    home,
    recentAgents,
    sessionController,
  })
  const remoteSsh = createRemoteSshHandler(store)

  // ── Claude model-list probe + cache ───────────────────────────────────────
  // The claude picker's source of truth is the SDK's live supportedModels()
  // (see claude-models-probe.js), not a hardcoded list. The probe spawns a
  // short-lived zero-turn query, so it is cached per SDK-version + TTL to avoid
  // re-probing on every picker open. `opts.claudeModelProbe` (an async fn →
  // raw ModelInfo[]) is a test seam: when injected the cache is bypassed so
  // unit tests get deterministic per-call behaviour (success / throw / bad
  // entries) without ever spawning the SDK.
  // The zero-turn probe runs in the server's own working directory, not home:
  // the SDK spawns claude with that cwd (and stats it) on the event loop, and
  // home is the shared /jfs mount (REPORT_nanolock_0730.md). The model list
  // depends on the SDK + account, not on the cwd.
  const claudeModelProbe = opts?.claudeModelProbe ?? null
  const _claudeRealProbe = claudeModelProbe ? null : createClaudeModelProbe({ home, cwd: opts?.claudeProbeCwd || process.cwd() })
  let _claudeModelsCache = null // { ts, raw, version }
  const CLAUDE_MODELS_TTL_MS = 10 * 60 * 1000

  async function _resolveClaudeModels() {
    // Injected probe (tests): bypass cache for deterministic per-call results.
    if (claudeModelProbe) return claudeModelProbe()
    const version = claudeSdkVersion()
    if (_claudeModelsCache && _claudeModelsCache.version === version &&
        Date.now() - _claudeModelsCache.ts < CLAUDE_MODELS_TTL_MS) {
      return _claudeModelsCache.raw
    }
    const raw = await _claudeRealProbe()
    _claudeModelsCache = { ts: Date.now(), raw, version }
    return raw
  }

  // Whitelist + coerce a raw ModelInfo[] into a picker-safe list. A single
  // bad entry (value missing / non-string / blank) is dropped, never allowed
  // to reach the frontend as value:undefined (escapeHtml(undefined) would
  // throw inside the picker loop and take the whole picker down — the exact
  // F1 failure from the codex round). Display fields are coerced to safe
  // strings so a bad sibling can't break rendering of the good entries.
  function _whitelistClaudeModels(raw) {
    const all = Array.isArray(raw) ? raw : []
    return all
      .filter((m) => m && typeof m.value === 'string' && m.value.trim() !== '')
      .map((m) => ({
        value: m.value,
        displayName: typeof m.displayName === 'string' && m.displayName.trim() !== ''
          ? m.displayName
          : m.value,
        description: typeof m.description === 'string' ? m.description : '',
        supportsEffort: m.supportsEffort === true,
        supportedEffortLevels: Array.isArray(m.supportedEffortLevels)
          ? m.supportedEffortLevels.filter((l) => typeof l === 'string' && l.trim() !== '')
          : [],
      }))
  }

  /** Parse ~/.ssh/config into an array of host objects. */
  function parseSshConfig(content) {
    const hosts = []
    let current = null
    for (const raw of content.split('\n')) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const match = line.match(/^(\S+)\s+(.+)$/)
      if (!match) continue
      const [, key, value] = match
      const k = key.toLowerCase()
      if (k === 'host') {
        if (value.includes('*')) { current = null; continue }
        current = { name: value, hostname: null, user: null, port: null, identityFile: null }
        hosts.push(current)
      } else if (current) {
        if (k === 'hostname') current.hostname = value
        else if (k === 'user') current.user = value
        else if (k === 'port') current.port = parseInt(value, 10) || null
        else if (k === 'identityfile') current.identityFile = value
      }
    }
    return hosts.filter((h) => h.hostname && h.hostname !== 'github.com')
  }

  router.get('/api/ssh-hosts', async (_req, res) => {
    const content = await readTextSafe(join(home, '.ssh', 'config'))
    if (content === null) return res.json([])
    try {
      res.json(parseSshConfig(content))
    } catch {
      res.json([])
    }
  })

  router.get('/api/projects', (_req, res) => {
    res.json(store.listProjects())
  })

  router.post('/api/projects', (req, res) => {
    const { name, cwd, ssh_host, ssh_user, ssh_port, ssh_key } = req.body || {}
    if (!name || !cwd) {
      return res.status(400).json({ error: 'name and cwd required' })
    }
    const ssh = ssh_host ? { host: ssh_host, user: ssh_user, port: ssh_port, key: ssh_key } : {}
    const project = store.createProject(name, cwd, null, ssh)
    res.status(201).json(project)
  })

  router.delete('/api/projects/:id', (req, res) => {
    const project = store.getProject(req.params.id)
    if (!project) {
      return res.status(404).json({ error: 'project not found' })
    }
    sessions.destroySessions(req.params.id)
    store.removeProject(req.params.id)
    res.status(204).send()
  })

  router.post('/api/projects/:id/test-ssh', (req, res) => {
    const project = store.getProject(req.params.id)
    if (!project) {
      return res.status(404).json({ error: 'project not found' })
    }
    if (!project.ssh_host) {
      return res.status(400).json({ error: 'project is not remote' })
    }
    const args = [
      '-o', 'ConnectTimeout=5',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-p', String(project.ssh_port || 22),
    ]
    if (project.ssh_key) args.push('-i', project.ssh_key)
    args.push(`${project.ssh_user || 'root'}@${project.ssh_host}`, 'echo ok')
    execFile('ssh', args, { timeout: 10000 }, (err, stdout) => {
      if (err) return res.json({ ok: false, error: err.message })
      res.json({ ok: stdout.trim() === 'ok' })
    })
  })

  router.get('/api/projects/:id/sessions', (req, res) => {
    const project = store.getProject(req.params.id)
    if (!project) {
      return res.status(404).json({ error: 'project not found' })
    }
    res.json(sessions.listProjectSessions(req.params.id))
  })

  router.delete('/api/projects/:id/sessions/bash/:tabId', (req, res) => {
    const project = store.getProject(req.params.id)
    if (!project) {
      return res.status(404).json({ error: 'project not found' })
    }
    sessions.destroySession(`${req.params.id}:bash:${req.params.tabId}`)
    res.status(204).send()
  })

  // ── Session inject (localhost-only) ───────────────────────────────────────
  // POST /api/sessions/:id/inject — inject a user message into an ACTIVE
  // session's input channel, the server-side equivalent of the WS
  // 'claude-input' (claude tabs) / 'input' (bash tabs) message. Lets an
  // external crontab watchdog wake a stuck/idle secretary session: nanocode
  // --watch restarts kill every internal listener, so an HTTP inject is the
  // only reliable external wake path.
  //
  // SECURITY: localhost only — rejects any non-127.0.0.1 caller with 403,
  // regardless of token. The route still sits under the global /api token
  // check, so when auth is enabled the caller must ALSO supply the token.
  //
  // :id  — the URL-encoded sessionKey returned by GET /api/sessions
  //        (shaped `${projectId}:claude:${tabId}` / `...:bash:${tabId}` / ...).
  // body — { text: string, sendNow?: boolean }
  //        sendNow=true forces an atomic interrupt+flush if the session is
  //        mid-turn (mirrors the "立刻发送" button; never kills the process or
  //        sub-agents). Default false queues behind a running turn.
  // "localhost" = isLocalOrigin, the token gate's rule (server/token-auth.js):
  // loopback on the main port only — the remote entry is a tunnel, so its
  // 127.0.0.1 doesn't count.

  // GET /api/sessions — list active (live-attached) sessions for the inject
  // workflow. localhost-only so the session registry isn't exposed remotely.
  router.get('/api/sessions', (req, res) => {
    if (!isLocalOrigin(req)) {
      return res.status(403).json({ error: 'forbidden: localhost only' })
    }
    const out = []
    for (const [key, cs] of sessionController.claudeSessions) {
      const parts = key.split(':')
      out.push({
        sessionKey: key,
        type: 'claude',
        projectId: parts[0] || null,
        tabId: parts[2] || null,
        claudeSessionId: cs.claudeSessionId || null,
        busy: !!cs.busy,
        // Is "busy" real? pid, procAlive, lastOutputAgeSec, queued, oldestQueuedSec, startError
        ...sessionController.turnHealth(cs, key),
        cwd: cs.cwd || null,
        tabLabel: cs.tabLabel || '',
      })
    }
    for (const [key, cs] of sessionController.codexSessions) {
      const parts = key.split(':')
      out.push({
        sessionKey: key,
        type: 'codex',
        projectId: parts[0] || null,
        tabId: parts[2] || null,
        codexThreadId: cs.codexThreadId || null,
        codexHome: sessionController.codexHomeFor(cs),
        codexProfile: cs.codexProfile || null,
        busy: !!cs.busy,
        // pid, procAlive, turnStartedAt, lastOutputAgeSec, queued, lastError
        ...sessionController.codexHealth(cs),
        cwd: cs.cwd || null,
        tabLabel: store.getTab?.(parts[0], parts[2])?.label || '',
      })
    }
    for (const key of sessions.listAllSessionKeys()) {
      const parts = key.split(':')
      out.push({ sessionKey: key, type: 'bash', projectId: parts[0] || null, tabId: parts[2] || null })
    }
    res.json({ sessions: out })
  })

  // POST /api/sessions/:id/inject
  router.post('/api/sessions/:id/inject', async (req, res) => {
    if (!isLocalOrigin(req)) {
      return res.status(403).json({ error: 'forbidden: localhost only' })
    }
    // Express 4 does not forward a rejected async handler to error middleware
    // (that's an Express 5 behaviour) — left uncaught, it becomes an
    // unhandled promise rejection that can crash the whole process. Since
    // injectClaudeMessage now awaits session-lock.js (fs/promises on /jfs,
    // which can reject — e.g. an unwritable/missing lock dir), this handler
    // must catch at the HTTP boundary: report the error, keep the process up.
    try {
      // Express already URL-decodes path params once, so this works whether the
      // caller sends raw colons (uuid:claude:uuid) or percent-encoded (%3A).
      const sessionKey = req.params.id
      const { text, sendNow, isUser } = req.body || {}
      // Claude session (primary use case: secretary wake). Reuses the exact
      // WS 'claude-input' dispatch path via injectClaudeMessage.
      // isUser defaults to true (UI / explicit user inject) — a user message
      // auto-steals the lock when this server is read-only. The waker passes
      // isUser:false so secretary briefings stay read-only (no steal).
      const result = await sessionController.injectClaudeMessage(sessionKey, text, {
        sendNow: sendNow === true,
        isUser: isUser !== false,
      })
      if (result.ok) return res.json(result)
      // Read-only server (lost the session singleton lock): the session is alive
      // but hosted by another server. Tell the caller clearly so the watchdog can
      // route the wake to the host instead of mistaking this for a missing session.
      if (result.readOnly) {
        return res.status(423).json({
          ok: false,
          error: result.error,
          readOnly: true,
          lockHolderPort: result.lockHolderPort,
        })
      }
      // Not a claude session → try codex (sessionKey shaped `${projectId}:codex:${tabId}`).
      // Same wake/inject contract as claude: default queues behind a running turn,
      // sendNow=true does an atomic interrupt+flush so the message lands immediately.
      if (result.error === 'session not found') {
        const codexResult = sessionController.injectCodexMessage(sessionKey, text, {
          sendNow: sendNow === true,
        })
        if (codexResult.ok) return res.json(codexResult)
        if (codexResult.error === 'empty text') {
          return res.status(400).json({ ok: false, error: 'empty text' })
        }
        // codexResult.error === 'session not found' → fall through to bash below.
      }
      // Fall through to bash PTY session: write raw bytes (equivalent to WS
      // 'input') if such a session exists.
      if (result.error === 'session not found') {
        const sess = sessions.get(sessionKey)
        if (sess && typeof sess.write === 'function') {
          sess.write(typeof text === 'string' ? text : '')
          return res.json({ ok: true, sessionKey, type: 'bash', dispatched: true })
        }
      }
      if (result.error === 'empty text') {
        return res.status(400).json({ ok: false, error: 'empty text' })
      }
      res.status(404).json({ ok: false, error: result.error || 'session not found' })
    } catch (err) {
      console.error(`[inject] ${req.params.id}: injectClaudeMessage failed: ${err?.message || err}`)
      res.status(500).json({ ok: false, error: 'internal error' })
    }
  })

  // POST /api/projects/:id/tabs/:tabId/claude-session — start (or confirm) the
  // claude session of an existing claude tab WITHOUT a browser.
  // Same localhost-only guard as /api/sessions + inject: it is the server-side
  // half of "open this tab", used by the restart guard / new-secretary script so
  // the tab shows up in GET /api/sessions and can take an inject. Idempotent:
  // a live session is reported (created:false), never recreated. No turn is run.
  // …/codex-session is the same for a codex tab.
  const openSession = (type) => async (req, res) => {
    if (!isLocalOrigin(req)) {
      return res.status(403).json({ error: 'forbidden: localhost only' })
    }
    try {
      const project = store.getProject(req.params.id)
      if (!project) return res.status(404).json({ ok: false, error: 'project not found' })
      const tab = store.getTab ? store.getTab(req.params.id, req.params.tabId) : null
      if (!tab) return res.status(404).json({ ok: false, error: 'tab not found' })
      if (tab.type !== type) return res.status(400).json({ ok: false, error: `tab type is ${tab.type || 'bash'}, not ${type}` })
      const result = await sessionController[type === 'codex' ? 'ensureCodexSession' : 'ensureClaudeSession']({ projectId: req.params.id, tabId: req.params.tabId, project })
      if (!result.ok) return res.status(409).json(result)
      res.json(result)
    } catch (err) {
      console.error(`[${type}-session] ${req.params.id}/${req.params.tabId}: failed: ${err?.message || err}`)
      res.status(500).json({ ok: false, error: 'internal error' })
    }
  }
  router.post('/api/projects/:id/tabs/:tabId/claude-session', openSession('claude'))
  router.post('/api/projects/:id/tabs/:tabId/codex-session', openSession('codex'))

  // --- Tab registry (per-project, persisted in store) ---
  //
  // Tabs are server-side metadata so that opening the workspace on a second
  // device reattaches to the same PTYs (matches original-nanocode behavior
  // where the project had a single shared bash session). The PTY itself is
  // still in-memory; on server restart the tab metadata survives but bash
  // respawns fresh on next attach.

  /** projectId → Set<WebSocket> for live tab-list broadcasts. */
  const tabSubscribers = new Map()

  function broadcastTabs(projectId) {
    const subs = tabSubscribers.get(projectId)
    if (!subs || !subs.size) return
    const payload = JSON.stringify({
      type: 'tabs:update',
      projectId,
      tabs: store.listTabs(projectId),
    })
    for (const ws of subs) {
      if (ws.readyState === 1) {
        try { ws.send(payload) } catch {}
      }
    }
  }

  router.get('/api/projects/:id/tabs', (req, res) => {
    const project = store.getProject(req.params.id)
    if (!project) return res.status(404).json({ error: 'project not found' })
    res.json(store.listTabs(req.params.id))
  })

  /**
   * GET /api/projects/:id/most-recent-claude-tab
   *
   * Returns the claude tab whose session jsonl has the most recent mtime, or
   * null if no claude tabs exist / no jsonl files found. Used by the frontend
   * to auto-select the most recently active claude tab when entering a workspace.
   *
   * Response: { tabId: string | null }
   */
  router.get('/api/projects/:id/most-recent-claude-tab', async (req, res) => {
    const project = store.getProject(req.params.id)
    if (!project) return res.status(404).json({ error: 'project not found' })
    try {
      res.json({ tabId: await historyService.findMostRecentClaudeTab(project) })
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err) })
    }
  })

  // ── GET /api/projects/:id/recent-conversations ──────────────────────────────
  // Returns up to `limit` (default 5, max 50) recent Claude conversations for the
  // project's cwd, sorted by most-recent mtime desc (最近的优先, byte size desc
  // as secondary tiebreaker) so the Claude Code tab picker (需求3 Auto Resume)
  // offers the "最近的 5 条较长对话" to 继续 / 开启新对话.
  // 需求5.3: `source` switches the project-directory source — 'project' (current
  // project slug, all teams), 'home' (home slug, all teams), or 'all' (both,
  // default) so cross-team sessions can surface without home drowning.
  router.get('/api/projects/:id/recent-conversations', async (req, res) => {
    try {
      const project = store.getProject(req.params.id)
      if (!project) return res.status(404).json({ error: 'project not found' })
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 5, 1), 50)
      const source = ['project', 'home', 'all'].includes(req.query.source) ? req.query.source : 'all'
      const conversations = await historyService.recentConversations(project.cwd, limit, source)
      res.json({ conversations, source })
    } catch (err) {
      console.error('[/api/recent-conversations]', err)
      res.status(500).json({ error: err.message })
    }
  })

  // ── GET /api/projects/:id/opencode-sessions ─────────────────────────────────
  // 需求15 item1: lists recent opencode sessions (scoped to the project cwd by
  // the opencode CLI) for the Fable5/opencode AutoResume picker — the opencode
  // analogue of /recent-conversations. Read-only, no quota cost.
  router.get('/api/projects/:id/opencode-sessions', (req, res) => {
    const project = store.getProject(req.params.id)
    if (!project) return res.status(404).json({ error: 'project not found' })
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 5, 1), 50)
    listOpencodeSessions(home, project.cwd, limit, (err, data) => {
      if (err) {
        console.warn('[/api/opencode-sessions]', err.message)
        // Degrade to an empty list (picker shows "no sessions") rather than 500
        // — opencode may be absent or the db unreadable on a given host.
        return res.json({ conversations: [], error: err.message })
      }
      res.json(data)
    })
  })

  router.post('/api/projects/:id/tabs', (req, res) => {
    const project = store.getProject(req.params.id)
    if (!project) return res.status(404).json({ error: 'project not found' })
    const label = typeof req.body?.label === 'string' && req.body.label.trim()
      ? req.body.label.trim().slice(0, 40)
      : undefined
    const type = typeof req.body?.type === 'string' ? req.body.type : undefined
    // Optional: pre-set claudeSessionId so history endpoint immediately finds the right jsonl.
    // Used by the Recent Agents resume flow to avoid a create+patch two-step race.
    const claudeSessionId = typeof req.body?.claudeSessionId === 'string' && req.body.claudeSessionId.trim()
      ? req.body.claudeSessionId.trim()
      : undefined
    // 需求5: a cross-team/cross-cwd resume carries the session's owning team
    // (CLAUDE_CONFIG_DIR) and the session's original cwd so the spawned claude
    // reads the right config and finds the jsonl in the right project slug.
    const claudeConfigDir = typeof req.body?.claudeConfigDir === 'string' && req.body.claudeConfigDir.trim()
      ? req.body.claudeConfigDir.trim()
      : undefined
    const claudeSessionCwd = typeof req.body?.claudeSessionCwd === 'string' && req.body.claudeSessionCwd.trim()
      ? req.body.claudeSessionCwd.trim()
      : undefined
    const tmuxTarget = typeof req.body?.tmuxTarget === 'string' && req.body.tmuxTarget.trim()
      ? req.body.tmuxTarget.trim()
      : undefined
    // 需求15 item1: a Fable5/opencode tab opened via the resume picker carries
    // the chosen opencode session id so the driver passes --session <id>
    // (resumes the conversation) and the history route replays it immediately.
    const opencodeSessionId = typeof req.body?.opencodeSessionId === 'string' && req.body.opencodeSessionId.trim()
      ? req.body.opencodeSessionId.trim()
      : undefined
    // 需求3: `fresh: true` marks a Claude tab opened via "开启新对话" — it must
    // NOT auto-resume the newest jsonl. Stored as tab.skipAutoResume and honored
    // by resolveSessionJsonl + the first-turn --session-id decision.
    const skipAutoResume = type === 'claude' && req.body?.fresh === true
    // 需求8: persona id (chosen in the new-session picker) → stored on the tab,
    // resolved to its instruction text at attach time and injected via
    // --append-system-prompt on every turn so the persona stays active.
    // Strict id format (no path traversal / slashes); bad ids are dropped, not
    // stored — resolvePersonaPrompt would no-op anyway, but we keep the tab clean.
    const _personaRaw = typeof req.body?.persona === 'string' ? req.body.persona.trim() : ''
    const persona = _personaRaw && /^[A-Za-z0-9._-]+$/.test(_personaRaw) ? _personaRaw : undefined
    // 需求16: session-group favorites — a tab can be created already favorited
    // and with its model + block renderMode locked (used by the Playwright flow
    // and by any external seeder). All optional; absent = legacy behaviour.
    const favorite = req.body?.favorite === true ? true : undefined
    const favoriteOrder = typeof req.body?.favoriteOrder === 'number' && Number.isFinite(req.body.favoriteOrder)
      ? req.body.favoriteOrder : undefined
    const renderMode = typeof req.body?.renderMode === 'string' && ['block', 'terminal'].includes(req.body.renderMode)
      ? req.body.renderMode : undefined
    const modelOverride = typeof req.body?.modelOverride === 'string' && req.body.modelOverride.trim()
      ? req.body.modelOverride.trim() : undefined
    const effortOverride = typeof req.body?.effortOverride === 'string' && req.body.effortOverride.trim()
      ? req.body.effortOverride.trim() : undefined
    // Run profile of a codex tab. Checked here so a typo is refused instead of
    // leaving a tab whose every turn fails. Such a tab always runs on the SDK
    // driver, so it is a block-mode tab.
    const codexProfile = req.body?.codexProfile
    if (codexProfile !== undefined) {
      if (type !== 'codex') return res.status(400).json({ error: 'codexProfile is only for codex tabs' })
      if (project.ssh_host) return res.status(400).json({ error: 'codexProfile tabs run on this server: the project must be local' })
      try { resolveCodexProfile(store, codexProfile) } catch (err) { return res.status(400).json({ error: err.message }) }
    }
    const tab = store.createTab(req.params.id, { codexProfile, label, type, claudeSessionId, claudeConfigDir, claudeSessionCwd, tmuxTarget, skipAutoResume, persona, opencodeSessionId, favorite, favoriteOrder, renderMode: codexProfile ? 'block' : renderMode, modelOverride, effortOverride })
    broadcastTabs(req.params.id)
    res.status(201).json(tab)
  })

  router.patch('/api/projects/:id/tabs/:tabId', (req, res) => {
    const project = store.getProject(req.params.id)
    if (!project) return res.status(404).json({ error: 'project not found' })
    const label = typeof req.body?.label === 'string' && req.body.label.trim()
      ? req.body.label.trim().slice(0, 40)
      : null
    if (!label) return res.status(400).json({ error: 'label required' })
    const tab = store.renameTab(req.params.id, req.params.tabId, label)
    if (!tab) return res.status(404).json({ error: 'tab not found' })
    broadcastTabs(req.params.id)
    res.json(tab)
  })

  router.delete('/api/projects/:id/tabs/:tabId', (req, res) => {
    const project = store.getProject(req.params.id)
    if (!project) return res.status(404).json({ error: 'project not found' })
    const removed = store.removeTab(req.params.id, req.params.tabId)
    sessions.destroySession(`${req.params.id}:bash:${req.params.tabId}`)
    if (removed) broadcastTabs(req.params.id)
    res.status(removed ? 204 : 404).send()
  })

  /**
   * PATCH /api/projects/:id/tabs/:tabId/session
   * Update a claude tab's claudeSessionId so history replay and --resume target
   * the specified session. Used by the agent-list resume flow.
   * Body: { claudeSessionId: string }
   */
  router.patch('/api/projects/:id/tabs/:tabId/session', async (req, res) => {
    const project = store.getProject(req.params.id)
    if (!project) return res.status(404).json({ error: 'project not found' })
    const tab = store.getTab ? store.getTab(req.params.id, req.params.tabId) : null
    if (!tab) return res.status(404).json({ error: 'tab not found' })
    if (tab.type !== 'claude') return res.status(400).json({ error: 'not a claude tab' })
    const { claudeSessionId } = req.body || {}
    if (!claudeSessionId || typeof claudeSessionId !== 'string') {
      return res.status(400).json({ error: 'claudeSessionId required' })
    }
    const updated = store.updateTabMetadata
      ? store.updateTabMetadata(req.params.id, req.params.tabId, { claudeSessionId })
      : null
    if (!updated) return res.status(404).json({ error: 'update failed' })
    // setClaudeSessionId now awaits session-lock.js; catch here so a rejected
    // promise (e.g. an unwritable lock dir) returns an HTTP error instead of
    // becoming an unhandled rejection (Express 4 does not catch async handlers).
    try {
      await sessionController.setClaudeSessionId(req.params.id, req.params.tabId, claudeSessionId)
    } catch (err) {
      console.error(`[session] ${req.params.id}/${req.params.tabId}: setClaudeSessionId failed: ${err?.message || err}`)
      return res.status(500).json({ error: 'internal error' })
    }
    res.json(updated)
  })

  /**
   * PATCH /api/projects/:id/tabs/:tabId/failover
   * Toggle per-session team-failover opt-in (secretary sessions only; default
   * off; inherited by child tabs). Body: { allowTeamFailover: boolean }.
   * When on, a 429 / org spend limit switches team + copies transcript + resumes.
   */
  router.patch('/api/projects/:id/tabs/:tabId/failover', (req, res) => {
    const project = store.getProject(req.params.id)
    if (!project) return res.status(404).json({ error: 'project not found' })
    const tab = store.getTab ? store.getTab(req.params.id, req.params.tabId) : null
    if (!tab) return res.status(404).json({ error: 'tab not found' })
    if (tab.type !== 'claude') return res.status(400).json({ error: 'not a claude tab' })
    const allow = req.body?.allowTeamFailover === true
    const updated = store.updateTabMetadata
      ? store.updateTabMetadata(req.params.id, req.params.tabId, { allowTeamFailover: allow })
      : null
    if (sessionController.setAllowTeamFailover) {
      sessionController.setAllowTeamFailover(req.params.id, req.params.tabId, allow)
    }
    broadcastTabs(req.params.id)
    res.json(updated || { id: req.params.tabId, allowTeamFailover: allow })
  })

  /**
   * PATCH /api/projects/:id/tabs/:tabId/model
   * Set the per-tab model (and optionally effort) override. Root fix for the
   * cross-tab /model sync bug: the choice is persisted on the TAB (modelOverride
   * / effortOverride) — not the global claude_model/codex_model setting — so
   * sibling tabs keep their own model. Drivers read tab override || global.
   * Body: { modelOverride?: string, effortOverride?: string }
   * ('' or null clears the override → the tab follows the global default.)
   */
  router.patch('/api/projects/:id/tabs/:tabId/model', (req, res) => {
    const project = store.getProject(req.params.id)
    if (!project) return res.status(404).json({ error: 'project not found' })
    const tab = store.getTab ? store.getTab(req.params.id, req.params.tabId) : null
    if (!tab) return res.status(404).json({ error: 'tab not found' })
    if (tab.type !== 'claude' && tab.type !== 'codex') {
      return res.status(400).json({ error: 'model override only supported on claude/codex tabs' })
    }
    const body = req.body || {}
    const patch = {}
    if (Object.prototype.hasOwnProperty.call(body, 'modelOverride')) {
      const m = typeof body.modelOverride === 'string' ? body.modelOverride.trim() : ''
      patch.modelOverride = m || null
    }
    // effortOverride applies to both claude AND codex: claude drivers read
    // claudeEffortOverride, the codex SDK driver reads codexEffortOverride
    // (codex model picker step 2). Either way the per-tab value wins over the
    // global claude_effort / codex_effort setting; '' or null clears it.
    if (Object.prototype.hasOwnProperty.call(body, 'effortOverride')) {
      const e = typeof body.effortOverride === 'string' ? body.effortOverride.trim() : ''
      patch.effortOverride = e || null
    }
    if (!Object.keys(patch).length) {
      return res.status(400).json({ error: 'modelOverride or effortOverride required' })
    }
    const updated = store.updateTabMetadata
      ? store.updateTabMetadata(req.params.id, req.params.tabId, patch)
      : null
    if (!updated) return res.status(404).json({ error: 'update failed' })
    if (sessionController.setTabModelOverride) {
      sessionController.setTabModelOverride(req.params.id, req.params.tabId, patch)
    }
    broadcastTabs(req.params.id)
    res.json(updated)
  })

  /**
   * PATCH /api/projects/:id/tabs/:tabId/favorite
   * 需求16: toggle a tab's session-group favorite flag. Favorites are pinned
   * to the top of the tab strip on resume/reopen and carry their own model +
   * block renderMode. Body: { favorite: boolean }. favorite=false (or absent)
   * clears the pin; the tab stays in the list, just no longer pinned. The
   * favoriteOrder is (re)assigned when pinning so newly-favorited tabs land
   * after the existing ones; clearing leaves the stale order in place (it is
   * ignored once favorite is false).
   */
  router.patch('/api/projects/:id/tabs/:tabId/favorite', (req, res) => {
    const project = store.getProject(req.params.id)
    if (!project) return res.status(404).json({ error: 'project not found' })
    const tab = store.getTab ? store.getTab(req.params.id, req.params.tabId) : null
    if (!tab) return res.status(404).json({ error: 'tab not found' })
    const want = req.body?.favorite === true
    const patch = { favorite: want }
    if (want && typeof tab.favoriteOrder !== 'number') {
      // Assign an order past the last currently-pinned tab so the newly
      // pinned one appends to the favorites section instead of jumping to top.
      const tabs = store.listTabs(req.params.id)
      const maxOrder = tabs.reduce((m, t) => {
        return (t.favorite && typeof t.favoriteOrder === 'number' && t.favoriteOrder > m) ? t.favoriteOrder : m
      }, -1)
      patch.favoriteOrder = maxOrder + 1
    }
    const updated = store.updateTabMetadata
      ? store.updateTabMetadata(req.params.id, req.params.tabId, patch)
      : null
    if (!updated) return res.status(404).json({ error: 'update failed' })
    broadcastTabs(req.params.id)
    res.json(updated)
  })

  /**
   * PATCH /api/projects/:id/tabs/:tabId/gemini
   * What a gemini tab shows: { cid, model, depth } — the conversation on the web, the model (null = the web page's
   * own default) and the thinking depth. Only the fields given change.
   */
  router.patch('/api/projects/:id/tabs/:tabId/gemini', (req, res) => {
    const tab = store.getTab(req.params.id, req.params.tabId)
    if (tab?.type !== 'gemini') return res.status(404).json({ error: 'no such gemini tab' })
    const next = { ...tab.gemini }
    for (const [k, form] of [['cid', /^[\w-]{1,80}$/], ['model', /^[^\n]{1,100}$/], ['depth', /^\w{1,20}$/]]) {
      const v = req.body?.[k]
      if (v === undefined) continue
      if (v !== null && !(typeof v === 'string' && form.test(v))) return res.status(400).json({ error: `bad ${k}` })
      next[k] = v
    }
    const updated = store.updateTabMetadata(req.params.id, req.params.tabId, { gemini: next })
    broadcastTabs(req.params.id)
    res.json(updated)
  })

  /**
   * PATCH /api/projects/:id/tabs/:tabId/switch-team
   * Manually move the current conversation to another team NOW (copy transcript
   * + switch CLAUDE_CONFIG_DIR; the tab keeps its model).
   * Body: { targetConfigDir: string }. Next turn resumes on the target org.
   */
  router.patch('/api/projects/:id/tabs/:tabId/switch-team', async (req, res) => {
    const project = store.getProject(req.params.id)
    if (!project) return res.status(404).json({ error: 'project not found' })
    const targetConfigDir = typeof req.body?.targetConfigDir === 'string' ? req.body.targetConfigDir.trim() : ''
    if (!targetConfigDir) return res.status(400).json({ error: 'targetConfigDir required' })
    if (!sessionController.switchTeam) return res.status(500).json({ error: 'switchTeam unavailable' })
    let result
    try {
      result = await sessionController.switchTeam(req.params.id, req.params.tabId, targetConfigDir)
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || String(err) })
    }
    if (!result.ok) return res.status(400).json(result)
    broadcastTabs(req.params.id)
    res.json(result)
  })

  /**
   * /ws/tabs handler — clients send `{type:'subscribe', projectId}` and
   * receive `{type:'tabs:update', projectId, tabs:[]}` on every mutation
   * (and once immediately as a snapshot).
   */
  function handleTabsWs(ws) {
    let subscribed = null
    const unsubscribe = () => {
      if (!subscribed) return
      const subs = tabSubscribers.get(subscribed)
      if (subs) {
        subs.delete(ws)
        if (subs.size === 0) tabSubscribers.delete(subscribed)
      }
      subscribed = null
    }
    ws.on('message', (raw) => {
      let msg
      try { msg = JSON.parse(raw) } catch { return }
      if (msg.type === 'subscribe' && typeof msg.projectId === 'string') {
        if (subscribed !== msg.projectId) {
          unsubscribe()
          subscribed = msg.projectId
          if (!tabSubscribers.has(subscribed)) tabSubscribers.set(subscribed, new Set())
          tabSubscribers.get(subscribed).add(ws)
        }
        ws.send(JSON.stringify({
          type: 'tabs:update',
          projectId: subscribed,
          tabs: store.listTabs(subscribed),
        }))
      } else if (msg.type === 'ping') {
        try { ws.send(JSON.stringify({ type: 'pong', id: msg.id })) } catch {}
      }
    })
    ws.on('close', unsubscribe)
    ws.on('error', unsubscribe)
  }

  // Folder browser for the Add-project dialog.
  //
  // Accepts any absolute path the server-side user can read — we
  // deliberately do NOT sandbox to $HOME because projects often live
  // under /opt, /srv, /var/www, etc. The filesystem's own permission
  // checks (readdirSync → EACCES) remain the authorization boundary.
  // Relative paths or empty path default to $HOME for convenience.
  //
  // Cross-platform (MES-13804): on Windows, an empty path (or `?drives=1`)
  // returns the list of available drive letters; every response carries a
  // `parent` field (null at a drive root / `/`) so the frontend can disable
  // the "up one level" button. Pure path logic lives in ./fsbrowse.js so the
  // win32 branches are unit-testable on a Linux host.
  router.get('/api/fs', async (req, res) => {
    const platform = currentPlatform()
    const pathMod = platform === 'win32' ? path.win32 : path
    const raw = req.query.path
    const input = raw && String(raw).trim() ? String(raw).trim() : null
    const wantsDrives = req.query.drives === '1' || (!input && platform === 'win32')

    try {
      if (wantsDrives) {
        return res.json({ drives: listDrives(platform), platform })
      }
      const base = input
        ? (pathMod.isAbsolute(input) ? pathMod.resolve(input) : pathMod.resolve(home, input))
        : home
      res.json({ ...(await listDirectory(base, platform)), platform })
    } catch (err) {
      if (err.code === 'ENOENT') return res.status(404).json({ error: 'not found' })
      if (err.code === 'ENOTDIR')
        return res.status(400).json({ error: 'not a directory' })
      if (err.code === 'EACCES') return res.status(403).json({ error: 'permission denied' })
      res.status(500).json({ error: err.message })
    }
  })

  router.get('/api/projects/:id/tabs/:tabId/history', (req, res) => {
    // 需求11-C: opencode/fable5 block tabs — history via `opencode export`.
    // Read-only, no quota cost. Normalises the export JSON to claude-block
    // events via opencode-adapter.js exportToEvents() so the frontend's
    // ClaudeBlockRenderer can replay it with the same block UI.
    const project = store.getProject(req.params.id)
    if (!project) return res.status(404).json({ error: 'project not found' })
    const tab = store.getTab ? store.getTab(req.params.id, req.params.tabId) : null
    if (tab && (tab.type === 'fable5' || tab.type === 'opencode') && tab.opencodeSessionId) {
      handleOpencodeHistory(req, res, project, tab).catch((err) => {
        if (!res.headersSent) res.status(500).json({ error: err?.message || String(err) })
      })
      return
    }
    if (tab && (tab.type === 'fable5' || tab.type === 'opencode') && !tab.opencodeSessionId) {
      // No session yet (brand-new tab) — return empty history; the first
      // turn will create a session and persist opencodeSessionId.
      return res.json({ events: [], sessionId: null })
    }
    historyService.handleHistory(req, res).catch((err) => {
      console.error('[history]', err)
      if (!res.headersSent) res.status(500).json({ error: err.message })
    })
  })

  // opencode export → claude-block events (history replay for Fable5/opencode tabs)
  async function handleOpencodeHistory(req, res, project, tab) {
    const sessionId = tab.opencodeSessionId
    const env = await opencodeCliEnv(home)
    execFile('opencode', ['export', sessionId], { cwd: project.cwd, env, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        console.warn(`[history:opencode] export failed for session ${sessionId}: ${err.message}`)
        return res.json({ events: [], sessionId, error: err.message })
      }
      let payload
      try { payload = JSON.parse(stdout) } catch (parseErr) {
        console.warn(`[history:opencode] export JSON parse failed: ${parseErr.message}`)
        return res.json({ events: [], sessionId, error: 'parse failed' })
      }
      const events = exportToEvents(payload)
      console.log(`[history:opencode] tab=${req.params.tabId} session=${sessionId} events=${events.length}`)
      res.json({ events, sessionId })
    })
  }

  // ── GET /api/claude/slash-commands ──────────────────────────────────────────
  //
  // Returns the live list of slash commands supported by the installed claude CLI.
  // Spawns `claude` once with --output-format=stream-json, reads the `init` event
  // which contains a `slash_commands` string[] array, and caches the result for
  // TTL_SLASH_MS (1 hour).  Supports ?refresh=1 to force a cache bust.
  //
  // On first call (cache cold) we do NOT block the response — we return the
  // built-in fallback list immediately and kick off the background fetch.
  // Subsequent calls (cache warm) return immediately.
  //
  // Response: { commands: [{ cmd: string, hint: string }] }
  //
  let _slashCommandsCache = null   // { items: [{cmd,hint}][], ts: number }
  const TTL_SLASH_MS = 60 * 60 * 1000  // 1 hour
  // Fallback list used before the first successful fetch (kept intentionally small
  // — the dynamic fetch will replace it).
  const SLASH_FALLBACK = [
    { cmd: '/clear',    hint: 'Clear conversation history' },
    { cmd: '/compact',  hint: 'Compact context to reduce token usage' },
    { cmd: '/help',     hint: 'Show help and available commands' },
    { cmd: '/exit',     hint: 'Exit Claude Code' },
    { cmd: '/status',   hint: 'Show session status and info' },
    { cmd: '/resume',   hint: 'Resume previous session' },
    { cmd: '/model',    hint: 'Switch Claude model' },
  ]

  let _slashFetchInFlight = false

  // Probe helpers (slash-commands / init-snapshot) spawn `claude --print`, which
  // writes a throwaway transcript to <configDir>/projects/<slug>/<id>.jsonl.
  // Without cleanup these pile up and clutter the resume list. We spawn each probe
  // with a KNOWN --session-id and delete that transcript once the probe exits.
  const _probeProjectsDir = join(
    process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'),
    'projects',
    home.replace(/[/.]/g, '-'),
  )
  function _cleanupProbeSession(sid) {
    if (!sid) return
    timedFs.unlink(join(_probeProjectsDir, `${sid}.jsonl`)).catch(() => {})
  }

  /** Spawn claude once, pull slash_commands from the init event.
   *  Resolves with an array of { cmd, hint } objects, or null on failure. */
  function _fetchSlashCommandsFromClaude() {
    return new Promise((resolve) => {
      if (_slashFetchInFlight) { resolve(null); return }
      _slashFetchInFlight = true

      const initMsg = JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'OK' }] },
      })

      const probeSid = randomUUID()
      let proc
      try {
        proc = spawnInDir('claude', [
          '--print',
          '--session-id', probeSid,
          '--output-format=stream-json',
          '--input-format=stream-json',
          '--verbose',
          '--dangerously-skip-permissions',
        ], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env },
          cwd: home,
        })
        proc.on('close', () => _cleanupProbeSession(probeSid))
      } catch (err) {
        console.warn('[slash-commands] failed to spawn claude:', err.message)
        _slashFetchInFlight = false
        resolve(null)
        return
      }

      let buf = ''
      let done = false
      const TIMEOUT = 15_000

      const timer = setTimeout(() => {
        if (!done) {
          done = true
          _slashFetchInFlight = false
          try { proc.kill('SIGTERM') } catch {}
          console.warn('[slash-commands] timed out waiting for claude init event')
          resolve(null)
        }
      }, TIMEOUT)

      proc.stdout.on('data', (chunk) => {
        if (done) return
        buf += chunk.toString()
        const lines = buf.split('\n')
        buf = lines.pop()   // keep partial last line
        for (const line of lines) {
          if (!line.trim()) continue
          let obj
          try { obj = JSON.parse(line) } catch { continue }
          if (obj.type === 'system' && obj.subtype === 'init' && Array.isArray(obj.slash_commands)) {
            done = true
            clearTimeout(timer)
            _slashFetchInFlight = false
            try { proc.kill('SIGTERM') } catch {}
            const items = obj.slash_commands.map((name) => ({ cmd: `/${name}`, hint: '' }))
            console.log(`[slash-commands] fetched ${items.length} commands from claude init event`)
            resolve(items)
          }
        }
      })

      proc.on('error', (err) => {
        if (!done) {
          done = true
          clearTimeout(timer)
          _slashFetchInFlight = false
          console.warn('[slash-commands] claude spawn error:', err.message)
          resolve(null)
        }
      })

      proc.on('close', () => {
        if (!done) {
          done = true
          clearTimeout(timer)
          _slashFetchInFlight = false
          resolve(null)
        }
      })

      // Write user turn and close stdin so claude exits after the first response
      try {
        proc.stdin.write(initMsg + '\n')
        proc.stdin.end()
      } catch {}
    })
  }

  router.get('/api/claude/slash-commands', async (req, res) => {
    const forceRefresh = req.query.refresh === '1'
    const now = Date.now()

    // Return cached result if fresh and no force-refresh
    if (!forceRefresh && _slashCommandsCache && (now - _slashCommandsCache.ts) < TTL_SLASH_MS) {
      return res.json({ commands: _slashCommandsCache.items, cached: true })
    }

    // If cache is stale but still exists, return stale immediately and refresh in background
    if (!forceRefresh && _slashCommandsCache) {
      res.json({ commands: _slashCommandsCache.items, cached: true, stale: true })
      _fetchSlashCommandsFromClaude().then((items) => {
        if (items) _slashCommandsCache = { items, ts: Date.now() }
      })
      return
    }

    // Cache cold (first call) or force refresh: await the fetch but with a 5s cap
    // so the UI isn't blocked. Return fallback if it takes too long.
    const raceResult = await Promise.race([
      _fetchSlashCommandsFromClaude(),
      new Promise((r) => setTimeout(() => r(null), 5000)),
    ])

    if (raceResult) {
      _slashCommandsCache = { items: raceResult, ts: Date.now() }
      return res.json({ commands: raceResult, cached: false })
    }

    // Fetch timed out or failed — return fallback
    return res.json({ commands: _slashCommandsCache?.items ?? SLASH_FALLBACK, cached: false, fallback: true })
  })

  // ── GET /api/claude/init-snapshot ────────────────────────────────────────────
  //
  // Spawn claude once and capture the full init event to expose model, tools,
  // plugins, skills, agents, and slash_commands to the settings panel.
  // Cached for 1 hour (same TTL as slash-commands). Returns:
  //   { model, tools[], plugins[], skills[], agents[], slash_commands[], cached }
  //
  let _initSnapshotCache = null  // { data: {...}, ts: number }
  let _initSnapshotInFlight = false
  const TTL_INIT_MS = 60 * 60 * 1000  // 1 hour

  function _fetchInitSnapshot() {
    return new Promise((resolve) => {
      if (_initSnapshotInFlight) { resolve(null); return }
      _initSnapshotInFlight = true

      const initMsg = JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'OK' }] },
      })

      const probeSid = randomUUID()
      let proc
      try {
        proc = spawnInDir('claude', [
          '--print',
          '--session-id', probeSid,
          '--output-format=stream-json',
          '--input-format=stream-json',
          '--verbose',
          '--dangerously-skip-permissions',
        ], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env },
          cwd: home,
        })
        proc.on('close', () => _cleanupProbeSession(probeSid))
      } catch (err) {
        console.warn('[init-snapshot] failed to spawn claude:', err.message)
        _initSnapshotInFlight = false
        resolve(null)
        return
      }

      let buf = ''
      let done = false
      const TIMEOUT = 15_000

      const timer = setTimeout(() => {
        if (!done) {
          done = true
          _initSnapshotInFlight = false
          try { proc.kill('SIGTERM') } catch {}
          console.warn('[init-snapshot] timed out waiting for claude init event')
          resolve(null)
        }
      }, TIMEOUT)

      proc.stdout.on('data', (chunk) => {
        if (done) return
        buf += chunk.toString()
        const lines = buf.split('\n')
        buf = lines.pop()
        for (const line of lines) {
          if (!line.trim()) continue
          let obj
          try { obj = JSON.parse(line) } catch { continue }
          if (obj.type === 'system' && obj.subtype === 'init') {
            done = true
            clearTimeout(timer)
            _initSnapshotInFlight = false
            try { proc.kill('SIGTERM') } catch {}
            const data = {
              model: obj.model || null,
              tools: Array.isArray(obj.tools) ? obj.tools : [],
              plugins: Array.isArray(obj.plugins) ? obj.plugins : [],
              skills: Array.isArray(obj.skills) ? obj.skills : [],
              agents: Array.isArray(obj.agents) ? obj.agents : [],
              slash_commands: Array.isArray(obj.slash_commands) ? obj.slash_commands : [],
              fast_mode_state: obj.fast_mode_state ?? null,
            }
            console.log(`[init-snapshot] fetched model=${data.model} tools=${data.tools.length}`)
            resolve(data)
          }
        }
      })

      proc.on('error', (err) => {
        if (!done) {
          done = true
          clearTimeout(timer)
          _initSnapshotInFlight = false
          console.warn('[init-snapshot] claude spawn error:', err.message)
          resolve(null)
        }
      })

      proc.on('close', () => {
        if (!done) {
          done = true
          clearTimeout(timer)
          _initSnapshotInFlight = false
          resolve(null)
        }
      })

      try {
        proc.stdin.write(initMsg + '\n')
        proc.stdin.end()
      } catch {}
    })
  }

  router.get('/api/claude/init-snapshot', async (req, res) => {
    const forceRefresh = req.query.refresh === '1'
    const now = Date.now()

    if (!forceRefresh && _initSnapshotCache && (now - _initSnapshotCache.ts) < TTL_INIT_MS) {
      return res.json({ ...(_initSnapshotCache.data), cached: true })
    }

    if (!forceRefresh && _initSnapshotCache) {
      res.json({ ...(_initSnapshotCache.data), cached: true, stale: true })
      _fetchInitSnapshot().then((data) => {
        if (data) _initSnapshotCache = { data, ts: Date.now() }
      })
      return
    }

    const result = await Promise.race([
      _fetchInitSnapshot(),
      new Promise((r) => setTimeout(() => r(null), 8000)),
    ])

    if (result) {
      _initSnapshotCache = { data: result, ts: Date.now() }
      return res.json({ ...result, cached: false })
    }

    return res.json({ model: null, tools: [], plugins: [], skills: [], agents: [], slash_commands: [], cached: false, fallback: true })
  })

  // ── GET /api/codex/config ─────────────────────────────────────────────────
  //
  // Read ~/.codex/config.toml and return the configured model value.
  // Response: { model: string|null }
  // The model field is null when the file doesn't exist or contains no model key.
  //
  // Top-level `model = "..."` of ~/.codex/config.toml (before any [section]
  // header), or null when the file is missing/unreadable or has no model key.
  async function readCodexConfigModel() {
    const content = await readTextSafe(join(home, '.codex', 'config.toml'))
    const match = content?.match(/^model\s*=\s*"([^"]+)"/m)
    return match ? match[1] : null
  }

  router.get('/api/codex/config', async (req, res) => {
    res.json({ model: await readCodexConfigModel() })
  })

  // ── GET /api/codex/models ─────────────────────────────────────────────────
  //
  // Read ~/.codex/models_cache.json (the authoritative model list the codex CLI
  // itself caches after fetching from the API) and return the user-selectable
  // models. This is the source of truth for the codex model picker so the
  // frontend never ships a stale hardcoded list (e.g. gpt-5.6 / gpt-5-codex
  // that no longer exist). Response shape:
  //   { fetched_at, client_version, configModel, models: [...], fallback }
  // `models` excludes visibility:"hide" entries (internal models like the auto
  // review model). `configModel` mirrors /api/codex/config so the picker can
  // flag the config.toml default in a single round-trip. On any error or a
  // missing cache file the response is `{ models: [], configModel, fallback: true }`
  // and the frontend falls back to its built-in curated list.
  router.get('/api/codex/models', async (req, res) => {
    const cachePath = join(home, '.codex', 'models_cache.json')
    const configModel = await readCodexConfigModel()
    try {
      const raw = await readTextSafe(cachePath)
      if (raw === null) {
        return res.json({ fetched_at: null, client_version: null, configModel, models: [], fallback: true })
      }
      const parsed = JSON.parse(raw)
      const all = Array.isArray(parsed && parsed.models) ? parsed.models : []
      // Keep only user-facing models (visibility:"list"); drop hidden/internal
      // ones. Preserve the cache's own ordering (priority then slug).
      //
      // A single bad cache entry (e.g. slug missing / non-string / blank) would
      // otherwise reach the frontend as slug:undefined → escapeHtml(undefined)
      // throws inside the picker loop and the whole picker fails to render. So
      // drop any entry whose slug is not a non-empty trimmed string, and coerce
      // the other display fields to safe strings so no bad sibling breaks the
      // picker for the good entries.
      const models = all
        .filter((m) => m && m.visibility !== 'hide' && typeof m.slug === 'string' && m.slug.trim() !== '')
        .map((m) => ({
          slug: m.slug,
          display_name: typeof m.display_name === 'string' && m.display_name.trim() !== '' ? m.display_name : m.slug,
          description: typeof m.description === 'string' ? m.description : '',
          default_reasoning_level: typeof m.default_reasoning_level === 'string' && m.default_reasoning_level
            ? m.default_reasoning_level
            : null,
          supported_reasoning_levels: Array.isArray(m.supported_reasoning_levels)
            ? m.supported_reasoning_levels
                .map((l) => (l && typeof l === 'object' ? l.effort : l))
                .filter((l) => typeof l === 'string' && l.trim() !== '')
            : [],
        }))
      res.json({
        fetched_at: parsed && parsed.fetched_at ? parsed.fetched_at : null,
        client_version: parsed && parsed.client_version ? parsed.client_version : null,
        configModel,
        models,
        fallback: false,
      })
    } catch (err) {
      console.warn('[codex/models] failed to read models_cache.json:', err.message)
      res.json({ fetched_at: null, client_version: null, configModel, models: [], fallback: true })
    }
  })

  // ── GET /api/claude/models ─────────────────────────────────────────────────
  //
  // The authoritative claude model list, sourced live from the Claude Agent
  // SDK's `Query.supportedModels()` (not a hardcoded list). The SDK's baked-in
  // list ships stale — e.g. 0.3.165 knew Opus 4.8 but not Opus 5 — so a picker
  // that trusts a hardcoded list cannot offer Opus 5 even after an SDK upgrade.
  // `supportedModels()` returns whatever the *current* SDK + account actually
  // offer, so the picker always reflects the real version (the only source of
  // truth the picker should trust).
  //
  // The probe spawns a short-lived zero-turn streaming-input query, asks for
  // the model list, and tears down (see claude-models-probe.js). The result is
  // cached per SDK-version + TTL (10 min) to avoid re-probing on every picker
  // open — the list only changes when the SDK is upgraded or the account's
  // entitlements change, both rare. `opts.claudeModelProbe` is a test seam
  // (an async fn → raw ModelInfo[]) that bypasses the cache so unit tests get
  // deterministic per-call behaviour without spawning the SDK.
  //
  // Response shape: { models: [...], fallback, sdk_version }
  // A single bad entry (value missing / non-string / blank) is dropped, never
  // allowed to reach the frontend as value:undefined (escapeHtml(undefined)
  // would throw inside the picker loop and take the whole picker down — the
  // exact F1 failure the codex side hit). On any error the response is
  // `{ models: [], fallback: true }` and the frontend falls back to its
  // built-in curated list, matching the codex route's failure contract.
  router.get('/api/claude/models', async (_req, res) => {
    try {
      const raw = await _resolveClaudeModels()
      const models = _whitelistClaudeModels(raw)
      res.json({ models, fallback: false, sdk_version: claudeSdkVersion() })
    } catch (err) {
      console.warn('[claude/models] probe failed:', err.message)
      res.json({ models: [], fallback: true, sdk_version: claudeSdkVersion() })
    }
  })

  // ── 需求1 plugin routes ────────────────────────────────────────────────────
  //
  // GET  /api/teams            — list Claude "teams" (CLAUDE_CONFIG_DIR dirs)
  // GET  /api/usage/claude     — aggregate message.usage tokens from jsonl
  // GET  /api/aigw/models      — proxy AIGW /v1/models, filter to litellm/*
  // POST /api/aigw/probe-cost  — one AIGW chat call, read x-litellm-response-cost
  //
  // All are wrapped in try/catch (Express 4 does not propagate async rejections)
  // and never throw on missing data — the UI labels unavailable sources honestly.

  // listTeamsAsync: auto-discover readdir(HOME) + per-team exists probe go
  // through bounded-scan.js — this route is hit by the "团队/模型" page, which
  // can be opened right after a browser reconnect alongside everything else.
  router.get('/api/teams', async (_req, res) => {
    try {
      res.json(await listTeamsAsync(home, store))
    } catch (err) {
      console.error('[/api/teams]', err)
      res.status(500).json({ error: err.message })
    }
  })

  // Usage scans read up to 16 MB of each of 200 jsonl per team. They are async
  // (never block the loop) and go through one single-flight + stale-while-
  // revalidate cache so repeated panel opens / refresh clicks share one scan
  // instead of stacking disk walks.
  const usageScans = createScanCache({
    ttlMs: 30_000,
    scanTimeoutMs: 300_000,
    scan: async (key, progress) => {
      const [kind, configDir, days] = key.split('\0')
      progress.items.push(kind === 'summary'
        ? await buildUsageSummary({ home, store })
        : await scanClaudeUsage(configDir, days ? { days: Number(days) } : {}))
    },
  })
  const usageScan = async (key) => {
    const r = await usageScans.get(key, { deadlineMs: 120_000 })
    if (r.items.length) return r.stale ? { ...r.items[0], stale: true } : r.items[0]
    return { error: `usage scan unavailable: ${r.partialReason || 'no result'}`, partial: true }
  }

  router.get('/api/usage/claude', async (req, res) => {
    try {
      const configDir = effectiveClaudeConfigDir(store, home)
      const days = parseInt(req.query.days, 10)
      const daysKey = Number.isFinite(days) && days > 0 ? String(days) : ''
      res.json(await usageScan(`claude\0${configDir}\0${daysKey}`))
    } catch (err) {
      console.error('[/api/usage/claude]', err)
      res.status(500).json({ error: err.message })
    }
  })

  // GET /api/usage/opencode — aggregate opencode SQLite session-table tokens/cost.
  // 需求15 item6: gives the Fable5/opencode side the same usage source the claude
  // jsonl aggregation gives the Claude side. Read-only, no subprocess. Honest:
  // AIGW-routed sessions report cost=0 (provider doesn't report per-session cost
  // to opencode); tokens are real. Degrades to { error } when the DB or
  // node:sqlite is unavailable so the UI labels the source honestly.
  router.get('/api/usage/opencode', async (_req, res) => {
    try {
      const result = await scanAllOpencodeUsage(home)
      res.json(result)
    } catch (err) {
      console.error('[/api/usage/opencode]', err)
      res.status(500).json({ error: err.message })
    }
  })

  // GET /api/usage/summary — MES-13788 three-source usage+limit summary
  // (CodexBar-style windows + reset + burn + projection). The AI-readable
  // entry point: a secretary/agent fetches this to read Team1/Team2/AIGW usage
  // + limits and decide degradation routing. Returns { generatedAt, schemaVersion,
  // sources:[...], entries:[flat unified-schema windows] }. Each source degrades
  // independently (OAuth → jsonl estimate; AIGW → unavailable) and never throws.
  router.get('/api/usage/summary', async (_req, res) => {
    try {
      res.json(await usageScan('summary'))
    } catch (err) {
      console.error('[/api/usage/summary]', err)
      res.status(500).json({ error: err.message })
    }
  })


  router.get('/api/aigw/models', async (req, res) => {
    try {
      const result = await listAigwModels({})
      res.json(result)
    } catch (err) {
      console.error('[/api/aigw/models]', err)
      res.json({ models: [], raw: 0, base: null, keyPresent: false, error: err.message })
    }
  })

  router.post('/api/aigw/probe-cost', async (req, res) => {
    try {
      const model = typeof req.body?.model === 'string' && req.body.model.trim()
        ? req.body.model.trim()
        : 'litellm/SGLang-GLM-latest'
      const prompt = typeof req.body?.prompt === 'string' && req.body.prompt.trim()
        ? req.body.prompt.trim().slice(0, 200)
        : 'Reply with the single word: ok'
      const result = await probeAigwCost({ model, prompt })
      // Accumulate probed cost in a store setting so the UI can show a running
      // total of nanocode-initiated AIGW probes (honest: only probes, not
      // opencode session traffic which is not proxied). Count every probe even
      // when the cost header was absent, so the user sees the probe ran.
      try {
        if (result && result.cost != null) {
          const prev = Number(store.getSetting('aigw_probe_cost_total')) || 0
          store.setSetting('aigw_probe_cost_total', Number((prev + result.cost).toFixed(6)))
        }
        const count = Number(store.getSetting('aigw_probe_count')) || 0
        store.setSetting('aigw_probe_count', count + 1)
      } catch {}
      res.json({
        ...result,
        accumulatedCost: Number(store.getSetting('aigw_probe_cost_total')) || 0,
        probeCount: Number(store.getSetting('aigw_probe_count')) || 0,
      })
    } catch (err) {
      console.error('[/api/aigw/probe-cost]', err)
      res.status(500).json({ error: err.message })
    }
  })

  // ── 需求7 memory viewer plugin routes ─────────────────────────────────────
  //
  // GET  /api/memory/tree                — teams × projects-with-memory (browse)
  // GET  /api/memory/files?team=&project= — list .md files in a memory dir
  // GET  /api/memory/read?team=&project=&file= — read one md file
  // GET  /api/memory/search?team=&project=&q= — keyword search across .md files
  // POST /api/memory/save body{team,project,file,content} — edit with backup
  //
  // `team` must be a known config dir (validated against listTeams) so no
  // arbitrary path can be read. `project`/`file` are validated by strict
  // character classes inside usage.js (no `..` / `/` traversal).

  /** Resolve a team path from the query: default to active team; reject unknown. */
  async function resolveMemoryTeam(teamPath) {
    const { teams } = await listTeamsAsync(home, store)
    if (!teamPath) return effectiveClaudeConfigDir(store, home)
    return teams.find((t) => t.path === teamPath && t.exists) ? teamPath : null
  }

  // listMemoryTreeAsync: this route runs the heaviest readdir/stat fan-out of
  // the four (teams × projects × md files) — the "记忆" page can be opened
  // right after a browser reconnect, same as /api/teams above.
  router.get('/api/memory/tree', async (req, res) => {
    try {
      const activePath = effectiveClaudeConfigDir(store, home)
      // Mark the current project's slug so the plugin can default to it.
      // Claude encodes cwd as slug (cwd.replace(/\//g, '-')) — exact, unlike the
      // lossy reverse decode used for display only.
      let currentSlug = ''
      const pid = typeof req.query.projectId === 'string' ? req.query.projectId.trim() : ''
      if (pid) {
        const proj = store.getProject(pid)
        if (proj && proj.cwd) currentSlug = String(proj.cwd).replace(/\//g, '-')
      }
      const teams = await listMemoryTreeAsync(home, store)
      for (const team of teams) {
        for (const p of team.projects) p.current = p.slug === currentSlug
      }
      res.json({ teams, activePath, currentSlug })
    } catch (err) {
      console.error('[/api/memory/tree]', err)
      res.status(500).json({ error: err.message })
    }
  })

  router.get('/api/memory/files', async (req, res) => {
    try {
      const team = await resolveMemoryTeam(req.query.team)
      if (!team) return res.status(400).json({ error: 'invalid team' })
      res.json(await listMemoryFiles(team, req.query.project))
    } catch (err) {
      console.error('[/api/memory/files]', err)
      res.status(500).json({ error: err.message })
    }
  })

  router.get('/api/memory/read', async (req, res) => {
    try {
      const team = await resolveMemoryTeam(req.query.team)
      if (!team) return res.status(400).json({ error: 'invalid team' })
      res.json(await readMemoryFile(team, req.query.project, req.query.file))
    } catch (err) {
      console.error('[/api/memory/read]', err)
      res.status(500).json({ error: err.message })
    }
  })

  router.get('/api/memory/search', async (req, res) => {
    try {
      const team = await resolveMemoryTeam(req.query.team)
      if (!team) return res.status(400).json({ error: 'invalid team' })
      res.json(await searchMemory(team, req.query.project, req.query.q))
    } catch (err) {
      console.error('[/api/memory/search]', err)
      res.status(500).json({ error: err.message })
    }
  })

  router.post('/api/memory/save', async (req, res) => {
    try {
      const team = await resolveMemoryTeam(req.body?.team)
      if (!team) return res.status(400).json({ error: 'invalid team' })
      const project = typeof req.body?.project === 'string' ? req.body.project : ''
      const file = typeof req.body?.file === 'string' ? req.body.file : ''
      const content = typeof req.body?.content === 'string' ? req.body.content : ''
      res.json(await saveMemoryFile(team, project, file, content))
    } catch (err) {
      console.error('[/api/memory/save]', err)
      res.status(500).json({ error: err.message })
    }
  })

  // ── 需求8 persona library + skills browser routes ──────────────────────────
  //
  // GET  /api/personas        — list bundled + user personas (merged, user wins)
  // GET  /api/personas/:id    — read one persona (name + instruction)
  // GET  /api/skills          — read-only list of Claude-native skills across teams
  //
  // Personas are injected into a new Claude session via --append-system-prompt
  // (CLI) / appendSystemPrompt (SDK) / --append-system-prompt bridge arg (tmux).
  // Skills are browse-only — loading a native skill is Claude's own mechanism.

  router.get('/api/personas', async (req, res) => {
    try {
      res.json(await listPersonas(home))
    } catch (err) {
      console.error('[/api/personas]', err)
      res.status(500).json({ error: err.message })
    }
  })

  router.get('/api/personas/:id', async (req, res) => {
    try {
      const p = await readPersona(home, req.params.id)
      if (!p) return res.status(404).json({ error: 'persona not found' })
      res.json(p)
    } catch (err) {
      console.error('[/api/personas/:id]', err)
      res.status(500).json({ error: err.message })
    }
  })

  router.get('/api/skills', async (req, res) => {
    try {
      res.json(await listSkills(home, store))
    } catch (err) {
      console.error('[/api/skills]', err)
      res.status(500).json({ error: err.message })
    }
  })

  // ── 需求14 compare plugin routes (read-only git) ───────────────────────────
  //
  // GET  /api/compare/branches?projectId=&limit=  — newest-first branch list
  // GET  /api/compare/diff?projectId=&base=&head= — numstat file list + summary
  // GET  /api/compare/file-diff?projectId=&base=&head=&file= — unified diff
  //
  // All git operations are read-only (no checkout/mutate). base/head are
  // validated against the real branch list (membership); file is validated by
  // a strict path regex (no `..`, no leading `/`). cwd comes from the project
  // record so the user can't diff an arbitrary path.

  function compareCwd(projectId) {
    const proj = projectId ? store.getProject(projectId) : null
    return proj && proj.cwd ? proj.cwd : ''
  }

  router.get('/api/compare/branches', async (req, res) => {
    try {
      const cwd = compareCwd(req.query.projectId)
      if (!cwd) return res.status(400).json({ error: 'project has no cwd' })
      const limit = parseInt(req.query.limit, 10) || 10
      res.json(await listBranches(cwd, limit))
    } catch (err) {
      console.error('[/api/compare/branches]', err)
      res.status(500).json({ error: err.message })
    }
  })

  router.get('/api/compare/diff', async (req, res) => {
    try {
      const cwd = compareCwd(req.query.projectId)
      if (!cwd) return res.status(400).json({ error: 'project has no cwd' })
      const base = typeof req.query.base === 'string' ? req.query.base : ''
      const head = typeof req.query.head === 'string' ? req.query.head : ''
      res.json(await diffOverview(cwd, base, head))
    } catch (err) {
      console.error('[/api/compare/diff]', err)
      res.status(500).json({ error: err.message })
    }
  })

  router.get('/api/compare/file-diff', async (req, res) => {
    try {
      const cwd = compareCwd(req.query.projectId)
      if (!cwd) return res.status(400).json({ error: 'project has no cwd' })
      const base = typeof req.query.base === 'string' ? req.query.base : ''
      const head = typeof req.query.head === 'string' ? req.query.head : ''
      const file = typeof req.query.file === 'string' ? req.query.file : ''
      res.json(await fileDiff(cwd, base, head, file))
    } catch (err) {
      console.error('[/api/compare/file-diff]', err)
      res.status(500).json({ error: err.message })
    }
  })

  // ── MES-14031 sessions browser plugin routes (抄 codex resume/fork) ──────────
  //
  // GET /api/sessions/list?source=codex|claude&limit=  — newest-first session list
  // GET /api/sessions/preview?source=&id=&file=        — last N turns excerpt
  //
  // Read-only discovery of past Codex (~/.codex/sessions) + Claude Code
  // (~/.claude/projects) sessions so the user can browse, preview, and fork/
  // resume a previous agent session into a new tab — porting `codex resume`
  // (picker) and `codex fork` to the nanocode plugin surface.

  router.get('/api/sessions/list', async (req, res) => {
    try {
      const source = typeof req.query.source === 'string' ? req.query.source : ''
      const limit = parseInt(req.query.limit, 10) || 50
      res.json(await listSessions({ source, limit, home }))
    } catch (err) {
      console.error('[/api/sessions/list]', err)
      res.status(500).json({ error: err.message })
    }
  })

  router.get('/api/sessions/preview', async (req, res) => {
    try {
      const source = typeof req.query.source === 'string' ? req.query.source : ''
      const id = typeof req.query.id === 'string' ? req.query.id : ''
      const file = typeof req.query.file === 'string' ? req.query.file : ''
      res.json(await previewSession({ source, id, file, home }))
    } catch (err) {
      console.error('[/api/sessions/preview]', err)
      res.status(500).json({ error: err.message })
    }
  })

  // ── MES-14031 S2 rewind plugin routes (抄 Claude Code checkpointing/rewind) ─
  //
  // GET  /api/rewind/checkpoints?projectId=&tabId=  — list user-turn checkpoints
  // POST /api/rewind/apply   body: { projectId, tabId, toIndex, dryRun? }
  //   — rewind the conversation jsonl to keep turns 0..toIndex (backup first).
  //   dryRun=true returns the plan without writing (safe smoke-test path).
  //
  // Resolves the tab's jsonl via the same resolveSessionJsonl the history replay
  // uses, so cross-team / cross-cwd tabs locate the right transcript. Read-only
  // listing never mutates; apply backs up before truncating + writes atomically.
  // "Restore code" (file-snapshot rewind) is intentionally NOT faked — see REPORT.
  router.get('/api/rewind/checkpoints', async (req, res) => {
    try {
      const project = store.getProject(String(req.query.projectId || ''))
      if (!project) return res.status(404).json({ error: 'project not found' })
      const tab = store.getTab ? store.getTab(project.id, String(req.query.tabId || '')) : null
      if (!tab) return res.status(404).json({ error: 'tab not found' })
      const { resolvedPath } = await resolveSessionJsonlAsync({ store, home, project, tab })
      if (!resolvedPath) return res.json({ checkpoints: [], totalLines: 0, totalTurns: 0, sessionId: tab.claudeSessionId || '', error: 'no session file for this tab' })
      res.json(await buildCheckpoints(resolvedPath))
    } catch (err) {
      console.error('[/api/rewind/checkpoints]', err)
      res.status(500).json({ error: err.message })
    }
  })

  router.post('/api/rewind/apply', async (req, res) => {
    try {
      const projectId = String(req.body?.projectId || '')
      const tabId = String(req.body?.tabId || '')
      const toIndex = Number(req.body?.toIndex)
      const dryRun = !!req.body?.dryRun
      const project = store.getProject(projectId)
      if (!project) return res.status(404).json({ error: 'project not found' })
      const tab = store.getTab ? store.getTab(projectId, tabId) : null
      if (!tab) return res.status(404).json({ error: 'tab not found' })
      const { resolvedPath } = await resolveSessionJsonlAsync({ store, home, project, tab })
      if (!resolvedPath) return res.status(404).json({ error: 'no session file for this tab' })
      res.json(await rewindConversation({ jsonlPath: resolvedPath, toIndex, dryRun }))
    } catch (err) {
      console.error('[/api/rewind/apply]', err)
      res.status(500).json({ error: err.message })
    }
  })


  // GET    /api/remote/machines          — list address book (+ personal dev machines)
  // POST   /api/remote/machines          — add a machine { alias, peerId, password?, relay?, note? }
  // POST   /api/remote/machines/:id      — update a machine (same body)
  // DELETE /api/remote/machines/:id      — remove a machine
  //
  // The server only persists the book (core settings store); it bundles no
  // RustDesk code. The browser turns a Connect click into a `rustdesk://` URI
  // that the user's local OS hands to the native RustDesk client. See REPORT
  // for the AGPL + web-client + relay-server research conclusions.
  //
  // MES-13824: read-only personal dev machines from the personal config are
  // merged ahead of the store list (mergePersonalMachines). They have stable
  // ids `personal:<alias>` and are tagged personal:true/readOnly:true; update
  // and delete on them are rejected.

  router.get('/api/remote/machines', (req, res) => {
    try {
      const personal = loadPersonalConfig({ home }).remote.machines || []
      res.json({ machines: mergePersonalMachines(listMachines(store), personal) })
    } catch (err) {
      console.error('[/api/remote/machines]', err)
      res.status(500).json({ error: err.message })
    }
  })

  router.post('/api/remote/machines', (req, res) => {
    try {
      const result = addMachine(store, req.body)
      if (result.error) return res.status(400).json({ error: result.error })
      res.json({ machine: result.machine })
    } catch (err) {
      console.error('[POST /api/remote/machines]', err)
      res.status(500).json({ error: err.message })
    }
  })

  router.post('/api/remote/machines/:id', (req, res) => {
    try {
      if (String(req.params.id).startsWith('personal:')) {
        return res.status(403).json({ error: 'personal machines are read-only' })
      }
      const result = updateMachine(store, req.params.id, req.body)
      if (result.error) {
        const code = /not found/.test(result.error) ? 404 : 400
        return res.status(code).json({ error: result.error })
      }
      res.json({ machine: result.machine })
    } catch (err) {
      console.error('[POST /api/remote/machines/:id]', err)
      res.status(500).json({ error: err.message })
    }
  })

  router.delete('/api/remote/machines/:id', (req, res) => {
    try {
      if (String(req.params.id).startsWith('personal:')) {
        return res.status(403).json({ error: 'personal machines are read-only' })
      }
      // Tear down any live SSH PTY for this machine before the record vanishes,
      // so a dangling terminal Tab reconnects cleanly (gets "machine not found")
      // instead of reattaching to a stale shell pointed at a deleted host.
      sessions.destroySession(`remote:ssh:${req.params.id}`)
      const result = deleteMachine(store, req.params.id)
      if (result.error) {
        const code = /not found/.test(result.error) ? 404 : 400
        return res.status(code).json({ error: result.error })
      }
      res.json({ ok: true })
    } catch (err) {
      console.error('[DELETE /api/remote/machines/:id]', err)
      res.status(500).json({ error: err.message })
    }
  })

  // ── POST /api/remote/machines/:id/connect ─────────────────────────────────
  //
  // Pre-flight check before the browser opens a terminal Tab for an ssh
  // machine: validates the record is an ssh machine, resolves the ssh command
  // (key existence / sshpass presence for password auth), and returns a safe
  // summary (no secrets). The browser uses the failure to show an inline error
  // instead of opening a dead terminal; a WS attach would also reject, but
  // surfacing it via REST gives a cleaner UX (no flash of empty xterm).
  router.post('/api/remote/machines/:id/connect', (req, res) => {
    try {
      const personal = loadPersonalConfig({ home }).remote.machines || []
      const machine = getMachine(store, req.params.id, personal)
      if (!machine) return res.status(404).json({ error: 'machine not found' })
      if (machine.type !== 'ssh') return res.status(400).json({ error: 'not an ssh machine' })
      const built = buildSshCommand(machine, { sshpassPath: machine.sshPassword ? resolveSshpass() : null })
      if (!built.ok) return res.status(400).json({ error: built.error })
      res.json({ ok: true, summary: built.logSummary })
    } catch (err) {
      console.error('[POST /api/remote/machines/:id/connect]', err)
      res.status(500).json({ error: err.message })
    }
  })

  // ── GET /api/recent-agents ────────────────────────────────────────────────
  //
  // Scan ~/.claude/projects/*/*.jsonl by mtime descending.
  // Rule: include all files with mtime within the last 24 h; if the result is
  // fewer than 5 entries, pad up to the 5 most-recent files regardless of age.
  // Returns up to max 50 entries (no pagination needed at current scale).
  //
  // Each entry:
  //   { projectDir, projectName, cwd, sessionId, mtime (ISO), relTime, summary, active }
  //
  // cwd is read directly from the jsonl file (any row that has a 'cwd' field).
  // projectName is the basename of the real cwd (no ambiguous '-' replacement).
  // Fallback: if no cwd field found in jsonl, fall back to dir-name heuristic and log.
  //
  // Perf: cache results for 10 seconds to avoid re-reading all jsonl files on
  // every drawer open (scanning 38+ files totalling 100+ MB takes ~300ms).
  router.get('/api/recent-agents', async (req, res) => {
    try {
      const { entries, partial, partialReason } = await recentAgents.getRecentAgents()
      // Body stays a plain array (agents.js contract); partial is a header.
      if (partial) res.set('X-Nanocode-Partial', String(partialReason || 'partial'))
      res.json(entries)
    } catch (err) {
      console.error('[/api/recent-agents]', err)
      res.status(500).json({ error: err.message })
    }
  })
  // ── Pending queue persistence ─────────────────────────────────────────────
  //
  // GET  /api/projects/:id/tabs/:tabId/queue  → { queue: string[] }
  // PUT  /api/projects/:id/tabs/:tabId/queue  body: { queue: string[] } → { queue: string[] }
  //
  // The client-side _pendingQueue is persisted here so it survives page
  // refreshes and device switches. Queue is attached to the tab record and
  // saved to data/nanocode.json on every write.

  router.get('/api/projects/:id/tabs/:tabId/queue', (req, res) => {
    const project = store.getProject(req.params.id)
    if (!project) return res.status(404).json({ error: 'project not found' })
    const tab = store.getTab ? store.getTab(req.params.id, req.params.tabId) : null
    if (!tab) return res.status(404).json({ error: 'tab not found' })
    res.json({ queue: Array.isArray(tab.pendingQueue) ? tab.pendingQueue : [] })
  })

  router.put('/api/projects/:id/tabs/:tabId/queue', (req, res) => {
    const project = store.getProject(req.params.id)
    if (!project) return res.status(404).json({ error: 'project not found' })
    const tab = store.getTab ? store.getTab(req.params.id, req.params.tabId) : null
    if (!tab) return res.status(404).json({ error: 'tab not found' })
    const rawQueue = req.body?.queue
    if (!Array.isArray(rawQueue)) {
      return res.status(400).json({ error: 'queue must be an array' })
    }
    // Sanitise: keep only non-empty strings, cap at 100 items
    const queue = rawQueue
      .filter((item) => typeof item === 'string' && item.trim().length > 0)
      .slice(0, 100)
    const updated = store.updateTabMetadata
      ? store.updateTabMetadata(req.params.id, req.params.tabId, { pendingQueue: queue })
      : null
    if (!updated) return res.status(404).json({ error: 'update failed' })
    res.json({ queue: Array.isArray(updated.pendingQueue) ? updated.pendingQueue : [] })
  })

  router.post('/api/projects/:id/tabs/:tabId/interrupt', (req, res) => {
    sessionController.handleInterrupt(req, res)
  })

  router.post('/api/projects/:id/tabs/:tabId/reset', (req, res) => {
    sessionController.handleReset(req, res)
  })

  // Codex "/new": start a fresh codex thread (clears thread id + transcript so
  // the next turn begins a new conversation). Frontend calls this for /new.
  router.post('/api/projects/:id/tabs/:tabId/codex/new-thread', (req, res) => {
    try {
      const result = sessionController.resetCodexThread(req.params.id, req.params.tabId)
      res.json(result)
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Move a ChatGPT team tab to another team; the conversation goes with it.
  router.post('/api/projects/:id/tabs/:tabId/codex/team', async (req, res) => {
    try {
      const tab = await sessionController.switchCodexTeam(req.params.id, req.params.tabId, String(req.body?.team || ''))
      broadcastTabs(req.params.id)
      res.json(tab)
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message })
    }
  })

  // ── Repo-scoped compare — works from a top-level (~zhining) launch ─────────
  // Independent of the project system: scans ~/code for git repos/worktrees
  // and diffs two refs in a selected repo. Server is read-only to repos
  // except `git fetch --all --prune` (no checkout/pull/working-tree changes).
  router.use(createReposRoutes({ home }))

  // ── GET /api/plugin/config?plugin=<name> (MES-13824) ────────────────────────
  //
  // Permission-gated personal-config injection for plugins. Looks up the named
  // built-in plugin manifest, projects ONLY the personal-config fields its
  // declared 'personal.*' permissions allow, and returns them MASKED — secrets
  // are replaced by hasKey + a masked form (e.g. lin_…7f3a), never plaintext.
  // This is the frontend-safe path; real secret values are never serialized to
  // the browser (server-side plugin code uses resolvePluginSecrets directly).
  router.get('/api/plugin/config', (req, res) => {
    try {
      const name = String(req.query.plugin || '')
      const manifest = builtinPlugin(name)
      if (!manifest) return res.status(404).json({ error: 'unknown plugin' })
      const cfg = loadPersonalConfig({ home })
      res.json({ plugin: name, config: projectForPlugin(cfg, manifest) })
    } catch (err) {
      console.error('[/api/plugin/config]', err)
      res.status(500).json({ error: err.message })
    }
  })

  return {
    router,
    handleTerminalWs: sessionController.handleTerminalWs,
    handleTabsWs,
    setAgentHealthMonitor: sessionController.setAgentHealthMonitor,
    handleRemoteSshWs: remoteSsh.handleRemoteSshWs,
    sessionController,
  }
}
