import { randomUUID } from 'node:crypto'
import { homedir, platform } from 'node:os'
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { join } from 'node:path'
import * as sessions from './sessions.js'
import { buildReplaySeed, buildUserReplayId, resolveSessionJsonlAsync, parseJsonlHistoryTailAsync } from './claude-history.js'
import { createClaudeSdkDriver } from './claude-sdk-driver.js'
import { createClaudeTmuxDriver } from './claude-tmux-driver.js'
import { createCodexSdkDriver } from './codex-sdk-driver.js'
import { loadCodexScrollback } from './codex-history.js'
import { resolveCodexProfile } from './codex-profile.js'
import { TEAM_PREFIX, TeamError, isSeatProfile, isTeamProfile } from './codex-teams.js'
import { createCodexQueueFiles } from './codex-queue.js'
import { carryThread } from './codex-thread-carry.js'
import { processGone } from './process-tree.js'
import { createOpencodeBlockDriver } from './opencode-block-driver.js'
import { resolveClaudeConfigDir, buildClaudeSpawnEnv, prepareClaudeAuth, claudeAuthForSpawn, bashArgsForAuth, recordTabAuthMode, logClaudeAuth } from './claude-env.js'
import { resolvePersonaPrompt, framePersonaPrompt } from './personas.js'
import { copyTranscriptToTeam, moveSessionToTeam } from './team-failover.js'
import { pathExists, readdirSafe, timedFs } from './bounded-scan.js'
import { spawnInDir } from './spawn-in-dir.js'
import { createTurnOutbox, messageOrigin } from './turn-outbox.js'
import { acquireSessionLock, releaseSessionLock, stealSessionLock, getLockHolder, isOwnLock, touchSessionLock, boundLockOp, LOCK_OP_TIMEOUT_MS } from './session-lock.js'

// cli driver binary. Unset → plain `claude` resolved by the login shell's PATH
// (unchanged behaviour). Set → that executable (same env var the SDK/tmux
// drivers already honour). Useful when the login shell's PATH puts a copy on a
// slow network mount first: the unit points this at a local-disk binary.
function claudeCliBin() {
  const value = process.env.NANOCODE_CLAUDE_CODE_EXECUTABLE
  return typeof value === 'string' && value.trim() ? `'${value.trim().replace(/'/g, "'\\''")}'` : 'claude'
}

export function createClaudeSessionController({ store, home, recentAgents, testQueryImpl, port, lockWatchIntervalMs, lockOpTimeoutMs }) {
  const IS_WIN = platform() === 'win32'
  const SHELL = IS_WIN
    ? (process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe')
    : 'bash'
  const SSH = IS_WIN ? 'C:\\Windows\\System32\\OpenSSH\\ssh.exe' : 'ssh'

  // Map: sessionKey -> { claudeSessionId, clients, history, busy }
  const claudeSessions = new Map()
  const codexSessions = new Map()
  const replaySeeds = new Map()

  // ── In-process session ownership (cross-project twin guard) ──────────────
  // The file lock (session-lock.js) only prevents cross-PROCESS duplicates:
  // two tabs in the SAME process (same pid+port) both pass the re-entrant
  // lock check (acquireSessionLock returns acquired=true for same pid+port)
  // and each thinks it is the host — a "twin consumer" that competes for the
  // same Claude session jsonl. This registry tracks which cs owns each
  // claudeSessionId WITHIN this process, so a cross-project resume that would
  // create a twin instead migrates ownership: the old tab becomes read-only
  // (can see output, cannot send input), the new tab becomes the active host.
  // The displaced tab is promoted back when the host's last client disconnects.
  // Map: claudeSessionId -> sessionKey
  const claudeSessionOwners = new Map()

  const TAB_LAUNCHERS = {
    bash: () => 'exec bash -l',
    claude: () => {
      const autoResume = store.getSetting('claude_autoresume')
      const enabled = autoResume !== '0'
      if (!enabled) {
        return 'claude --dangerously-skip-permissions; exec bash -l'
      }
      return [
        'set +H;',
        '_cbr_first=1;',
        '_cbr_continue() {',
        '  while true; do',
        '    if [ "$_cbr_first" = "1" ]; then',
        '      _cbr_first=0;',
        '      claude --dangerously-skip-permissions;',
        '    else',
        '      _cbr_start=$SECONDS;',
        '      claude --continue --dangerously-skip-permissions;',
        '      _cbr_elapsed=$(( SECONDS - _cbr_start ));',
        '      if [ "$_cbr_elapsed" -lt 2 ]; then',
        '        echo "[nanocode] claude --continue failed quickly (no session?), dropping to bash";',
        '        break;',
        '      fi;',
        '    fi;',
        '    echo "";',
        '    echo "[nanocode] Claude exited. Press any key within 3s to stay in bash, or wait to auto-resume...";',
        '    _cbr_key="";',
        '    read -r -s -n 1 -t 3 _cbr_key;',
        '    if [ -n "$_cbr_key" ]; then',
        '      echo "[nanocode] Dropping to bash (key pressed).";',
        '      break;',
        '    fi;',
        '    echo "[nanocode] Auto-resuming...";',
        '  done;',
        '};',
        '_cbr_continue;',
        'exec bash -l',
      ].join(' ')
    },
    codex: () => {
      const globalPerm = store.getSetting('global_permission') || 'full-auto'
      if (globalPerm === 'auto-edits') {
        // workspace-write sandbox, ask on request
        return 'codex -s workspace-write -a on-request; exec bash -l'
      } else if (globalPerm === 'ask') {
        // read-only sandbox, ask every time (untrusted mode)
        return 'codex -s read-only -a untrusted; exec bash -l'
      }
      // full-auto (default): bypass all confirmations and sandbox
      return 'codex --dangerously-bypass-approvals-and-sandbox; exec bash -l'
    },
    agent: () => 'agent --force --approve-mcps; exec bash -l',
    opencode: () => 'opencode .; exec bash -l',
    // meshy-aigw: opencode with Kimi K2.7 Code via Meshy AIGW proxy
    // Config lives in ~/.config/opencode/opencode.json (kimi provider, model kimi/litellm/SGLang-Kimi-K2.7-Code)
    // MESHY_AIGW_KEY is injected from ~/.config/meshy-aigw.key at launch time so the child shell
    // picks it up without permanently polluting the nanocode server environment.
    // 需求1: if the user picked an AIGW model in the Plugins tab (aigw_model
    // setting), use it via -m kimi/<model> + an inline config override that
    // registers the model under the kimi provider (same mechanism as fable5).
    'meshy-aigw': () => {
      const keyFile = join(home || process.env.HOME, '.config', 'meshy-aigw.key')
      const aigwModel = store.getSetting('aigw_model')
      const parts = []
      // Key presence is tested by the child shell, not here: the key file sits
      // under the shared home and this runs in the request path.
      parts.push(`[ -r ${keyFile} ] && export MESHY_AIGW_KEY=$(cat ${keyFile})`)
      if (aigwModel && typeof aigwModel === 'string' && aigwModel.trim()) {
        const m = aigwModel.trim()
        const cfg = JSON.stringify({ $schema: 'https://opencode.ai/config.json', provider: { kimi: { models: { [m]: { name: m } } } } })
        parts.push(`export OPENCODE_CONFIG_CONTENT='${cfg}'`)
        parts.push(`opencode -m kimi/${m} .`)
      } else {
        parts.push('opencode .')
      }
      parts.push('exec bash -l')
      return parts.join('; ')
    },
    // fable5: opencode with Claude Fable 5 (litellm/claude-fable-5) via Meshy AIGW.
    // The kimi provider in the global opencode.json already has the AIGW baseURL +
    // apiKey, but only registers GLM/Kimi/gpt-5.5 models — claude-fable-5 is not
    // registered, so opencode rejects it with ProviderModelNotFoundError.
    // OPENCODE_CONFIG_CONTENT is an inline runtime override (merged, not replacing)
    // that adds litellm/claude-fable-5 to the kimi provider, reusing its AIGW baseURL.
    // 需求1: aigw_model setting overrides the hardcoded fable-5 model.
    'fable5': () => {
      const keyFile = join(home || process.env.HOME, '.config', 'meshy-aigw.key')
      const aigwModel = store.getSetting('aigw_model')
      const model = (aigwModel && typeof aigwModel === 'string' && aigwModel.trim())
        ? aigwModel.trim()
        : 'litellm/claude-fable-5'
      const cfg = JSON.stringify({ $schema: 'https://opencode.ai/config.json', provider: { kimi: { models: { [model]: { name: model } } } } })
      const launch = `export OPENCODE_CONFIG_CONTENT='${cfg}'; opencode -m kimi/${model} .; exec bash -l`
      return `[ -r ${keyFile} ] && export MESHY_AIGW_KEY=$(cat ${keyFile}); ${launch}`
    },
  }

  function sessionKeyFor(projectId, tabId) {
    return `${projectId}:claude:${tabId}`
  }

  function codexSessionKeyFor(projectId, tabId) {
    return `${projectId}:codex:${tabId}`
  }

  // ── In-process ownership helpers (cross-project twin guard) ─────────────
  // Claim ownership of cs.claudeSessionId for this sessionKey. If another cs
  // in this process already owns it, migrate ownership: demote the old host to
  // read-only (notifies its clients with a displacement banner) and this cs
  // takes over as the active host. Idempotent for the same sessionKey.
  function claimClaudeSessionOwnership(cs, sessionKey, projectId, tabId, tabLabel) {
    const sid = cs.claudeSessionId
    if (!sid) return
    const existing = claudeSessionOwners.get(sid)
    if (existing && existing !== sessionKey) {
      // Twin detected: another tab in this process owns this session.
      // Migrate ownership: demote the old host, this cs takes over.
      const oldCs = claudeSessions.get(existing)
      if (oldCs && !oldCs.readOnly) {
        oldCs.readOnly = true
        oldCs._displacedBy = { projectId, tabId, tabLabel: tabLabel || '' }
        oldCs.lockHolder = null
        // The displaced tab no longer holds the cross-process file lock — the
        // new host does. Without this, the displaced tab's ws-close handler
        // would release the lock (because _lockHeld stays true) even though
        // the new host still has connected clients → cross-process twin.
        oldCs._lockHeld = false
        const banner = {
          type: 'system',
          subtype: 'info',
          text: `会话已迁移到「${tabLabel || '新 tab'}」，本 tab 转为只读模式`,
          _readonly: true,
          _displacedTo: { projectId, tabId, tabLabel: tabLabel || '' },
        }
        const bannerMsg = JSON.stringify({ type: 'claude-event', event: banner })
        for (const client of oldCs.clients) {
          if (client.readyState === 1) try { client.send(bannerMsg) } catch {}
        }
        console.log(`[claude:ownership] ${existing}: displaced by ${sessionKey} for session ${sid}`)
      }
      claudeSessionOwners.set(sid, sessionKey)
    } else if (!existing) {
      claudeSessionOwners.set(sid, sessionKey)
    }
    // If existing === sessionKey, this cs is already the owner — no-op.
  }

  // Release ownership of cs.claudeSessionId when the last client disconnects.
  // If this cs was the host, promote a displaced tab back to host so the
  // session is never left without an active consumer.
  async function releaseClaudeSessionOwnership(cs, sessionKey) {
    const sid = cs.claudeSessionId
    if (!sid) return
    const owner = claudeSessionOwners.get(sid)
    if (owner !== sessionKey) return // not the owner (was displaced or unowned)
    claudeSessionOwners.delete(sid)
    // Promote a displaced tab back to host (most recently displaced wins).
    for (const [otherKey, otherCs] of claudeSessions) {
      if (otherKey !== sessionKey && otherCs.claudeSessionId === sid && otherCs.readOnly && otherCs._displacedBy) {
        otherCs.readOnly = false
        otherCs._displacedBy = null
        otherCs._justPromoted = true
        claudeSessionOwners.set(sid, otherKey)
        // Re-acquire the cross-process file lock for the promoted tab. The
        // outgoing host's ws-close handler just released it (above), so the
        // lock file is free. Without this the promoted tab would keep a stale
        // _lockHeld=true pointing at a deleted lock file, allowing another
        // nanocode server to silently grab the lock → cross-process twin.
        otherCs._lockHeld = false
        const result = await acquireSessionLock(otherCs.claudeSessionId, { pid: process.pid, port }, home)
        if (result.acquired) {
          otherCs._lockHeld = true
        } else {
          // Lost the lock to another live process — stay read-only.
          otherCs.readOnly = true
          otherCs.lockHolder = result.holder
          otherCs._justPromoted = false
        }
        const promoteEvent = { type: 'system', subtype: 'info', text: '会话已恢复为可编辑模式', _readonly: false }
        const promoteMsg = JSON.stringify({ type: 'claude-event', event: promoteEvent })
        for (const client of otherCs.clients) {
          if (client.readyState === 1) try { client.send(promoteMsg) } catch {}
        }
        console.log(`[claude:ownership] ${otherKey}: promoted back to host for session ${sid}`)
        break
      }
    }
  }

  async function setClaudeSessionId(projectId, tabId, claudeSessionId, { resetTurnCount = false } = {}) {
    const sessionKey = sessionKeyFor(projectId, tabId)
    const cs = claudeSessions.get(sessionKey)
    if (!cs) return
    // Release ownership of the old sessionId before switching.
    if (cs.claudeSessionId && cs.claudeSessionId !== claudeSessionId) {
      await releaseClaudeSessionOwnership(cs, sessionKey)
    }
    cs.claudeSessionId = claudeSessionId
    if (resetTurnCount) cs.turnCount = 0
    if (resetTurnCount) cs._replayUserTextCounts = new Map()
    // Claim ownership of the new sessionId (may displace another tab).
    claimClaudeSessionOwnership(cs, sessionKey, projectId, tabId, cs.tabLabel || '')
  }

  // team-failover opt-in toggle for a live session (secretary sessions). Applies
  // immediately to the running cs so the next turn honours it.
  function setAllowTeamFailover(projectId, tabId, allow) {
    const cs = claudeSessions.get(sessionKeyFor(projectId, tabId))
    if (cs) cs.allowTeamFailover = !!allow
  }

  // Per-tab model/effort override setter (root fix for cross-tab /model sync).
  // Called by PATCH /api/projects/:id/tabs/:tabId/model after the tab metadata
  // is persisted. Updates the LIVE in-memory cs so the next turn honors the new
  // model without waiting for a WS reconnect to re-hydrate cs from the tab.
  // modelOverride/effortOverride are strings ('' / null = follow global default).
  function setTabModelOverride(projectId, tabId, { modelOverride, effortOverride } = {}) {
    const cCs = claudeSessions.get(sessionKeyFor(projectId, tabId))
    if (cCs) {
      if (modelOverride !== undefined) cCs.claudeModelOverride = modelOverride || null
      if (effortOverride !== undefined) cCs.claudeEffortOverride = effortOverride || null
    }
    const xCs = codexSessions.get(codexSessionKeyFor(projectId, tabId))
    if (xCs) {
      if (modelOverride !== undefined) xCs.codexModelOverride = modelOverride || null
      // Codex picker step 2 (reasoning effort): per-tab override wins over the
      // global codex_effort setting; '' / null clears it → follows the global.
      if (effortOverride !== undefined) xCs.codexEffortOverride = effortOverride || null
    }
  }

  // Manually move the current conversation to another team NOW: copy the
  // transcript into the target team's projects dir and switch the tab + live cs
  // to that team's CLAUDE_CONFIG_DIR. Model and effort stay what the tab had
  // (moveSessionToTeam). The next turn resumes on the target org's quota. Also
  // clears any auto-failover state so the manual choice sticks.
  async function switchTeam(projectId, tabId, targetConfigDir) {
    const tab = store.getTab ? store.getTab(projectId, tabId) : null
    if (!tab || tab.type !== 'claude') return { ok: false, error: 'not a claude tab' }
    if (!targetConfigDir || !(await pathExists(targetConfigDir))) return { ok: false, error: 'target team not found' }
    const cs = claudeSessions.get(sessionKeyFor(projectId, tabId))
    const project = store.getProject ? store.getProject(projectId) : null
    const fromDir = cs ? resolveClaudeConfigDir({ cs, store, home }) : (tab.claudeConfigDir || join(home, '.claude'))
    if (fromDir === targetConfigDir) return { ok: false, error: 'already on that team' }
    const cwd = (cs && cs.cwd) || tab.claudeSessionCwd || project?.cwd || home
    const sid = (cs && cs.claudeSessionId) || tab.claudeSessionId
    const copied = await copyTranscriptToTeam(sid, cwd, fromDir, targetConfigDir)
    const session = cs || { claudeModelOverride: tab.modelOverride, claudeEffortOverride: tab.effortOverride }
    const model = moveSessionToTeam(session, targetConfigDir)
    session._failedOver = false
    session._originalConfigDir = null
    // Stored on the tab too: the page shows it, and it survives a restart.
    store.updateTabMetadata(projectId, tabId, { claudeConfigDir: targetConfigDir, modelOverride: model, effortOverride: session.claudeEffortOverride || null })
    console.log(`[team-switch] ${projectId}:${tabId} ${fromDir} → ${targetConfigDir} (${model}) copied=${copied}`)
    return { ok: true, team: targetConfigDir, model, copied }
  }

  function primeReplayHistory(projectId, tabId, events) {
    const sessionKey = sessionKeyFor(projectId, tabId)
    const seed = buildReplaySeed(events)
    const cs = claudeSessions.get(sessionKey)
    if (cs) return
    replaySeeds.set(sessionKey, seed)
  }

  /** Build SSH args for a remote project. */
  function buildSshArgs(project, remoteCmd) {
    const args = [
      '-tt',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-p', String(project.ssh_port || 22),
    ]
    if (project.ssh_key) args.push('-i', project.ssh_key)
    args.push(`${project.ssh_user || 'root'}@${project.ssh_host}`)
    args.push(`bash -lc ${sq(remoteCmd)}`)
    return args
  }

  /** Shell-escape a string for use inside single quotes. */
  function sq(s) {
    return "'" + s.replace(/'/g, "'\\''") + "'"
  }

  // ── Agent health monitor hook ────────────────────────────────────────────────
  let _agentHealthMonitor = null

  function setAgentHealthMonitor(monitor) {
    _agentHealthMonitor = monitor || null
  }

  function trackClaudeMainProcess(sessionKey, proc) {
    if (_agentHealthMonitor && sessionKey && proc?.pid) {
      try {
        _agentHealthMonitor.registerMainProcess(sessionKey, proc.pid, proc)
      } catch {}
    }
  }

  function claudeBroadcast(cs, event) {
    cs.history.push(event)
    if (cs.history.length > 500) cs.history.shift()
    const msg = JSON.stringify({ type: 'claude-event', event })
    for (const client of cs.clients) {
      if (client.readyState === 1) try { client.send(msg) } catch {}
    }
    // Feed event into health monitor if registered
    if (_agentHealthMonitor && cs.sessionKey) {
      try {
        const [projectId, , tabId] = cs.sessionKey.split(':')
        _agentHealthMonitor.recordClaudeEvent({
          sessionKey: cs.sessionKey,
          projectId,
          tabId,
          tabType: 'claude',
          provider: 'claude',
          source: 'claude-sdk',
          sessionId: cs.claudeSessionId,
        }, event)
      } catch {}
    }
  }

  // 需求9: server-owned queue delivery. When the server drains tab.pendingQueue
  // (queued while busy + persisted immediately) it starts a new turn directly —
  // bypassing the WS 'claude-input' handler that normally broadcasts the 'user'
  // echo event. Connected clients (page still open) would never see the user
  // message render. This helper builds + broadcasts the same 'user' event the WS
  // handler emits (line ~1001) so all connected clients render the delivered
  // queued message live. On reconnect, history replay renders it again (no
  // nonce → no dedup), exactly like the normal send flow.
  function broadcastUserEcho(cs, text) {
    if (!cs || typeof text !== 'string' || !text.trim()) return
    if (!cs._replayUserTextCounts) cs._replayUserTextCounts = new Map()
    const userEvent = {
      type: 'user',
      uuid: randomUUID(),
      replay_id: buildUserReplayId(text, cs._replayUserTextCounts),
      message: { role: 'user', content: [{ type: 'text', text }] },
      _nonce: null,
    }
    claudeBroadcast(cs, userEvent)
  }

  // ── Session-lock: steal-on-user-message + lock-watch helpers ────────────────
  // When a non-lock-holding server receives a USER message, it auto-steals the
  // lock (overwrite). The old holder detects the steal via a periodic lock-watch
  // poll and gracefully degrades: interrupt its running turn (q.interrupt(),
  // never SIGKILL — red line), tear down its streaming session, set read-only,
  // broadcast a banner. Non-user messages (waker/secretary briefings) do NOT
  // steal — they stay read-only (return 423 to the caller).

  const LOCK_WATCH_INTERVAL_MS = lockWatchIntervalMs ?? 3000
  const LOCK_OP_TIMEOUT = lockOpTimeoutMs ?? LOCK_OP_TIMEOUT_MS

  function _broadcastLockBanner(cs, readonly, holderPort, text) {
    const event = {
      type: 'system',
      subtype: 'info',
      text,
      _readonly: readonly,
    }
    if (holderPort != null) event._lockHolderPort = holderPort
    const msg = JSON.stringify({ type: 'claude-event', event })
    for (const client of cs.clients) {
      if (client.readyState === 1) try { client.send(msg) } catch {}
    }
  }

  function _stopLockWatch(cs) {
    if (cs._lockWatchTimer) {
      clearInterval(cs._lockWatchTimer)
      cs._lockWatchTimer = null
    }
  }

  // Gracefully degrade to read-only after another server stole our lock.
  function _loseLockToOther(cs, newHolder) {
    console.warn(
      `[claude:lock] :${port} ${cs.sessionKey}: lock stolen by :${newHolder?.port} (pid ${newHolder?.pid}). ` +
      `Degrading to read-only.`
    )
    // Gracefully interrupt the running turn (q.interrupt(), never SIGKILL).
    if (cs.busy && cs.currentProc) {
      try {
        Promise.resolve(_interruptRunningClaudeTurn(cs, { force: true })).catch(() => {})
      } catch {}
    }
    // Tear down our streaming session so the old consumer stops.
    try { sdkDriver.teardownStreamingSession(cs) } catch {}
    cs._lockHeld = false
    cs.readOnly = true
    cs.lockHolder = newHolder
    _stopLockWatch(cs)
    _broadcastLockBanner(
      cs, true, newHolder?.port,
      `会话已被 :${newHolder?.port} 接管（只读模式）`
    )
  }

  function _startLockWatch(cs) {
    if (cs._lockWatchTimer) return
    // Overlap guard: getLockHolder/acquireSessionLock/touchSessionLock below are
    // async (fs/promises on the shared /jfs home, which can stall for seconds).
    // If one tick's IO is still in flight when the next 3-second tick fires, run
    // them concurrently and a race can resurrect/clobber the lock (e.g. a touch
    // from this tick landing after a release from elsewhere) — see
    // REPORT_nanolock_1735.md race analysis. _lockWatchBusy makes ticks skip
    // instead of overlap; _lockWatchSkips is a counter tests/ops can read.
    // A skipped tick is logged (first skip of a streak, then once more when the
    // slow tick finally lands) so a stalled lock dir is never silent.
    cs._lockWatchSkips = cs._lockWatchSkips || 0
    let streak = 0
    let tickStartedAt = 0
    const timer = setInterval(async () => {
      if (!cs._lockHeld) { _stopLockWatch(cs); return }
      if (cs._lockWatchBusy) {
        cs._lockWatchSkips++
        if (++streak === 1) {
          console.warn(`[claude:lock] :${port} ${cs.sessionKey}: lock-watch tick still running after ${Math.round(performance.now() - tickStartedAt)}ms (lock dir slow?) — skipping this beat`)
        }
        return
      }
      cs._lockWatchBusy = true
      tickStartedAt = performance.now()
      try {
        // Use the stable lock session ID (captured at acquire/steal time) instead
        // of cs.claudeSessionId, which is mutable — the SDK driver updates it from
        // streaming events (event.session_id). Using the mutable value would make
        // the lock-watch poll the wrong lock file after a session-id change.
        const lockSid = cs._lockSessionId || cs.claudeSessionId
        if (!lockSid) { _stopLockWatch(cs); return }
        const holder = await getLockHolder(lockSid, home)
        // Re-check after the await: ws-close may have run releaseSessionLock
        // concurrently (same process, same lock file — session-lock.js's
        // queue only serializes the file IO itself; it does not know this
        // tick's decision below is now based on a stale read of "who held
        // it"). Without this check, a tick that read "holder gone" a moment
        // before a legitimate close() can go on to resurrect a lock file
        // nobody holds anymore. Reproduced by (and fixed per) the "read-only
        // server promotes after host disconnects" case in
        // session-lock-dual-server.test.js, which uses lockWatchIntervalMs:
        // 50 — fast enough that a tick overlaps the test's close() for real.
        if (!cs._lockHeld || cs._lockSessionId !== lockSid) return
        // Lock file gone unexpectedly — try to re-acquire (best-effort).
        if (!holder) {
          console.log(`[claude:lock] :${port} ${cs.sessionKey}: lock-watch: holder gone, re-acquiring`)
          const result = await acquireSessionLock(lockSid, { pid: process.pid, port }, home)
          if (!cs._lockHeld || cs._lockSessionId !== lockSid) return // stale again — a close ran while we re-acquired
          if (!result.acquired && result.holder) {
            _loseLockToOther(cs, result.holder)
          }
          return
        }
        // Compare pid + port + host: the lock dir is shared across machines, so a
        // same pid/port on another host is NOT us.
        if (!isOwnLock(holder, { pid: process.pid, port })) {
          _loseLockToOther(cs, holder)
          return
        }
        // Still ours: refresh the heartbeat other machines use to judge liveness.
        await touchSessionLock(lockSid, { pid: process.pid, port }, home)
      } catch (err) {
        // setInterval ignores this callback's return value — an uncaught
        // rejection here would become an unhandled rejection, not a retry.
        console.error(`[claude:lock] :${port} ${cs.sessionKey}: lock-watch tick failed: ${err?.message || err}`)
      } finally {
        cs._lockWatchBusy = false
        if (streak > 0) {
          console.warn(`[claude:lock] :${port} ${cs.sessionKey}: lock-watch tick took ${Math.round(performance.now() - tickStartedAt)}ms; skipped ${streak} beat(s)`)
          streak = 0
        }
      }
    }, LOCK_WATCH_INTERVAL_MS)
    if (timer.unref) timer.unref()
    cs._lockWatchTimer = timer
  }

  // A bounded lock call (boundLockOp) gave up waiting but the fs call is still
  // running. When it lands: adopt the lock if this cs still wants it (clients
  // attached, same session, not already holding it), otherwise give it back so
  // the file never outlives the cs that asked for it.
  function _settleLateLock(cs, lockSid, late, what) {
    late.then((result) => {
      cs._lockPending = false
      if (!result?.acquired) {
        if (result?.holder) cs.lockHolder = result.holder
        console.warn(`[claude:lock] ${cs.sessionKey}: late ${what} for session ${lockSid} lost to :${result?.holder?.port} — stays read-only`)
        return
      }
      if (cs._lockHeld && cs._lockSessionId === lockSid) return // a newer call already took it (same file, re-entrant)
      if (cs._lockHeld || cs.claudeSessionId !== lockSid || cs.clients.size === 0) {
        console.log(`[claude:lock] ${cs.sessionKey}: late ${what} for session ${lockSid} no longer wanted — releasing`)
        releaseSessionLock(lockSid, { pid: process.pid, port }, home).catch(() => {})
        return
      }
      cs._lockHeld = true
      cs._lockSessionId = lockSid
      console.log(`[claude:lock] ${cs.sessionKey}: late ${what} landed — now host for session ${lockSid}`)
      if (cs.readOnly) {
        cs.readOnly = false
        cs.lockHolder = null
        _broadcastLockBanner(cs, false, null, '会话已恢复为可编辑模式')
      }
      _startLockWatch(cs)
      deliverLeftovers(cs)
    }).catch((err) => {
      cs._lockPending = false
      console.error(`[claude:lock] ${cs.sessionKey}: late ${what} for session ${lockSid} failed: ${err?.message || err}`)
    })
  }

  // Steal the lock for a user message. Returns true if we now hold the lock
  // (already host OR just stole it); false if the steal failed (stay read-only).
  async function _stealLockForUserMessage(cs) {
    if (!cs.readOnly) return true
    // Use the stable lock session ID if we previously held the lock, otherwise
    // fall back to cs.claudeSessionId (which, for a read-only server that never
    // started streaming, is still the original session ID).
    const lockSid = cs._lockSessionId || cs.claudeSessionId
    if (!lockSid) return false
    const bounded = await boundLockOp(stealSessionLock(lockSid, { pid: process.pid, port }, home), LOCK_OP_TIMEOUT)
    if (bounded.timedOut) {
      console.warn(
        `[claude:lock] ${cs.sessionKey}: steal for session ${lockSid} still pending after ` +
        `${LOCK_OP_TIMEOUT}ms (lock dir slow?) — staying read-only; will promote if it lands`
      )
      _settleLateLock(cs, lockSid, bounded.late, 'steal')
      return false
    }
    const result = bounded.value
    if (!result.acquired) return false
    cs._lockSessionId = lockSid
    console.log(
      `[claude:lock] ${cs.sessionKey}: stole lock for session ${lockSid} ` +
      `from :${result.holder?.port ?? '(none)'} (user message).`
    )
    cs._lockHeld = true
    cs.readOnly = false
    cs.lockHolder = null
    cs._justPromoted = true
    _broadcastLockBanner(cs, false, null, '会话已恢复为可编辑模式')
    _startLockWatch(cs)
    // In-process twin takeover: if this cs was displaced by another tab in
    // THIS process (same pid+port), the file lock is re-entrant, so the old
    // host's lock-watch can never detect the steal (holder still reads as
    // ours). Without migrating the in-process registry here, the old host
    // keeps readOnly=false and BOTH tabs spawn consumers for the same
    // claudeSessionId — exactly the twin bug the registry exists to stop.
    // Re-claim ownership: the previous in-process host is demoted to
    // read-only (same demotion semantics as an attach-time displacement).
    if (cs._displacedBy) {
      cs._displacedBy = null
      const [projectId, , tabId] = cs.sessionKey.split(':')
      claimClaudeSessionOwnership(cs, cs.sessionKey, projectId, tabId, cs.tabLabel || '')
    }
    return true
  }

  function getClaudeDriver() {
    const driver = store.getSetting('claude_driver')
    if (driver === 'cli') return 'cli'
    if (driver === 'sdk') return 'sdk'
    if (driver === 'tmux' || process.env.NANOCODE_CLAUDE_TMUX === '1') return 'tmux'

    // Default to the persistent tmux-backed driver in production. This keeps
    // one Claude OS process per tab across nanocode restarts/reconnects instead
    // of spawning a new SDK streaming session (and therefore a new OS process)
    // on every resume or crash recovery. See claude-tmux-driver.js.
    //
    // In the Node test runner we keep SDK as the default so unit tests that use
    // a real store but a mocked/fake Claude binary continue to work without
    // requiring tmux sessions. NODE_TEST_CONTEXT is set by the test runner for
    // every test file it spawns.
    if (process.env.NODE_TEST_CONTEXT) return 'sdk'
    return 'tmux'
  }

  function appendCodexScrollback(cs, text) {
    if (!text) return
    cs.scrollback += text
    if (cs.scrollback.length > 250_000) {
      cs.scrollback = cs.scrollback.slice(-250_000)
    }
  }

  function codexBroadcast(cs, text, { historyOnly = false } = {}) {
    appendCodexScrollback(cs, text)
    if (historyOnly) return
    const msg = JSON.stringify({ type: 'output', data: text })
    for (const client of cs.clients) {
      if (client.readyState === 1) try { client.send(msg) } catch {}
    }
  }

  function codexBroadcastEvent(cs, event) {
    cs.eventHistory.push(event)
    if (cs.eventHistory.length > 500) cs.eventHistory.shift()
    const msg = JSON.stringify({ type: 'codex-event', event })
    for (const client of cs.clients) {
      if (client.readyState === 1) try { client.send(msg) } catch {}
    }
    // These are news about the account, not activity of the turn (which is over by then).
    if (event.type === 'nanocode:rate-limits' || event.type === 'nanocode:codex-team') return
    // Feed event into health monitor if registered
    if (_agentHealthMonitor && cs.sessionKey) {
      try {
        const [projectId, , tabId] = cs.sessionKey.split(':')
        _agentHealthMonitor.recordCodexEvent({
          sessionKey: cs.sessionKey,
          projectId,
          tabId,
          tabType: 'codex',
          provider: 'codex',
          source: 'codex-sdk',
          threadId: cs.codexThreadId,
        }, event)
      } catch {}
    }
  }

  function codexBroadcastStreamText(cs, { itemId, textDelta }) {
    if (!textDelta) return
    const msg = JSON.stringify({ type: 'codex-stream-text', itemId, textDelta })
    for (const client of cs.clients) {
      if (client.readyState === 1) try { client.send(msg) } catch {}
    }
  }

  function getCodexDriver() {
    return store.getSetting('codex_driver') === 'sdk' ? 'sdk' : 'pty'
  }

  let dispatchClaudeTurn = null
  const sdkDriver = createClaudeSdkDriver({
    store,
    home,
    claudeBroadcast,
    broadcastUserEcho,
    rerunTurn: (...args) => dispatchClaudeTurn(...args),
    runCliFallback: (cs, userText, sessionKey, cwd) => acceptCliMessage(cs, userText, sessionKey, cwd, messageOrigin(userText)),
    onClaudeSpawn: ({ sessionKey, pid, proxy }) => {
      if (_agentHealthMonitor && sessionKey && Number.isFinite(pid)) {
        try {
          _agentHealthMonitor.registerMainProcess(sessionKey, pid, proxy)
        } catch {}
      }
    },
    // Test seam: inject a mock queryImpl to make the streaming SDK path
    // deterministic (the real claude binary completes turns too fast to
    // reproduce a stable "busy" state for the send-now race tests).
    ...(testQueryImpl ? { queryImpl: testQueryImpl, forceStreaming: true } : {}),
  })
  const tmuxDriver = createClaudeTmuxDriver({
    store,
    home,
    claudeBroadcast,
    broadcastUserEcho,
    rerunTurn: (...args) => dispatchClaudeTurn(...args),
  })
  let dispatchCodexTurn = null
  const codexQueues = createCodexQueueFiles({ dir: store.dataDir ? join(store.dataDir, 'codex-queue', String(port ?? 'default')) : null })
  const codexSdkDriver = createCodexSdkDriver({
    store,
    codexBroadcast,
    codexBroadcastEvent,
    codexBroadcastStreamText,
    rerunTurn: (...args) => dispatchCodexTurn(...args),
    saveQueue: (cs) => { if (isSeatProfile(cs.codexProfile)) codexQueues.save(cs.sessionKey, cs.queue) },
    home,
    onBundledCodexFallback: (cs) => {
      // Surface once per session: the SDK is about to use its bundled 0.137
      // codex (no override + no user CLI), which can't run gpt-5.6-sol. Tell the
      // user how to fix it so /model switches don't silently 400.
      codexBroadcast(
        cs,
        '[codex] No codex_path_override set and ~/.local/lib/npm-global/bin/codex not found; '
          + 'falling back to bundled SDK codex 0.137, which cannot run gpt-5.6-sol. '
          + 'Install codex 0.144+ (npm i -g @openai/codex under a user-owned prefix) '
          + 'or set codex_path_override to a 0.144+ binary.\n',
      )
    },
  })

  // ── opencode block-mode (Fable5 / opencode tabs, Block render mode) ──────────
  // 需求11-C: per-turn 'opencode run --format json' subprocess driver. Reuses
  // claudeBroadcast (sends claude-event WS msgs) so the frontend's
  // ClaudeBlockRenderer renders opencode turns with the same block UI.
  const opencodeBlockSessions = new Map()
  let dispatchOpencodeBlockTurn = null
  const opencodeBlockDriver = createOpencodeBlockDriver({
    store,
    broadcast: claudeBroadcast,
    rerunTurn: (...args) => dispatchOpencodeBlockTurn(...args),
  })

  // Housekeeping only (claude's ~/.claude/sessions/<pid>.json of dead pids):
  // async and fire-and-forget — the dir sits under the shared home.
  let _lastGcMs = -Infinity
  async function gcClaudeSessions() {
    const now = performance.now()
    if (now - _lastGcMs < 60_000) return
    _lastGcMs = now
    const sessDir = join(home, '.claude', 'sessions')
    for (const f of await readdirSafe(sessDir)) {
      if (!/^\d+\.json$/.test(f)) continue
      const pid = parseInt(f, 10)
      try { process.kill(pid, 0); continue } catch {}
      try {
        await timedFs.unlink(join(sessDir, f))
        console.log(`[gc:sessions] removed stale lock for PID ${pid}`)
      } catch {}
    }
  }

  function buildClaudeCliLaunch(cs, launchCmd) {
    // 需求1 Team switch + 需求5 cross-team resume: honour a per-tab configDir
    // (cs.claudeConfigDir, set when resuming a session from another team) over
    // the global store setting, and strip nanocode-self identifiers. The same
    // shared helper is used by the SDK driver so every driver honours the team
    // config dir consistently. Long-token pools: the bash script opens the
    // token file on fd 3 first (claude-env.js). Throws when the turn's
    // credential was not resolved for this dir (see claudeAuthForSpawn).
    const configDir = resolveClaudeConfigDir({ cs, store, home })
    const auth = claudeAuthForSpawn(cs, configDir)
    return { args: bashArgsForAuth(launchCmd, auth), env: buildClaudeSpawnEnv(process.env, { configDir, auth }), auth }
  }

  // ── CLI driver: one claude process per turn ─────────────────────────────────
  //
  // Life of a message: outbox (on disk) → prompt of a turn → claude has it in the
  // session file ("begun") → removed from the outbox. Every way a turn can fail to
  // begin ends in failCliTurn(), which frees the tab and tries again; nothing that
  // happens between "busy" and "begun" can keep the tab busy or lose the message.
  //
  // All ages and time limits here use the monotonic clock: a host's
  // wall clock may be stepped back at any time (WSL2 does it every 30 s).
  const mono = () => performance.now()
  const GONE_MS = 5_000       // a killed or half-exited process is waited for this long, then written off
  const NO_PROC_MS = 10_000   // busy without ever getting a process
  // claude writes the prompt to the session file ~0.1 s after its first output
  // (measured, 2.1.283). Killed before that, the next --resume knows nothing of it.
  const SAVED_MS = 3_000
  const RETRY_MS = [1_000, 3_000, 10_000, 60_000] // last one repeats
  const outbox = createTurnOutbox({ dir: store.dataDir ? join(store.dataDir, 'outbox', String(port ?? 'default')) : null })

  // Take a message for a CLI turn: runs now when idle, else with the next turn.
  function acceptCliMessage(cs, userText, sessionKey, cwd, origin) {
    const quietQueue = cs._quietQueueOnce === true
    cs._quietQueueOnce = false
    outbox.add(sessionKey, userText, origin)
    if (!cs.busy) return pumpCliQueue(cs, sessionKey, cwd)
    if (!quietQueue) {
      claudeBroadcast(cs, {
        type: 'system', subtype: 'queued',
        text: `Message queued (position ${outbox.count(sessionKey) - (cs._cliTurn?.begun === false ? cs._cliTurn.ids.length : 0)}). Will run after current turn.`,
      })
    }
  }

  // Start a turn with whatever is waiting. No-op when a turn runs or nothing waits,
  // or when another server took the session over (the messages stay on disk).
  function pumpCliQueue(cs, sessionKey, cwd) {
    if (cs.busy || !outbox.count(sessionKey) || (cs.readOnly && !cs._displacedBy)) return
    clearTimeout(cs._cliRetryTimer)
    const turn = { ids: [], proc: null, answered: false, begun: false, savedTimer: null, done: false, since: mono(), lastOutputAt: null, killedAt: null, goneSince: null }
    cs._cliTurn = turn
    cs.busy = true
    cs.currentProc = null
    prepareClaudeAuth(cs, { store, home })
      .then(() => { if (!turn.done) spawnCliTurn(cs, turn, sessionKey, cwd) })
      .catch((err) => failCliTurn(cs, turn, sessionKey, cwd, err?.message || String(err)))
  }

  // The turn no longer owns the tab: whatever its process still does is ignored.
  function closeCliTurn(cs, turn) {
    turn.done = true
    clearTimeout(turn.savedTimer)
    cs.busy = false
    cs.currentProc = null
  }

  function failCliTurn(cs, turn, sessionKey, cwd, reason) {
    if (turn.done) return
    closeCliTurn(cs, turn)
    cs._forceFlushQueue = false
    if (turn.counted) cs.turnCount--
    const attempts = (cs._cliFailure?.attempts || 0) + 1
    cs._cliFailure = { attempts, reason, at: new Date().toISOString() }
    const wait = RETRY_MS[Math.min(attempts, RETRY_MS.length) - 1]
    const waiting = outbox.count(sessionKey)
    console.error(`[claude:turn-failed] ${sessionKey}: attempt ${attempts}: ${reason} — ${waiting} message(s) kept, retry in ${wait}ms`)
    // On the page: every attempt until the retries turn slow, then no more lines.
    if (attempts <= RETRY_MS.length) {
      claudeBroadcast(cs, { type: 'result', subtype: 'error' })
      claudeBroadcast(cs, { type: 'system', subtype: 'spawn_error', text: `${reason}（第 ${attempts} 次；${waiting} 条消息都还在，${wait / 1000} 秒后自动再试）` })
    }
    cs._cliRetryTimer = setTimeout(() => pumpCliQueue(cs, sessionKey, cwd), wait)
    cs._cliRetryTimer.unref?.()
  }

  // The turn ran (or was stopped by the user). Then: the next one, if anything waits.
  function finishCliTurn(cs, turn, sessionKey, cwd, { interrupted, sawResult, code }) {
    if (turn.done) return
    closeCliTurn(cs, turn)
    const forceFlush = cs._forceFlushQueue === true
    cs._forceFlushQueue = false
    // Stopped before claude had saved the prompt: a plain Stop means "not this one";
    // "send now" keeps it, it goes out again together with the new message.
    if (!turn.begun && !forceFlush && !cs.readOnly) outbox.remove(sessionKey, turn.ids)

    // The CLI usually emitted the result itself (also when interrupted).
    if (!sawResult) claudeBroadcast(cs, { type: 'result', subtype: interrupted ? 'error_during_execution' : 'success' })
    if (code && !interrupted) claudeBroadcast(cs, { type: 'system', subtype: 'stderr', text: `claude exited with code ${code}` })

    // Left by an SDK turn that fell back to this driver.
    for (const text of (cs.queue || []).splice(0)) outbox.add(sessionKey, text, messageOrigin(text))
    // Typed on the page while busy: the page stores them on the tab and leaves delivery to the driver.
    const [projectId, , tabId] = sessionKey.split(':')
    const typed = store.getTab?.(projectId, tabId)?.pendingQueue
    if (Array.isArray(typed) && typed.length) {
      for (const text of typed) { outbox.add(sessionKey, text, 'owner'); broadcastUserEcho(cs, text) }
      store.updateTabMetadata(projectId, tabId, { pendingQueue: [] })
      claudeBroadcast(cs, { type: 'system', subtype: 'queue-drained', text: `Delivering ${typed.length} queued message${typed.length !== 1 ? 's' : ''}…` })
    }

    const waiting = outbox.count(sessionKey)
    // default true — matches user expectation: interrupt clears the run, queued msgs fire next.
    if (!waiting || (interrupted && !forceFlush && store.getSetting('auto_flush_queue_on_interrupt') === '0')) return
    console.log(`[claude:queue] sessionKey=${sessionKey} ${waiting} queued message(s) for the next turn (interrupted=${interrupted}, force=${forceFlush})`)
    if (interrupted && !forceFlush) claudeBroadcast(cs, { type: 'system', subtype: 'info', text: `Resuming with ${waiting} queued message${waiting !== 1 ? 's' : ''}…` })
    pumpCliQueue(cs, sessionKey, cwd)
  }

  function newCliSession(cs, sessionKey) {
    cs.claudeSessionId = randomUUID()
    cs.turnCount = 0
    cs.explicitSessionId = false
    const [projectId, , tabId] = sessionKey.split(':')
    store.updateTabMetadata?.(projectId, tabId, { claudeSessionId: cs.claudeSessionId })
  }

  function spawnCliTurn(cs, turn, sessionKey, cwd) {
    // Read now, not when the turn was opened: includes what arrived during the login lookup.
    const batch = outbox.nextBatch(sessionKey)
    turn.ids = batch.ids

    if (cs.turnCount === 0) gcClaudeSessions().catch(() => {})
    // ── Three-layer session fallback ─────────────────────────────────────────
    // Layer 1: has history or was resumed before → --resume <sid>
    // Layer 2: first-turn with explicit stored sessionId → also --resume <sid>
    //          ("No conversation found" → next attempt runs with --continue,
    //          which picks the most recent jsonl in cwd)
    // Layer 3: truly new session, or --continue found nothing → --session-id <new-uuid>
    const continueRun = cs._cliContinueNext === true
    cs._cliContinueNext = false
    const resume = cs.turnCount > 0 || (cs.explicitSessionId && !cs.skipAutoResume)
    const sessionArg = continueRun ? '--continue' : `--${resume ? 'resume' : 'session-id'}=${cs.claudeSessionId}`
    cs.turnCount++
    turn.counted = true

    const claudeModel = cs.claudeModelOverride || store.getSetting('claude_model') || ''
    const claudeEffort = cs.claudeEffortOverride || store.getSetting('claude_effort') || ''
    const cacheTtl = store.getSetting('claude_cache_ttl') || ''
    const globalPerm = store.getSetting('global_permission') || 'full-auto'

    const launchArgs = ['--print', '--output-format=stream-json', '--verbose', '--include-partial-messages']
    if (globalPerm === 'auto-edits') {
      launchArgs.push('--permission-mode', 'acceptEdits')
    } else if (globalPerm === 'ask') {
      launchArgs.push('--permission-mode', 'default')
    } else {
      // full-auto (default)
      launchArgs.push('--dangerously-skip-permissions')
    }
    if (claudeModel) launchArgs.push('--model', claudeModel)
    if (claudeEffort) launchArgs.push('--effort', claudeEffort)
    if (cacheTtl === '1h') launchArgs.push('--betas', 'extended-cache-ttl-2025-04-11')
    if (cs.tabLabel) launchArgs.push('--name', cs.tabLabel)
    // 需求8: persona injection (CLI flag). Re-applied every turn so the persona
    // survives resume/reconnect. Empty prompt = no flag (no-op).
    if (cs.personaPrompt) launchArgs.push('--append-system-prompt', cs.personaPrompt)
    launchArgs.push(sessionArg)
    // The prompt goes in on fd 4, moved to stdin for claude alone. Not argv: one
    // argument over 128 KB makes spawn throw E2BIG. Not fd 0: the login shell's
    // profile could read from it first. (fd 3 is the login token.)
    const launchCmd = `exec ${claudeCliBin()} ${launchArgs.map(sq).join(' ')} <&4 4<&-`

    const launch = buildClaudeCliLaunch(cs, launchCmd)
    console.log(`[claude:spawn] sessionKey=${sessionKey} turn=${cs.turnCount} messages=${batch.ids.length} len=${batch.text.length} cfgDir=${cs.claudeConfigDir || '(default)'} env.CLAUDE_CONFIG_DIR=${launch.env.CLAUDE_CONFIG_DIR || '(unset)'} persona=${cs.persona || '(none)'} personaPromptLen=${(cs.personaPrompt || '').length} cmd=${launchCmd.slice(0, 200)}`)
    // spawnInDir: the turn's cwd is usually on the shared /jfs home; the chdir
    // must happen in the child, not inside uv_spawn on this event loop.
    // detached: its own process group, so a leftover of the previous turn cannot take it down.
    const proc = spawnInDir('bash', launch.args, {
      cwd,
      env: launch.env,
      stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'pipe'],
      detached: true,
    })
    turn.proc = proc
    cs.currentProc = proc
    proc._nanocodeInterrupted = false

    let lineBuffer = ''
    let sessionConflict = false
    let noConversation = false
    let sawResult = false
    let lastStderr = ''
    const begun = () => {
      if (turn.begun || turn.done) return
      turn.begun = true
      outbox.remove(sessionKey, turn.ids)
    }

    proc.on('error', (err) => failCliTurn(cs, turn, sessionKey, cwd, err.message))

    proc.stdout.on('data', (chunk) => {
      if (turn.done) return
      turn.lastOutputAt = mono()
      lineBuffer += chunk.toString('utf8')
      const lines = lineBuffer.split('\n')
      lineBuffer = lines.pop()
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        let event
        try { event = JSON.parse(trimmed) } catch { continue }
        // Hooks and init come before claude looks at the prompt, and an error
        // result can come without a turn: neither is an answer.
        const isInit = event?.type === 'system' && event.subtype === 'init'
        if (!turn.answered && event?.type !== 'system' && !(event?.type === 'result' && event.is_error)) {
          turn.answered = true
          cs._cliFailure = null
          cs._conflictRetries = 0
          turn.savedTimer = setTimeout(() => { if (!proc._nanocodeInterrupted) begun() }, SAVED_MS)
        }
        if (continueRun && isInit && event.session_id && event.session_id !== cs.claudeSessionId) {
          console.log(`[claude:continue-fallback] ${sessionKey}: updated sessionId ${cs.claudeSessionId} -> ${event.session_id}`)
          cs.claudeSessionId = event.session_id
          const [projectId, , tabId] = sessionKey.split(':')
          store.updateTabMetadata?.(projectId, tabId, { claudeSessionId: event.session_id })
        }
        if (event?.type === 'result') { sawResult = true; if (turn.answered) begun() }
        claudeBroadcast(cs, event)
      }
    })

    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim()
      if (!text || turn.done) return
      turn.lastOutputAt = mono()
      lastStderr = text.slice(-300)
      if (!sessionConflict && text.includes('is already in use')) {
        sessionConflict = true
        console.warn(`[claude:session-conflict] ${sessionKey}: session still locked, will retry`)
        return
      }
      // Detect resume failure: the claude session doesn't exist (purged or never written).
      if (!noConversation && /no conversation|no session|session not found/i.test(text)) {
        noConversation = true
        console.warn(`[claude:resume-miss] ${sessionKey}: session ${cs.claudeSessionId} not found, will fallback`)
        return
      }
      console.warn(`[claude:stderr] ${sessionKey}: ${text.slice(0, 120)}`)
      claudeBroadcast(cs, { type: 'system', subtype: 'stderr', text })
    })

    proc.on('exit', (code, signal) => {
      if (turn.done) return
      const interrupted = signal === 'SIGINT' || proc._nanocodeInterrupted === true
      if (turn.answered && !signal && !interrupted) begun() // ended by itself: everything is written
      if (turn.begun || interrupted) return finishCliTurn(cs, turn, sessionKey, cwd, { interrupted, sawResult, code })

      if (sessionConflict) {
        const attempt = (cs._conflictRetries || 0) + 1
        cs._conflictRetries = attempt
        if (attempt > 2) {
          console.warn(`[claude:session-conflict] ${sessionKey}: exhausted retries, abandoning locked session ${cs.claudeSessionId}`)
          cs._conflictRetries = 0
          turn.counted = false
          newCliSession(cs, sessionKey)
        }
        return failCliTurn(cs, turn, sessionKey, cwd, `session is already in use (attempt ${attempt})`)
      }

      if (noConversation && code !== 0) {
        closeCliTurn(cs, turn)
        cs.turnCount--  // undo the increment so retry uses the same turn slot
        cs.explicitSessionId = false  // clear so next retry doesn't loop
        let text
        if (continueRun) {
          newCliSession(cs, sessionKey)
          text = '[--continue also failed — starting fresh new session]'
        } else if (store.getSetting('claude_session_fallback') === 'strict') {
          newCliSession(cs, sessionKey)
          text = '[Session not found — starting new session (fallback=strict)]'
        } else {
          cs._cliContinueNext = true
          text = '[Session not found — falling back to --continue to pick up most recent context]'
        }
        console.warn(`[claude:continue-fallback] ${sessionKey}: ${text}`)
        claudeBroadcast(cs, { type: 'system', subtype: 'continue_fallback', text })
        return pumpCliQueue(cs, sessionKey, cwd)
      }

      failCliTurn(cs, turn, sessionKey, cwd, `claude exited before starting (${signal || `code ${code}`})${lastStderr ? `: ${lastStderr}` : ''}`)
    })

    // A process that dies early closes its end; its exit is what gets reported.
    proc.stdio[4]?.on('error', () => {})
    proc.stdio[4]?.end(batch.text)

    logClaudeAuth('[claude:auth]', sessionKey, launch.auth)
    trackClaudeMainProcess(sessionKey, proc)
    // Bookkeeping for ops; the turn is running, a failed write must not undo it.
    try { recordTabAuthMode(store, sessionKey, launch.auth) } catch (err) { console.error(`[claude:auth] ${sessionKey}: tab metadata not written: ${err?.message || err}`) }
  }

  // The watchdog: "busy" must mean a process is working. Every second, each busy
  // CLI tab whose process is gone (or was killed and will not go) for the limit
  // is freed; a turn that never began is sent again.
  function checkCliTurns() {
    for (const [sessionKey, cs] of claudeSessions) {
      const turn = cs._cliTurn && !cs._cliTurn.done ? cs._cliTurn : null
      if (cs.busy && (turn || cs.claudeDriver === 'cli')) {
        const now = mono()
        const proc = turn?.proc
        const gone = proc ? processGone(proc.pid) : true
        cs._goneSince = gone ? cs._goneSince ?? now : null
        const goneMs = gone ? now - cs._goneSince : 0
        const killedMs = turn?.killedAt != null ? now - turn.killedAt : 0
        if (goneMs >= (proc ? GONE_MS : NO_PROC_MS) || killedMs >= GONE_MS) {
          cs._goneSince = null
          const what = `busy with no working process (pid ${proc?.pid || 'none'}, gone ${Math.round(goneMs)}ms${killedMs ? `, killed ${Math.round(killedMs)}ms ago` : ''}, begun=${!!turn?.begun})`
          console.error(`[claude:watchdog] ${sessionKey}: ${what} — releasing, ${outbox.count(sessionKey)} message(s) waiting`)
          if (!turn) {
            closeCliTurn(cs, {})
            claudeBroadcast(cs, { type: 'result', subtype: 'error_during_execution' })
            pumpCliQueue(cs, sessionKey, cs.cwd)
          } else if (turn.begun || proc?._nanocodeInterrupted) {
            finishCliTurn(cs, turn, sessionKey, cs.cwd, { interrupted: proc._nanocodeInterrupted === true, sawResult: false, code: null })
          } else {
            failCliTurn(cs, turn, sessionKey, cs.cwd, what)
          }
        }
      } else {
        cs._goneSince = null
      }
      sendTurnHealth(cs, sessionKey)
    }
  }
  const cliWatchdog = setInterval(() => {
    checkCliTurns()
    for (const [sessionKey, cs] of codexSessions) if (cs.busy) codexSdkDriver.check(cs, sessionKey)
  }, 1000)
  cliWatchdog.unref()

  // What GET /api/sessions and the page show next to "busy".
  function turnHealth(cs, sessionKey) {
    const turn = cs._cliTurn && !cs._cliTurn.done ? cs._cliTurn : null
    const pid = turn ? turn.proc?.pid ?? null : cs.currentProc?.pid ?? null
    const inTurn = turn && !turn.begun ? turn.ids.length : 0
    const age = (ms) => (ms == null ? null : Math.round(ms / 1000))
    return {
      pid,
      // null = this driver has no process of its own to look at (sdk / tmux)
      procAlive: turn || cs.claudeDriver === 'cli' ? !!pid && !processGone(pid) : null,
      lastOutputAgeSec: age(turn?.lastOutputAt != null ? mono() - turn.lastOutputAt : null),
      queued: outbox.count(sessionKey) - inTurn + (cs.queue?.length || 0),
      oldestQueuedSec: age(outbox.oldestWaitMs(sessionKey, inTurn ? turn.ids : [])),
      startError: cs._cliFailure ?? null,
    }
  }

  function sendTurnHealth(cs, sessionKey) {
    if (!cs.clients.size) return
    const health = { busy: !!cs.busy, ...turnHealth(cs, sessionKey) }
    const shown = health.busy || health.queued > 0 || !!health.startError
    if (!shown && !cs._healthShown) return // idle: one last message to hide the line, then quiet
    cs._healthShown = shown
    const msg = JSON.stringify({ type: 'turn-health', ...health })
    for (const client of cs.clients) if (client.readyState === 1) try { client.send(msg) } catch {}
  }

  // Messages left over from before (a restart, a crash): run them once the session is ours.
  function deliverLeftovers(cs) {
    if (cs.readOnly || cs.busy || !outbox.count(cs.sessionKey) || getClaudeDriver() !== 'cli') return
    console.log(`[claude:outbox] ${cs.sessionKey}: ${outbox.count(cs.sessionKey)} message(s) from before, delivering`)
    cs.claudeDriver = 'cli'
    pumpCliQueue(cs, cs.sessionKey, cs.cwd)
  }

  // Server start: tabs with waiting messages come back without a browser.
  function recoverOutbox() {
    for (const key of outbox.keys()) {
      const [projectId, , tabId] = key.split(':')
      const project = store.getProject(projectId)
      if (!project || store.getTab(projectId, tabId)?.type !== 'claude') {
        console.error(`[claude:outbox] ${key}: tab no longer exists, ${outbox.count(key)} message(s) stay on disk`)
        continue
      }
      ensureClaudeSession({ projectId, tabId, project }).catch((err) => console.error(`[claude:outbox] ${key}: cannot reopen: ${err?.message || err}`))
    }
  }

  // The same for codex seats.
  function recoverCodexQueues() {
    for (const key of codexQueues.keys()) {
      const cs = _openProfiledCodexSession(key)
      if (!cs) { console.error(`[codex:queue] ${key}: tab no longer exists, its messages stay on disk`); continue }
      const text = cs.queue.splice(0).join('\n\n')
      codexQueues.save(key, [])
      console.log(`[codex:queue] ${key}: sending what waited before the restart`)
      dispatchCodexTurn(cs, text, key, cs.cwd)
    }
  }

  // origin: who the message is from (turn-outbox.js); only the CLI driver orders by it.
  dispatchClaudeTurn = (cs, userText, sessionKey, cwd, origin = messageOrigin(userText)) => {
    const driver = getClaudeDriver()
    if (driver === 'tmux') {
      if (tmuxDriver.isAvailable()) {
        cs.claudeDriver = 'tmux'
        return tmuxDriver.run(cs, userText, sessionKey, cwd).catch((err) => {
          console.error(`[claude:tmux] ${sessionKey} failed, falling back to SDK:`, err?.message || err)
          cs.claudeDriver = 'sdk'
          // ── WEDGE FIX ──────────────────────────────────────────────────────
          // runTmuxTurn sets cs.busy=true and turnCount++ BEFORE its try/finally,
          // but the failure that lands here (ensureConnected / tmux new-session)
          // throws outside that try — so the finally that clears busy never runs.
          // Without this reset the SDK fallback below sees cs.busy===true and
          // QUEUES the message ("Message queued: position 1") into a dead session
          // that never drains, while cs.currentProc stays null. That is the exact
          // wedge: every message queues (busy stuck true) and /interrupt returns
          // "not busy" (currentProc null) — the user can neither send nor stop.
          // Reset the leaked bookkeeping so the fallback actually RUNS this turn.
          cs.busy = false
          cs.currentProc = null
          if (cs.turnCount > 0) cs.turnCount -= 1
          return sdkDriver.runSdkTurn(cs, userText, sessionKey, cwd)
        })
      }
      console.warn(`[claude:driver] ${sessionKey}: tmux requested but unavailable, falling back to SDK`)
    }
    cs.claudeDriver = driver === 'tmux' ? 'sdk' : driver
    if (cs.claudeDriver === 'sdk') {
      return sdkDriver.runSdkTurn(cs, userText, sessionKey, cwd)
    }
    return acceptCliMessage(cs, userText, sessionKey, cwd, origin)
  }

  dispatchCodexTurn = (cs, userText, sessionKey, cwd) => (
    codexSdkDriver.runCodexTurn(cs, userText, sessionKey, cwd)
  )

  // External inject: write a user message into an ACTIVE claude session's input
  // channel — the server-side equivalent of the WS 'claude-input' message. Used
  // by POST /api/sessions/:id/inject (localhost-only) so an external crontab
  // watchdog can wake a stuck/idle secretary session (nanocode --watch restarts
  // kill all internal listeners, so an HTTP inject is the only reliable external
  // wake path). Reuses the EXACT same dispatch path as a real user message —
  // broadcast the user-echo event, then dispatchClaudeTurn — so there is no
  // separate code path and no task special-case (red line).
  //
  // sendNow mirrors the "立刻发送" WS path: when true AND the session is mid-turn,
  // atomically interrupt+flush so the injected message lands immediately (force,
  // but the SDK remaps force to q.interrupt() — never kills the process or
  // sub-agents, red line). When false (default), a busy session queues the
  // message behind the running turn like a normal typed message. A watchdog
  // firing on a stuck secretary should pass sendNow=true.
  //
  // isUser (default true): a user-initiated message (UI / explicit HTTP inject)
  // triggers an auto-steal when this server is read-only — the user's intent
  // overrides the current holder, which degrades via its lock-watch. A
  // non-user message (waker / secretary briefing, isUser=false) must NOT
  // steal: it stays read-only and returns { readOnly: true } so the caller
  // can route the wake to the host instead.
  async function injectClaudeMessage(sessionKey, text, { sendNow = false, isUser = true } = {}) {
    const cs = claudeSessions.get(sessionKey)
    if (!cs) return { ok: false, error: 'session not found' }
    if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'empty text' }
    // ── Session singleton lock: a read-only server must not spawn a consumer ──
    // The WS 'claude-input' path blocks read-only input (see attachClaudeSession),
    // but the HTTP inject path (POST /api/sessions/:id/inject, used by the crontab
    // watchdog / secretary-wake) is a SEPARATE entry point. Without this guard a
    // server that lost the lock would still spawn a second Claude consumer via
    // inject — exactly the "two secretaries" conflict the lock is meant to stop.
    if (cs.readOnly) {
      // Non-user messages (waker/secretary briefings): stay read-only, do NOT steal.
      if (!isUser) {
        const holderPort = cs.lockHolder?.port
        console.warn(
          `[claude:lock] ${sessionKey}: inject blocked — session ${cs.claudeSessionId} ` +
          `is hosted by :${holderPort} (read-only mode, non-user message).`
        )
        return {
          ok: false,
          error: `read-only: session hosted by :${holderPort}`,
          readOnly: true,
          lockHolderPort: holderPort,
        }
      }
      // User message: auto-steal the lock. The old holder detects the steal
      // via its lock-watch and gracefully degrades (interrupt + teardown).
      if (!(await _stealLockForUserMessage(cs))) {
        const holderPort = cs.lockHolder?.port
        console.warn(
          `[claude:lock] ${sessionKey}: steal failed — session ${cs.claudeSessionId} ` +
          `stays hosted by :${holderPort} (read-only mode).`
        )
        return {
          ok: false,
          error: `read-only: could not steal lock from :${holderPort}`,
          readOnly: true,
          lockHolderPort: holderPort,
        }
      }
    }
    const userEvent = {
      type: 'user',
      uuid: randomUUID(),
      replay_id: buildUserReplayId(text, cs._replayUserTextCounts),
      message: { role: 'user', content: [{ type: 'text', text }] },
      _nonce: null,
    }
    claudeBroadcast(cs, userEvent)
    const wasBusy = sendNow === true && cs.busy && !!cs.currentProc
    dispatchClaudeTurn(cs, text, sessionKey, cs.cwd)
    if (wasBusy) {
      try {
        Promise.resolve(_interruptRunningClaudeTurn(cs, { force: true, andFlush: true })).catch((err) => {
          console.error(`[claude:inject] ${sessionKey}: atomic interrupt failed:`, err?.message || err)
        })
      } catch (err) {
        console.error(`[claude:inject] ${sessionKey}: atomic interrupt failed:`, err?.message || err)
      }
    }
    return {
      ok: true,
      sessionKey,
      type: 'claude',
      claudeSessionId: cs.claudeSessionId || null,
      busy: !!cs.busy,
      dispatched: true,
    }
  }

  // External inject for CODEX sessions — the codex counterpart of
  // injectClaudeMessage. POST /api/sessions/:id/inject routes here when the
  // sessionKey names a codex tab (`${projectId}:codex:${tabId}`). Reuses the
  // EXACT same dispatch path as a real user message (echo `› text` to scrollback,
  // then dispatchCodexTurn) so there is no separate code path. sendNow mirrors the
  // "立刻发送" WS path: busy → enqueue + interrupt + _forceFlushQueue (the queued
  // message flushes as the next turn now that the codex driver flushes on
  // interrupt); idle → the message dispatches and runs immediately.
  function injectCodexMessage(sessionKey, text, { sendNow = false } = {}) {
    const cs = codexSessions.get(sessionKey) || _openProfiledCodexSession(sessionKey)
    if (!cs) return { ok: false, error: 'session not found' }
    if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'empty text' }
    const trimmed = text.trim()
    appendCodexScrollback(cs, `› ${trimmed}\n`)
    const wasBusy = sendNow === true && cs.busy && !!cs.currentProc
    dispatchCodexTurn(cs, trimmed, sessionKey, cs.cwd)
    if (wasBusy) {
      try {
        cs._forceFlushQueue = true
        cs.currentProc._nanocodeInterrupted = true
        cs.currentProc.kill('SIGINT')
      } catch (err) {
        console.error(`[codex:inject] ${sessionKey}: atomic interrupt failed:`, err?.message || err)
      }
    }
    return {
      ok: true,
      sessionKey,
      type: 'codex',
      codexThreadId: cs.codexThreadId || null,
      busy: !!cs.busy,
      dispatched: true,
    }
  }

  // "/new" for a codex tab — start a fresh thread. Clears the in-memory thread
  // id + transcript and the persisted tab metadata so the next turn calls
  // startThread() (new conversation, no prior context) instead of resumeThread().
  // Best used when idle: a turn in flight will restore its own thread id in its
  // finally (lastThreadId), so /new mid-turn only takes effect after it ends.
  function resetCodexThread(projectId, tabId) {
    const sessionKey = codexSessionKeyFor(projectId, tabId)
    const cs = codexSessions.get(sessionKey)
    if (cs) {
      cs.codexThreadId = null
      cs.scrollback = ''
      cs.eventHistory = []
      cs._hydratedFromRollout = false
    }
    try { store.updateTabMetadata?.(projectId, tabId, { codexThreadId: null }) } catch {}
    return { ok: true, sessionKey, type: 'codex', reset: true }
  }

  // Continue a team tab's conversation on another ChatGPT team. The session
  // counts as busy while its thread is copied, so a message sent meanwhile waits
  // in the queue and runs on the new team.
  async function switchCodexTeam(projectId, tabId, teamId) {
    const project = store.getProject(projectId)
    const tab = project && store.getTab(projectId, tabId)
    if (!tab || tab.type !== 'codex') throw new TeamError(404, '没有这个 Codex 标签')
    if (!isTeamProfile(tab.codexProfile)) throw new TeamError(409, '这个标签不是用 ChatGPT 团队开的，不能换团队')
    const codexProfile = `${TEAM_PREFIX}${teamId}`
    const { codexHome } = resolveCodexProfile(store, codexProfile)
    const cs = _getOrCreateCodexSession(projectId, tabId, project)
    if (cs.codexProfile === codexProfile) return tab
    if (cs.busy) throw new TeamError(409, '它正在回答，等这句说完，或者先点停止，再换团队')
    return codexSdkDriver.occupy(cs, cs.sessionKey, async (live) => {
      const codexThreadId = cs.codexThreadId ? await carryThread({ codexHome, threadId: cs.codexThreadId }) : null
      if (!live()) throw new TeamError(409, '中途被打断了，团队没换')
      const updated = store.updateTabMetadata(projectId, tabId, { codexProfile, codexThreadId })
      Object.assign(cs, { codexProfile, codexThreadId, codexRateLimits: null })
      return updated
    })
  }

  // Build the in-memory claude session state for a tab that has none yet and
  // register it in claudeSessions (+ in-process ownership claim). Synchronous on
  // purpose: two callers for the same tab (a WS attach and a headless
  // ensureClaudeSession) can never both create a cs. Shared by attachClaudeSession
  // and ensureClaudeSession — one implementation of "start a claude session".
  //
  // The disk recovery below (jsonl resolve + tail read + persona file) is async:
  // the jsonl lives under the shared /jfs home and a synchronous read here froze
  // the whole server on every WS attach while /jfs stalled (REPORT_nanolock_0730.md).
  // _creatingClaudeSessions keeps the "only one cs per tab" guarantee across
  // that await: a second caller for the same tab awaits the first one's cs.
  const _creatingClaudeSessions = new Map() // sessionKey -> Promise<cs>
  function _getOrCreateClaudeSessionState(projectId, tabId, project) {
    const sessionKey = sessionKeyFor(projectId, tabId)
    const live = claudeSessions.get(sessionKey)
    if (live) return Promise.resolve(live)
    let pending = _creatingClaudeSessions.get(sessionKey)
    if (!pending) {
      pending = _createClaudeSessionState(projectId, tabId, project)
        .finally(() => _creatingClaudeSessions.delete(sessionKey))
      _creatingClaudeSessions.set(sessionKey, pending)
    }
    return pending
  }

  async function _createClaudeSessionState(projectId, tabId, project) {
    const sessionKey = sessionKeyFor(projectId, tabId)
    let cs
    const tab = store.getTab ? store.getTab(projectId, tabId) : null
    // Track whether the sessionId came from store metadata (user-chosen, explicit)
    // vs was generated fresh because the tab had no stored session (implicit/new tab).
    const storedSessionId = tab?.claudeSessionId || null
    // createTab pre-assigns a random claudeSessionId with claudeSessionStarted=false
    // (store.js createTab): that UUID has no conversation behind it yet, so it must
    // NOT count as user-chosen. Treating it as explicit made every fresh tab
    // --resume a nonexistent session ("No conversation found") on its first turn.
    // Tabs persisted before the flag existed lack claudeSessionStarted entirely
    // (undefined !== false), so they keep the resume behaviour; tabs with real
    // history are also covered by the disk recovery path below (diskRecovered).
    const explicitSessionId = storedSessionId !== null && tab?.claudeSessionStarted !== false
    let claudeSessionId = storedSessionId || randomUUID()

    const mainSessionId = process.env.CLAUDE_CODE_SESSION_ID
    let _activeSessionOverride = false
    if (mainSessionId && claudeSessionId === mainSessionId && !explicitSessionId) {
      // Only apply the active-session guard when the sessionId was NOT explicitly
      // chosen by the user (i.e., it came from a newest-jsonl fallback on an
      // implicit/new tab). Without this guard, an implicit tab would silently
      // --resume the running main nanocode session, causing lock conflicts.
      //
      // When the sessionId IS explicit (user picked it via Recent Agents or it
      // was persisted in store metadata), we trust the user's intent and let
      // them resume — even if it's the currently active session. The history
      // endpoint already skips the guard for explicit sessionIds (commit 0117376).
      console.warn(
        `[claude:session] Tab ${tabId} implicit sessionId collides with the running ` +
        `main session (${mainSessionId}). Generating a fresh UUID to avoid conflict.`
      )
      claudeSessionId = randomUUID()
      _activeSessionOverride = true
      // NOTE: do NOT call store.updateTabMetadata here. Persisting the fresh UUID
      // would break subsequent history fetches: the history endpoint reads the stored
      // claudeSessionId to find the jsonl, so if we overwrite it with the fresh UUID
      // (which has no jsonl) the tab loses its history display after the next reconnect.
      // The fresh UUID only needs to live in-memory (cs.claudeSessionId) for routing
      // new turns. The stored sessionId stays as the original (e.g. 987c2f1c) so the
      // history endpoint can always find the correct jsonl file.
    }

    // ── Cross-instance session auto-recovery ──────────────────────────────────
    // Block-mode history replay already reads Claude's jsonl from disk, but the
    // server-side cs.history used to fall back to pure memory. After a server
    // restart (or any time the in-memory cs is gone) the first WS attach would
    // create an empty cs and start a brand new session, even though the directory
    // still contained the persisted conversation. Hydrate cs.history directly
    // from the same directory-resolved jsonl source so the backend never relies
    // solely on in-memory history across instances.
    let recoveredEvents = []
    let recoveredFallback = false
    let recoveredSkipped = false
    if (!_activeSessionOverride && tab) {
      try {
        const resolution = await resolveSessionJsonlAsync({ store, home, project, tab })
        if (resolution.resolvedPath) {
          claudeSessionId = resolution.resolvedSessionId
          recoveredEvents = await parseJsonlHistoryTailAsync(resolution.resolvedPath)
          recoveredFallback = resolution.fallback
          if (resolution.fallback && resolution.resolvedSessionId !== storedSessionId) {
            if (store.updateTabMetadata) {
              store.updateTabMetadata(projectId, tabId, { claudeSessionId: resolution.resolvedSessionId })
            }
            console.log(
              `[claude:session] Tab ${tabId} auto-recovered fallback session ${resolution.resolvedSessionId} from ${resolution.resolvedPath}`
            )
          }
        } else if (resolution.skipped) {
          claudeSessionId = resolution.resolvedSessionId
          recoveredSkipped = true
          if (store.updateTabMetadata) {
            store.updateTabMetadata(projectId, tabId, { claudeSessionId: resolution.resolvedSessionId })
          }
          console.log(
            `[claude:session] Tab ${tabId} active-session guard skipped auto-recovery, assigned fresh ${resolution.resolvedSessionId}`
          )
        }
      } catch (err) {
        // Best-effort recovery: never let a failed disk read block attach.
        console.warn(`[claude:session] Tab ${tabId} auto-recovery failed: ${err?.message}`)
      }
    }

    const personaPrompt = tab?.persona ? framePersonaPrompt(await resolvePersonaPrompt(home, tab.persona)) : ''
    const seed = replaySeeds.get(sessionKey)
    // Prefer the seed built from recovered disk events over the stale
    // in-memory replaySeeds, so cross-instance recovery sets turnCount=1.
    const liveSeed = recoveredEvents.length > 0
      ? buildReplaySeed(recoveredEvents)
      : seed
    // If history was loaded from jsonl (hasHistory=true), treat the first user
    // turn as a resume rather than a new session start. This makes runClaudeTurn
    // use `--resume <sessionId>` instead of `--session-id <sessionId>` so
    // Claude continues the existing conversation context.
    //
    // Exception: if the active-session guard just assigned a fresh UUID (the tab
    // was pointing at the currently running nanocode session via an implicit
    // fallback), do NOT inherit hasHistory=true — the fresh UUID has no prior
    // history so --resume would fail. Start fresh with turnCount=0.
    //
    // Explicit sessionId path: skip _activeSessionOverride entirely (it won't
    // be set for explicit sessions), so hasHistory wins and turnCount starts at 1.
    const initialTurnCount = (!_activeSessionOverride && !recoveredSkipped && liveSeed?.hasHistory) ? 1 : 0
    // explicitSessionId=true means the first user turn should use --resume instead of
    // --session-id. This is true when the sessionId came from store metadata (the user
    // explicitly chose a prior session) and also when we successfully auto-recovered
    // history from disk — in both cases we want Claude to continue the existing
    // conversation rather than start a new one. The flag is consumed by the fallback
    // paths, which clear it when --resume fails so the retry does not loop.
    const diskRecovered = recoveredEvents.length > 0 && !_activeSessionOverride && !recoveredSkipped
    const resolvedExplicit = explicitSessionId && claudeSessionId === storedSessionId && !_activeSessionOverride && !recoveredSkipped
    cs = {
      sessionKey,
      claudeSessionId,
      clients: new Set(),
      history: recoveredEvents.slice(-500),
      busy: false,
      turnCount: initialTurnCount,
      // Carries the "try --resume on first turn" flag (store-chosen or recovered from disk).
      // Reset to false by fallback paths once --resume has been attempted.
      explicitSessionId: resolvedExplicit || diskRecovered,
      // 需求3: tab opened via "开启新对话" — forces a truly-new --session-id first
      // turn (Layer 3) instead of --resume on the not-yet-existing jsonl.
      skipAutoResume: !!tab?.skipAutoResume,
      // 需求5: cross-team resume stores the session's owning team (CLAUDE_CONFIG_DIR)
      // on the tab; carry it on cs so buildClaudeCliLaunch spawns claude under that
      // team. cwd follows the session's original cwd (tab.claudeSessionCwd) so
      // claude --resume finds the jsonl in the matching project-slug dir and keeps
      // the conversation's file context — falling back to the project cwd.
      claudeConfigDir: tab?.claudeConfigDir || null,
      // team-failover opt-in (secretary sessions only; default off; inherited by
      // child tabs). When true, a 429 triggers switch-team + copy transcript +
      // resume on the other org's quota. See terminal/team-failover.js.
      allowTeamFailover: !!tab?.allowTeamFailover,
      // Per-tab model/effort override (root fix for cross-tab /model sync): the
      // user's /model choice is persisted on the tab (modelOverride/effortOverride)
      // — NOT the global setting — so sibling claude tabs keep their own model.
      // Drivers read cs.claudeModelOverride || global setting; null/'' falls back
      // to the global default (the settings page still controls the default).
      claudeModelOverride: tab?.modelOverride || null,
      claudeEffortOverride: tab?.effortOverride || null,
      cwd: (tab?.claudeSessionCwd && typeof tab.claudeSessionCwd === 'string' && tab.claudeSessionCwd.trim()) ? tab.claudeSessionCwd.trim() : project.cwd,
      currentProc: null,
      tabLabel: tab?.label || '',
      // 需求8: persona chosen at new-session creation. Resolved to its
      // instruction text once at attach, FRAMED so it can override a strong
      // CLAUDE.md personality (e.g. catgirl), and carried on cs so every driver
      // injects it via --append-system-prompt / appendSystemPrompt each turn
      // (keeps the persona active across reconnects/resumes).
      persona: tab?.persona || null,
      personaPrompt,
      queue: [],
      pendingUserDialogs: new Map(),
      _replayUserTextCounts: liveSeed?.userTextCounts || seed?.userTextCounts || new Map(),
    }
    replaySeeds.delete(sessionKey)
    claudeSessions.set(sessionKey, cs)
    // ── In-process ownership claim (cross-project twin guard) ────────────
    // For a NEW cs, claim ownership of its claudeSessionId. If another tab
    // in this process already owns this session (cross-project resume), the
    // old host is demoted to read-only and this cs takes over. This runs
    // BEFORE the file lock below so the in-process owner is authoritative.
    claimClaudeSessionOwnership(cs, sessionKey, projectId, tabId, tab?.label || '')
    return cs
  }

  // Session singleton lock acquire for a cs that does not hold it yet (shared by
  // attachClaudeSession and ensureClaudeSession).
  async function _acquireHostLock(cs) {
    if (cs._lockHeld) return
    const sessionKey = cs.sessionKey
    const lockOpts = { pid: process.pid, port }
    const lockSid = cs.claudeSessionId
    // Bounded: on a stalled lock dir the attach must still finish (history,
    // busy-state, client registration) — see boundLockOp in session-lock.js.
    const bounded = await boundLockOp(acquireSessionLock(lockSid, lockOpts, home), LOCK_OP_TIMEOUT)
    const result = bounded.value
    if (bounded.timedOut) {
      cs.readOnly = true
      cs.lockHolder = null
      cs._lockPending = true
      console.warn(
        `[claude:lock] ${sessionKey}: acquire for session ${lockSid} still pending after ` +
        `${LOCK_OP_TIMEOUT}ms (lock dir slow?) — attaching read-only; will promote if it lands`
      )
      _settleLateLock(cs, lockSid, bounded.late, 'acquire')
    } else if (result.acquired) {
      cs._lockHeld = true
      cs._lockSessionId = cs.claudeSessionId
      if (cs.readOnly) {
        cs.readOnly = false
        cs.lockHolder = null
        cs._justPromoted = true
        console.log(`[claude:lock] ${sessionKey}: promoted to host for session ${cs.claudeSessionId}`)
      }
      // Start watching for steals so a user message on another server
      // triggers our graceful degradation (interrupt + teardown).
      _startLockWatch(cs)
    } else {
      cs.readOnly = true
      cs.lockHolder = result.holder
      cs._lockHeld = false
      console.warn(
        `[claude:lock] ${sessionKey}: session ${cs.claudeSessionId} is hosted by ` +
        `:${result.holder?.port} (pid ${result.holder?.pid}). Read-only mode.`
      )
    }
  }

  // Headless session start: the same state + lock steps a WS attach
  // runs, without a browser. After a server restart a tab only re-entered
  // claudeSessions (= GET /api/sessions, the table POST /api/sessions/:id/inject
  // routes on) when a browser websocket attached; this lets the restart guard and
  // the new-secretary script bring a tab back from the server side. No client is
  // registered, so nothing is released on close; a later browser attach finds the
  // cs and joins it exactly like a reload does today.
  async function ensureClaudeSession({ projectId, tabId, project }) {
    if (!claudeUsesStreamJson()) return { ok: false, error: "renderMode=terminal: claude tabs run as raw PTY" }
    const sessionKey = sessionKeyFor(projectId, tabId)
    let cs = claudeSessions.get(sessionKey)
    const created = !cs
    if (!cs) cs = await _getOrCreateClaudeSessionState(projectId, tabId, project)
    await _acquireHostLock(cs)
    deliverLeftovers(cs)
    console.log(`[claude:ensure] ${sessionKey}: ${created ? "created" : "already live"} session=${cs.claudeSessionId} readOnly=${!!cs.readOnly}`)
    return {
      ok: true,
      created,
      sessionKey,
      claudeSessionId: cs.claudeSessionId || null,
      readOnly: !!cs.readOnly,
      lockHolderPort: cs.lockHolder?.port ?? null,
    }
  }

  // Whether a claude tab is served by the stream-json bridge (attachClaudeSession)
  // or a raw PTY. Server default MUST match the client default (state.js: 'block').
  function claudeUsesStreamJson() {
    return (store.getSetting('renderMode') || 'block') !== 'terminal'
  }

  async function attachClaudeSession(ws, { projectId, tabId, project }) {
    const sessionKey = sessionKeyFor(projectId, tabId)
    let cs = claudeSessions.get(sessionKey)

    // ── Register WS listeners FIRST, synchronously, before any `await` below ──
    // The session-lock acquire further down is async now (fs/promises on
    // /jfs can genuinely take time — that is the whole point of this patch).
    // A fast client that sends 'claude-input' or disconnects right after
    // 'attach' used to be safe only because the old synchronous handler body
    // ran start-to-finish — including the real `ws.on('message', onMsg)` call
    // — inside the SAME tick as the 'attach' message, before the event loop
    // could deliver any other event. Now that the lock-acquire is awaited,
    // the real handlers (defined later, after that await, as `onMsg` /
    // `_onCloseReal`) aren't even ASSIGNED yet when a same-tick 'close' can
    // arrive (reproduced with the synchronous-emit MockWs in
    // claude-session-cross-project-twin.test.js; plausible for a real
    // low-latency client too). A plain forward-if-ready shim still drops that
    // event — "ready" flips true strictly after the event already fired. So:
    // queue events that arrive before the real handlers are wired up, and
    // replay them (in order) the moment `_wsReady` flips true. No event since
    // 'attach' can be lost, and queued-then-replayed is observably the same
    // as "processed a little later" — never "never processed".
    let _onMsgReal = null
    let _onCloseReal = null
    let _wsReady = false
    const _pendingWsEvents = []
    function _runMsg(raw) {
      // onMsg is async; a rejection from an EventEmitter listener is never
      // caught by the emitter itself, so catch it here explicitly.
      Promise.resolve(_onMsgReal(raw)).catch((err) => {
        console.error(`[claude:ws-message] ${sessionKey}: message handler failed: ${err?.message || err}`)
      })
    }
    const _onMsgEarly = (raw) => {
      if (_wsReady) _runMsg(raw)
      else _pendingWsEvents.push(['message', raw])
    }
    const _onCloseEarly = () => {
      if (_wsReady) _onCloseReal()
      else _pendingWsEvents.push(['close', undefined])
    }
    ws.on('message', _onMsgEarly)
    ws.on('close', _onCloseEarly)

    if (!cs) cs = await _getOrCreateClaudeSessionState(projectId, tabId, project)

    // ── Session singleton lock ──────────────────────────────────────────────
    // Prevent two nanocode servers from simultaneously owning the same Claude
    // conversation. The first to acquire the lock becomes the host; the other
    // enters read-only follow mode (can see output, cannot send input).
    // The lock is released when the last client on this server disconnects,
    // so a read-only server can promote on its next attach.
    await _acquireHostLock(cs)

    for (const event of cs.history) {
      if (ws.readyState === 1) {
        try { ws.send(JSON.stringify({ type: 'claude-event', event })) } catch {}
      }
    }

    // Send the authoritative busy state so newly-attached (or re-attached) clients
    // can correct their local thinking-state flag. Without this, a client that
    // reconnects after a turn completed while it was offline has no way to learn
    // that the session is idle — its isClaudeThinking stays stuck at true and the
    // input box is permanently locked (the "desktop can't send" bug).
    if (ws.readyState === 1) {
      try { ws.send(JSON.stringify({ type: 'busy-state', busy: !!cs.busy })) } catch {}
    }

    // Read-only banner: if another server or tab owns this session, tell the
    // client. Two cases: cross-process (lockHolder port) and in-process
    // displacement (_displacedBy — another tab in this process took ownership).
    if (cs.readOnly && ws.readyState === 1) {
      let bannerEvent
      if (cs._displacedBy) {
        bannerEvent = {
          type: 'system',
          subtype: 'info',
          text: `会话已迁移到「${cs._displacedBy.tabLabel || '新 tab'}」，本 tab 转为只读模式`,
          _readonly: true,
          _displacedTo: cs._displacedBy,
        }
      } else if (cs._lockPending) {
        bannerEvent = {
          type: 'system',
          subtype: 'info',
          text: '会话锁目录响应慢，暂为只读；拿到锁后自动恢复可编辑',
          _readonly: true,
        }
      } else {
        const holderPort = cs.lockHolder?.port
        bannerEvent = {
          type: 'system',
          subtype: 'info',
          text: `会话由 :${holderPort} 托管（只读模式）`,
          _readonly: true,
          _lockHolderPort: holderPort,
        }
      }
      try { ws.send(JSON.stringify({ type: 'claude-event', event: bannerEvent })) } catch {}
    }

    cs.clients.add(ws)
    deliverLeftovers(cs)

    // If we just promoted from read-only to host, tell all clients to clear
    // the read-only banner. (Not pushed to history — ephemeral UI state.)
    if (cs._justPromoted) {
      cs._justPromoted = false
      const promoteEvent = {
        type: 'system',
        subtype: 'info',
        text: '会话已恢复为可编辑模式',
        _readonly: false,
      }
      const promoteMsg = JSON.stringify({ type: 'claude-event', event: promoteEvent })
      for (const client of cs.clients) {
        if (client.readyState === 1) try { client.send(promoteMsg) } catch {}
      }
    }

    const onMsg = async (raw) => {
      let msg
      try { msg = JSON.parse(raw) } catch { return }
      if (msg.type === 'claude-dialog-response' && typeof msg.dialogId === 'string') {
        const dialog = cs.pendingUserDialogs?.get(msg.dialogId)
        if (!dialog) return
        const response = {
          behavior: msg.behavior || 'completed',
          result: msg.result || null,
        }
        let accepted = false
        try {
          accepted = dialog.finish(response) !== false
        } catch (err) {
          console.warn(`[claude:dialog] failed to resolve dialog ${msg.dialogId}: ${err?.message}`)
          return
        }
        if (accepted) {
          cs.pendingUserDialogs.delete(msg.dialogId)
          claudeBroadcast(cs, {
            type: 'system',
            subtype: 'ask_user_question_answered',
            dialog_id: msg.dialogId,
            result: msg.result || null,
          })
        }
        return
      }
      if (msg.type === 'claude-input' && typeof msg.text === 'string' && msg.text.trim()) {
        // ── Read-only mode: steal the lock for user input, or block ────────────
        // A WS 'claude-input' is always a user message (the UI path). When
        // read-only, auto-steal the lock so the user can take over the session
        // without manually reconnecting to the host. If the steal fails (rare
        // filesystem error), fall back to the read-only block banner.
        if (cs.readOnly) {
          if (!(await _stealLockForUserMessage(cs))) {
            try { ws.send(JSON.stringify({ type: 'claude-event', event: { type: 'result', subtype: 'success' } })) } catch {}
            try {
              ws.send(JSON.stringify({
                type: 'claude-event',
                event: {
                  type: 'system',
                  subtype: 'info',
                  text: `会话由 :${cs.lockHolder?.port} 托管，无法发送消息（只读模式）`,
                  _readonly: true,
                },
              }))
            } catch {}
            return
          }
          // Steal succeeded — cs.readOnly is now false; fall through to dispatch.
        }
        // ── /resume interception ─────────────────────────────────────────────
        // claude --print (non-interactive) blocks /resume with "isn't available
        // in this environment". Intercept here and route to nanocode's own
        // session-resume mechanism instead.
        // ── /model interception ──────────────────────────────────────────────
        // claude --print (non-interactive) ignores /model. Intercept here and
        // persist the choice on the TAB (modelOverride) — not the global
        // claude_model setting — so sibling claude tabs keep their own model
        // (root fix for the cross-tab /model sync bug). The next turn reads
        // cs.claudeModelOverride || global; the live cs is updated in place so
        // the next turn picks it up without a reconnect.
        if (msg.text.trim().startsWith('/model')) {
          const parts = msg.text.trim().split(/\s+/)
          const doneEvent = { type: 'result', subtype: 'success' }
          try { ws.send(JSON.stringify({ type: 'claude-event', event: doneEvent })) } catch {}
          if (parts.length >= 2) {
            const newModel = parts[1]
            store.updateTabMetadata?.(projectId, tabId, { modelOverride: newModel })
            if (cs) cs.claudeModelOverride = newModel
            const infoEvent = {
              type: 'system',
              subtype: 'info',
              text: `Model switched to ${newModel}. Takes effect on next message.`,
            }
            try { ws.send(JSON.stringify({ type: 'claude-event', event: infoEvent })) } catch {}
          } else {
            const currentModel = (cs && cs.claudeModelOverride) || store.getSetting('claude_model') || '(CLI default)'
            const infoEvent = {
              type: 'system',
              subtype: 'info',
              text: `Current model: ${currentModel}\nUsage: /model <model-name>  (e.g. /model claude-fable-5)`,
            }
            try { ws.send(JSON.stringify({ type: 'claude-event', event: infoEvent })) } catch {}
          }
          return
        }
        if (msg.text.trim() === '/resume') {
          // Always send a result event first so the client exits thinking state
          // (sendInputWithEcho set thinking=true; without result the UI stays
          // frozen waiting for a turn that never comes).
          const doneEvent = { type: 'result', subtype: 'success' }
          try { ws.send(JSON.stringify({ type: 'claude-event', event: doneEvent })) } catch {}

          // getRecentAgents() (not getCachedEntries()) so a /resume typed before
          // the first prime finished still waits (bounded) for a real scan. The
          // scan is async, so this never stalls the event loop.
          Promise.resolve()
            .then(() => recentAgents.getRecentAgents({ deadlineMs: 3000 }))
            .then((r) => r.entries, () => [])
            .then((cache) => {
              // Prefer entries matching the current project cwd, fall back to global most-recent
              const projectEntries = cache.filter(e => e.cwd === project.cwd)
              const candidates = projectEntries.length ? projectEntries : cache
              // Skip the session already loaded in this tab so we go "back" to the previous one
              const entry = candidates.find(e => e.sessionId !== cs.claudeSessionId) || candidates[0]
              if (entry && entry.sessionId) {
                // Tell the client to trigger the resume flow (same as clicking in Recent Agents)
                const resumeEvent = {
                  type: 'system',
                  subtype: 'resume-trigger',
                  projectId,
                  sessionId: entry.sessionId,
                  projectName: entry.projectName || '',
                  cwd: entry.cwd || project.cwd,
                }
                try { ws.send(JSON.stringify({ type: 'claude-event', event: resumeEvent })) } catch {}
              } else {
                // No previous session found — show an info message
                const infoEvent = {
                  type: 'system',
                  subtype: 'info',
                  text: 'No previous session found. Start a new conversation to create one.',
                }
                try { ws.send(JSON.stringify({ type: 'claude-event', event: infoEvent })) } catch {}
              }
            })
          return
        }
        const userEvent = {
          type: 'user',
          uuid: randomUUID(),
          replay_id: buildUserReplayId(msg.text, cs._replayUserTextCounts),
          message: { role: 'user', content: [{ type: 'text', text: msg.text }] },
          _nonce: msg._nonce || null,
        }
        claudeBroadcast(cs, userEvent)
        // "send now": suppress the "Message queued" banner if this lands while a
        // turn is still winding down — it's about to be flushed by the interrupt.
        if (msg._sendNow === true) cs._quietQueueOnce = true
        // ── Atomic "send now" (立刻发送) ──────────────────────────────────────
        // Fold "enqueue + interrupt + flush" into ONE atomic step here so the
        // backend never depends on a separate HTTP /interrupt from the client
        // (which raced the WS dispatch and could kill the just-started turn on
        // idle, losing the message). Capture the busy state BEFORE dispatching:
        //   busy → dispatch queues synchronously, then interrupt the running
        //          turn with andFlush so the queued message flushes as the next
        //          turn (force, but SDK remaps to q.interrupt() — never kills the
        //          process or sub-agents, red line).
        //   idle → dispatch starts the send-now message itself; do NOT interrupt
        //          (interrupting would kill the user's message).
        const wasBusy = msg._sendNow === true && cs.busy && !!cs.currentProc
        dispatchClaudeTurn(cs, msg.text, sessionKey, project.cwd, 'owner')
        if (wasBusy) {
          try {
            Promise.resolve(_interruptRunningClaudeTurn(cs, { force: true, andFlush: true })).catch((err) => {
              console.error(`[claude:send-now] ${sessionKey}: atomic interrupt failed:`, err?.message || err)
            })
          } catch (err) {
            console.error(`[claude:send-now] ${sessionKey}: atomic interrupt failed:`, err?.message || err)
          }
        }
      } else if (msg.type === 'ping') {
        try { ws.send(JSON.stringify({ type: 'pong', id: msg.id })) } catch {}
      }
    }

    // Wire the real handlers (registered at the top of this function, before
    // any await, via _onMsgEarly/_onCloseEarly) and flip _wsReady so any
    // event queued while we were still awaiting the lock-acquire above
    // replays now, in the order it actually arrived.
    _onMsgReal = onMsg
    _onCloseReal = async () => {
      // Every exported session-lock.js call is async now; a thrown/rejected
      // promise from an EventEmitter listener is NOT caught by the emitter —
      // it becomes an unhandled rejection that can crash the process. This
      // handler must never let that happen.
      try {
        ws.removeListener('message', _onMsgEarly)
        cs.clients.delete(ws)
        // Release the session singleton lock when the last client disconnects,
        // so another server can promote from read-only to host.
        if (cs.clients.size === 0 && cs._lockHeld) {
          const lockSid = cs._lockSessionId || cs.claudeSessionId
          // Bounded so a stalled lock dir cannot keep the ownership hand-off
          // below from running; the release itself still completes later.
          const bounded = await boundLockOp(releaseSessionLock(lockSid, { pid: process.pid, port }, home), LOCK_OP_TIMEOUT)
          if (bounded.timedOut) {
            console.warn(`[claude:lock] ${sessionKey}: release for session ${lockSid} still pending after ${LOCK_OP_TIMEOUT}ms — continuing close`)
            bounded.late.catch(() => {})
          }
          cs._lockHeld = false
          cs._lockSessionId = null
          _stopLockWatch(cs)
        }
        // Release in-process ownership when the last client disconnects, so a
        // displaced tab can promote back to host on its next attach. Without
        // this, a host tab that is closed would leave the session permanently
        // ownerless and the displaced tab stuck in read-only forever.
        if (cs.clients.size === 0) {
          await releaseClaudeSessionOwnership(cs, sessionKey)
        }
      } catch (err) {
        console.error(`[claude:ws-close] ${sessionKey}: close handler failed: ${err?.message || err}`)
      }
    }
    _wsReady = true
    // Replay strictly in arrival order, each fully awaited before the next
    // starts — otherwise a queued message and a queued close (both arrived
    // before we were ready) would run concurrently instead of in sequence.
    while (_pendingWsEvents.length) {
      const [kind, raw] = _pendingWsEvents.shift()
      if (kind === 'message') await Promise.resolve(_onMsgReal(raw)).catch((err) => {
        console.error(`[claude:ws-message] ${sessionKey}: message handler failed: ${err?.message || err}`)
      })
      else await _onCloseReal()
    }
  }

  // Which CODEX_HOME a codex tab runs under (for finding its rollout file).
  function codexHomeFor(cs) {
    if (cs.codexProfile) {
      try { return resolveCodexProfile(store, cs.codexProfile).codexHome || null } catch { return null }
    }
    return process.env.CODEX_HOME || join(home || homedir(), '.codex')
  }

  // A profiled tab runs unattended: after a server restart an inject must reach
  // it without anybody opening it in a browser first. Other codex tabs keep the
  // attach-first rule.
  function _openProfiledCodexSession(sessionKey) {
    const [projectId, type, tabId] = sessionKey.split(':')
    if (type !== 'codex') return null
    const project = store.getProject(projectId)
    const tab = project && store.getTab ? store.getTab(projectId, tabId) : null
    if (!tab?.codexProfile) return null
    return _getOrCreateCodexSession(projectId, tabId, project)
  }

  function _getOrCreateCodexSession(projectId, tabId, project) {
    const sessionKey = codexSessionKeyFor(projectId, tabId)
    let cs = codexSessions.get(sessionKey)

    if (!cs) {
      const tab = store.getTab ? store.getTab(projectId, tabId) : null
      cs = {
        sessionKey,
        codexThreadId: tab?.codexThreadId || null,
        // Per-tab model override (root fix for cross-tab /model sync + codex
        // /model never reaching the SDK): persisted on the tab, not the global
        // codex_model setting, so sibling codex tabs keep their own model. The
        // driver reads cs.codexModelOverride || global codex_model each turn.
        codexModelOverride: tab?.modelOverride || null,
        // Per-tab reasoning-effort override (codex model picker step 2): same
        // pattern as codexModelOverride — persisted on the tab, not the global
        // codex_effort setting, so sibling codex tabs keep their own effort.
        // The driver reads cs.codexEffortOverride || global codex_effort each turn.
        codexEffortOverride: tab?.effortOverride || null,
        // Run profile (codex-profile.js): resolved from settings on every turn.
        codexProfile: tab?.codexProfile || null,
        clients: new Set(),
        scrollback: '',
        eventHistory: [],
        busy: false,
        turnCount: 0,
        cwd: project.cwd,
        currentProc: null,
        queue: codexQueues.load(sessionKey),
        inputBuffer: '',
      }
      // Hydrate history from the codex CLI rollout jsonl so an attaching client
      // sees past conversation even on a fresh server (in-memory scrollback is
      // empty until a turn runs). Only on first creation, only when the tab has
      // a persisted codexThreadId, and only if nothing is in memory yet.
      if (!cs.scrollback && cs.codexThreadId) {
        try {
          const codexHome = cs.codexProfile ? codexHomeFor(cs) : null
          const hydrated = cs.codexProfile && !codexHome ? '' : loadCodexScrollback(home, cs.codexThreadId, cs.codexProfile ? { codexHome, items: isTeamProfile(cs.codexProfile) } : undefined)
          if (hydrated) {
            cs.scrollback = hydrated
            cs._hydratedFromRollout = true
          }
        } catch (err) {
          console.warn(`[codex:history] ${sessionKey}: rollout hydrate failed:`, err?.message || err)
        }
      }
      codexSessions.set(sessionKey, cs)
    }
    return cs
  }

  // The codex counterpart of ensureClaudeSession: after a restart the tab is in
  // GET /api/sessions again without a browser. Idempotent; runs no turn.
  function ensureCodexSession({ projectId, tabId, project }) {
    if (!store.getTab(projectId, tabId).codexProfile && getCodexDriver() !== 'sdk') return { ok: false, error: 'this codex tab runs as a raw terminal' }
    const sessionKey = codexSessionKeyFor(projectId, tabId)
    const created = !codexSessions.has(sessionKey)
    const cs = _getOrCreateCodexSession(projectId, tabId, project)
    return { ok: true, created, sessionKey, codexThreadId: cs.codexThreadId }
  }

  function attachCodexSession(ws, { projectId, tabId, project }) {
    const sessionKey = codexSessionKeyFor(projectId, tabId)
    const cs = _getOrCreateCodexSession(projectId, tabId, project)

    if (cs.scrollback && ws.readyState === 1) {
      try { ws.send(JSON.stringify({ type: 'history', data: cs.scrollback })) } catch {}
    }
    for (const event of cs.eventHistory) {
      if (ws.readyState === 1) {
        try { ws.send(JSON.stringify({ type: 'codex-event', event })) } catch {}
      }
    }

    cs.clients.add(ws)

    const flushCodexInput = (buffer) => {
      const text = buffer.trim()
      if (!text) return
      appendCodexScrollback(cs, `› ${text}\n`)
      dispatchCodexTurn(cs, text, sessionKey, project.cwd)
    }

    const onMsg = (raw) => {
      let msg
      try { msg = JSON.parse(raw) } catch { return }

      if (msg.type === 'input' && typeof msg.data === 'string') {
        const data = msg.data
        if (data === '\x03') {
          if (cs.busy && cs.currentProc) {
            try {
              cs.currentProc._nanocodeInterrupted = true
              cs.currentProc.kill('SIGINT')
            } catch {}
          }
          return
        }
        if (data === '\x0c') {
          cs.scrollback = ''
          codexBroadcast(cs, '\x1b[2J\x1b[H')
          return
        }

        // Atomic "send now" (立刻发送) for codex — mirror the claude WS path
        // (controller ~L1464). Capture busy BEFORE dispatching: a busy turn
        // enqueues the message(s), then we interrupt it with _forceFlushQueue so
        // the queued message flushes as the NEXT turn (the driver's finally now
        // flushes on interrupt instead of discarding) rather than waiting out a
        // possibly hour-long turn. Idle → the message dispatches and runs
        // immediately; no interrupt (interrupting would kill the user's message).
        const sendNow = msg.sendNow === true
        const wasBusy = sendNow && cs.busy && !!cs.currentProc

        cs.inputBuffer += data
        const segments = cs.inputBuffer.split('\r')
        cs.inputBuffer = segments.pop() || ''
        let dispatchedAny = false
        for (const segment of segments) {
          if (segment.trim()) dispatchedAny = true
          flushCodexInput(segment)
        }
        if (wasBusy && dispatchedAny) {
          try {
            cs._forceFlushQueue = true
            cs.currentProc._nanocodeInterrupted = true
            cs.currentProc.kill('SIGINT')
          } catch {}
        }
      } else if (msg.type === 'ping') {
        try { ws.send(JSON.stringify({ type: 'pong', id: msg.id })) } catch {}
      }
    }

    ws.on('message', onMsg)
    ws.on('close', () => {
      ws.removeListener('message', onMsg)
      cs.clients.delete(ws)
    })
  }

  // ── opencode block-mode attach (Fable5/opencode tabs, Block render) ─────────
  // 需求11-C: mirrors attachCodexSession but uses claudeBroadcast (claude-event
  // WS msgs) so the frontend ClaudeBlockRenderer renders opencode turns. The
  // per-turn subprocess is driven by opencodeBlockDriver.runOpencodeTurn.
  function opencodeBlockSessionKeyFor(projectId, tabId) {
    return `${projectId}:opencode-block:${tabId}`
  }

  function attachOpencodeBlockSession(ws, { projectId, tabId, project }) {
    const sessionKey = opencodeBlockSessionKeyFor(projectId, tabId)
    let cs = opencodeBlockSessions.get(sessionKey)
    if (!cs) {
      const tab = store.getTab ? store.getTab(projectId, tabId) : null
      cs = {
        sessionKey,
        opencodeSessionId: tab?.opencodeSessionId || null,
        clients: new Set(),
        history: [],
        busy: false,
        turnCount: 0,
        cwd: project.cwd,
        currentProc: null,
        queue: [],
        // 需求15 item5: persona chosen at new-session creation (需求8), resolved
        // + framed once at attach with the SAME helper as claude. The opencode
        // block driver has no --append-system-prompt flag, so it prepends this
        // framed instruction to the user prompt every turn — keeping the persona
        // active across reconnects/resumes (mirrors claude's per-turn re-inject).
        persona: tab?.persona || null,
        personaPrompt: '',
      }
      opencodeBlockSessions.set(sessionKey, cs)
      // The persona file sits under the shared home: read it async (this attach
      // is synchronous) and fill it in when it lands.
      if (cs.persona) {
        const created = cs
        resolvePersonaPrompt(home, created.persona).then((text) => { created.personaPrompt = framePersonaPrompt(text) })
      }
    }

    // Replay history to the newly-attached client (claude-event WS msgs).
    for (const event of cs.history) {
      if (ws.readyState === 1) {
        try { ws.send(JSON.stringify({ type: 'claude-event', event })) } catch {}
      }
    }

    // Busy-state sync (same fix as claude sessions — prevents stuck input on reconnect)
    if (ws.readyState === 1) {
      try { ws.send(JSON.stringify({ type: 'busy-state', busy: !!cs.busy })) } catch {}
    }

    cs.clients.add(ws)

    const onMsg = (raw) => {
      let msg
      try { msg = JSON.parse(raw) } catch { return }
      if (msg.type === 'claude-input' && typeof msg.text === 'string' && msg.text.trim()) {
        // 块B修复 (r2-settings-ia): 不在 controller 侧 echo user 消息 — 原先
        // claudeBroadcast(userEvent) 与 driver echo 双重 echo + 丢 nonce → live 渲染 3 份。
        // 只保留 driver echo 并透传 nonce，客户端 nonce 去重 = 1 份。
        // + queuefix: 原子 "send now" (立刻发送)。dispatch 前捕获 busy 状态：
        //   busy → dispatch 入队，随即 interrupt 当前回合 + _forceFlushQueue 让排队消息作为下一回合发出；
        //   idle → dispatch 直接起该消息，不 interrupt（否则会杀掉用户自己的消息）。
        //   消除 WS-vs-HTTP race，客户端不再单发 interrupt。
        const wasBusy = msg._sendNow === true && cs.busy && !!cs.currentProc
        dispatchOpencodeBlockTurn(cs, msg.text, sessionKey, project.cwd, { nonce: msg._nonce || null })
        if (wasBusy) {
          try {
            cs._forceFlushQueue = true
            cs.currentProc._nanocodeInterrupted = true
            cs.currentProc.kill('SIGINT')
          } catch (err) {
            console.error(`[opencode:block:send-now] ${sessionKey}: atomic interrupt failed:`, err?.message || err)
          }
        }
      } else if (msg.type === 'ping') {
        try { ws.send(JSON.stringify({ type: 'pong', id: msg.id })) } catch {}
      }
    }
    ws.on('message', onMsg)
    ws.on('close', () => {
      ws.removeListener('message', onMsg)
      cs.clients.delete(ws)
    })
  }

  dispatchOpencodeBlockTurn = function dispatchOpencodeBlockTurn(cs, text, sessionKey, cwd, opts) {
    opencodeBlockDriver.runOpencodeTurn(cs, text, sessionKey, cwd, opts)
  }

  // Interrupt the running claude turn for session `cs`. Pure helper (no HTTP)
  // shared by the HTTP /interrupt route and the WS "send now" atomic flush.
  // On andFlush, sets cs._forceFlushQueue so the driver's finally block drains
  // the queue as the next turn regardless of auto_flush_queue_on_interrupt.
  // Force on the SDK streaming path is remapped to q.interrupt() + watchdog
  // (never kills the claude process or sub-agents — red line). Returns a result
  // object; the tmux path returns a Promise resolving to the same shape.
  // Preserves the wedge-unwind (busy=true, currentProc=null) defense-in-depth.
  function _interruptRunningClaudeTurn(cs, { force = false, andFlush = false } = {}) {
    const sessionKey = cs?.sessionKey || ''
    if (andFlush) cs._forceFlushQueue = true
    if (!cs.busy || !cs.currentProc) {
      if (force && cs.busy) {
        console.warn(`[claude:interrupt] ${sessionKey}: force-unwedge (busy=true, currentProc=null); settling turn locally, process untouched`)
        if (cs._cliTurn) closeCliTurn(cs, cs._cliTurn)
        cs.busy = false
        cs.currentProc = null
        // The archived p1p5-plugin-host line emitted a plugin agent:stop event
        // here via _emitAgentStop; that helper does not exist on this lineage
        // (merge 66867e5 strategy=ours) and the orphan call broke this unwedge
        // path with a ReferenceError. Re-add only together with a pluginHost.
        claudeBroadcast(cs, { type: 'result', subtype: 'error_during_execution' })
        if (!Array.isArray(cs.queue)) cs.queue = []
        const drained = cs.queue.splice(0)
        cs._forceFlushQueue = false
        if (drained.length > 0) {
          const combinedText = drained.join('\n\n')
          console.log(`[claude:interrupt] ${sessionKey}: draining ${drained.length} stranded queued message(s) as a fresh turn`)
          setImmediate(() => dispatchClaudeTurn(cs, combinedText, sessionKey, cs.cwd))
        }
        if (cs.claudeDriver === 'cli') pumpCliQueue(cs, sessionKey, cs.cwd)
        return { ok: true, force: true, unwedged: true, andFlush }
      }
      return { ok: false, reason: 'not busy', andFlush }
    }
    if (cs.claudeDriver === 'tmux') {
      return tmuxDriver.interrupt(cs, force)
        .then(() => ({ ok: true, force: !!force, andFlush }))
        .catch((err) => { throw err })
    }
    try {
      cs.currentProc._nanocodeInterrupted = true
      // force → SIGKILL. In SDK streaming mode this is remapped to a guaranteed
      // turn-unlock that keeps the process (and sub-agents) alive; it does NOT
      // kill the claude process. soft → SIGINT (q.interrupt()).
      // CLI turn: the watchdog writes a killed process off after GONE_MS, exited or not.
      if (force && cs._cliTurn && !cs._cliTurn.done) cs._cliTurn.killedAt ??= mono()
      cs.currentProc.kill(force ? 'SIGKILL' : 'SIGINT')
      return { ok: true, force: !!force, andFlush }
    } catch (err) {
      throw err
    }
  }

  function handleInterrupt(req, res) {
    const sessionKey = sessionKeyFor(req.params.id, req.params.tabId)
    const cs = claudeSessions.get(sessionKey)
    if (!cs) {
      // 需求15 keystone (item3): opencode block-mode (Fable5/opencode Block tabs).
      // The opencode block driver runs each turn as a subprocess with a
      // makeInterruptHandle() on cs.currentProc (.kill(SIGINT) + _nanocodeInterrupted
      // flag). Key format is distinct from claude/codex so there is no collision.
      const openKey = opencodeBlockSessionKeyFor(req.params.id, req.params.tabId)
      const openCs = opencodeBlockSessions.get(openKey)
      if (openCs) {
        if (!openCs.busy || !openCs.currentProc) return res.json({ ok: false, reason: 'not busy' })
        try {
          // 需求15 item2: honour andFlush (set by the client "send now" flush) so
          // the opencode driver's exit handler force-flushes the in-memory queue
          // as the next turn regardless of the auto_flush_queue_on_interrupt setting
          // — mirrors the claude path (cs._forceFlushQueue, controller line ~1274).
          const andFlush = req.query.flush === '1' || req.body?.andFlush === true
          if (andFlush) openCs._forceFlushQueue = true
          openCs.currentProc._nanocodeInterrupted = true
          openCs.currentProc.kill('SIGINT')
          return res.json({ ok: true, force: false, andFlush })
        } catch (err) {
          return res.status(500).json({ error: err.message })
        }
      }
      const codexSessionKey = codexSessionKeyFor(req.params.id, req.params.tabId)
      const codexSession = codexSessions.get(codexSessionKey)
      if (req.query.force === '1' || req.body?.force === true) {
        if (codexSession) return res.json(codexSdkDriver.forceRelease(codexSession, codexSessionKey))
        if (store.getTab?.(req.params.id, req.params.tabId)?.type === 'codex') return res.json({ ok: true, was_busy: false })
      }
      if (!codexSession) return res.status(404).json({ error: 'no claude, opencode, or codex session' })
      if (!codexSession.busy || !codexSession.currentProc) return res.json({ ok: false, reason: 'not busy' })
      try {
        codexSession.currentProc._nanocodeInterrupted = true
        codexSession.currentProc.kill('SIGINT')
        return res.json({ ok: true, force: false })
      } catch (err) {
        return res.status(500).json({ error: err.message })
      }
    }
    // andFlush=true (set by "send now"): guarantee any queued message flushes
    // after this interrupt, regardless of the auto_flush_queue_on_interrupt
    // setting, so the user's message is never silently dropped.
    const andFlush = req.query.flush === '1' || req.body?.andFlush === true
    const force = req.query.force === '1' || req.body?.force === true
    Promise.resolve(_interruptRunningClaudeTurn(cs, { force, andFlush })).then(
      (result) => res.json(result),
      (err) => res.status(500).json({ error: err.message })
    )
  }

  function handleReset(req, res) {
    const sessionKey = sessionKeyFor(req.params.id, req.params.tabId)
    const cs = claudeSessions.get(sessionKey)
    if (!cs) return res.status(404).json({ error: 'no claude session' })

    if (cs.currentProc) {
      try { cs.currentProc.kill('SIGKILL') } catch {}
      cs.currentProc = null
    }
    if (cs._cliTurn) closeCliTurn(cs, cs._cliTurn)
    clearTimeout(cs._cliRetryTimer)
    cs._cliFailure = null
    cs._cliContinueNext = false
    const unsent = outbox.clear(sessionKey)

    if (cs.claudeDriver === 'tmux') {
      const oldSessionId = cs.claudeSessionId
      const newSessionId = randomUUID()
      const discarded = unsent + (cs.queue || []).length
      cs.busy = false
      cs.queue = []
      cs._conflictRetries = 0
      cs._forceFlushQueue = false
      cs._quietQueueOnce = false
      cs.claudeSessionId = newSessionId
      cs.turnCount = 0
      tmuxDriver.reset(cs, newSessionId).catch((err) => {
        console.error(`[claude:reset:tmux] ${sessionKey} error:`, err?.message || err)
      })
      if (store.updateTabMetadata) {
        store.updateTabMetadata(req.params.id, req.params.tabId, { claudeSessionId: newSessionId })
      }
      const doneEvent = { type: 'result', subtype: 'success' }
      claudeBroadcast(cs, doneEvent)
      const infoEvent = {
        type: 'system', subtype: 'info',
        text: `Session reset. ${discarded} queued message${discarded !== 1 ? 's' : ''} discarded. New session started.`,
      }
      claudeBroadcast(cs, infoEvent)
      console.log(`[claude:reset:tmux] ${sessionKey}: busy cleared, ${discarded} queued msgs discarded, session ${oldSessionId} -> ${newSessionId}`)
      return res.json({ ok: true, discarded, oldSessionId, newSessionId })
    }

    // Reset means "new session" — fully tear down the persistent streaming
    // session so the next turn rebuilds with the fresh sessionId/context.
    // (A plain interrupt never does this; reset is the deliberate destructive
    // action, so closing the claude process here is expected.)
    if (cs._streamingSession) {
      try { cs._streamingSession.close() } catch {}
      cs._streamingSession = null
    }

    const discarded = unsent + (cs.queue || []).length
    cs.busy = false
    cs.queue = []
    cs._conflictRetries = 0
    cs._forceFlushQueue = false
    cs._quietQueueOnce = false

    const oldSessionId = cs.claudeSessionId
    const newSessionId = randomUUID()
    cs.claudeSessionId = newSessionId
    cs.turnCount = 0
    if (store.updateTabMetadata) {
      store.updateTabMetadata(req.params.id, req.params.tabId, { claudeSessionId: newSessionId })
    }

    const doneEvent = { type: 'result', subtype: 'success' }
    claudeBroadcast(cs, doneEvent)
    const infoEvent = {
      type: 'system', subtype: 'info',
      text: `Session reset. ${discarded} queued message${discarded !== 1 ? 's' : ''} discarded. New session started.`,
    }
    claudeBroadcast(cs, infoEvent)

    console.log(`[claude:reset] ${sessionKey}: busy cleared, ${discarded} queued msgs discarded, session ${oldSessionId} -> ${newSessionId}`)
    res.json({ ok: true, discarded, oldSessionId, newSessionId })
  }

  function handleTerminalWs(ws) {
    // Wait for the FIRST 'attach', not the first message. The block renderers
    // start their 5 s ping on ws open but send 'attach' only after the /history
    // fetch resolves; when that fetch is slow (restart burst, stalled /jfs,
    // starved libuv pool delaying gzip) a ping arrives first. A `ws.once`
    // listener consumed that ping and the later attach was never handled —
    // the WS stays open, the client never reconnects, the tab is gone until a
    // page reload (e.g. the main-agent tab after a server restart).
    const once = (raw) => {
      let msg
      try {
        msg = JSON.parse(raw)
      } catch {
        return
      }
      if (msg.type !== 'attach') return
      ws.removeListener('message', once)

      const { projectId, sessionType, cols, rows } = msg
      const tabId = msg.tabId || randomUUID().slice(0, 8)
      if (!projectId || sessionType !== 'bash') return

      const project = store.getProject(projectId)
      if (!project) {
        ws.send(JSON.stringify({ type: 'error', error: 'project not found' }))
        return
      }

      const tab = store.getTab ? store.getTab(projectId, tabId) : null
      // Resolve the tab type. Normally the stored tab metadata wins. But when the
      // stored tab is MISSING (e.g. it was deleted/renamed/deduped while the
      // browser still has it open, or store/UI drifted), `tab?.type` is undefined
      // and we used to silently fall back to 'bash'. That routed an open claude/
      // codex tab to a raw bash PTY which ignores `claude-input`/`codex-input`
      // messages entirely → the user types in the box and the agent never sees it.
      // To survive that drift, honor the client-provided `tabType` hint (the
      // ClaudeBlockRenderer / CodexBlockRenderer know their own kind) when there is
      // no stored tab. Stored metadata still takes precedence when present.
      const clientTabTypeHint =
        msg.tabType === 'claude' || msg.tabType === 'codex' || msg.tabType === 'bash' ||
        msg.tabType === 'fable5' || msg.tabType === 'opencode'
          ? msg.tabType
          : null
      const tabType = tab?.type || clientTabTypeHint || 'bash'
      if (!tab && clientTabTypeHint && clientTabTypeHint !== 'bash') {
        console.warn(`[ws:attach] tabId=${tabId} not found in store; honoring client tabType hint='${clientTabTypeHint}' (would have wrongly defaulted to bash and dropped input)`)
      }
      console.log(`[ws:attach] projectId=${projectId} tabId=${tabId} tabType=${tabType}`)

      if (tabType === 'claude') {
        // Server default MUST match the client default (state.js: 'block').
        // If they diverge, the browser opens a TerminalPane (PTY-protocol JSON
        // frames) but the server routes the WS to attachClaudeSession (stream-json
        // events) — protocol mismatch → tab looks "stuck" with both ends alive.
        if (!claudeUsesStreamJson()) {
          console.log(`[ws:attach] routing claude to PTY raw (renderMode=terminal)`)
        } else {
          console.log(`[ws:attach] routing to claude stream-json bridge`)
          attachClaudeSession(ws, { projectId, tabId, project }).catch((err) => {
            console.error(`[ws:attach] attachClaudeSession failed: ${err?.message || err}`)
          })
          return
        }
      }

      // 需求11-C: Fable5 / opencode tabs — Block render mode (default) uses the
      // opencode block driver (rich blocks via ClaudeBlockRenderer). TUI mode
      // (fable5RenderMode/opencodeRenderMode='terminal') falls through to the
      // PTY launcher below, preserving the original raw-opencode TUI behaviour.
      if (tabType === 'fable5' || tabType === 'opencode') {
        const ocRenderMode = store.getSetting(tabType === 'fable5' ? 'fable5RenderMode' : 'opencodeRenderMode') || 'block'
        if (ocRenderMode === 'block') {
          console.log(`[ws:attach] routing ${tabType} to opencode block bridge (renderMode=block)`)
          attachOpencodeBlockSession(ws, { projectId, tabId, project })
          return
        }
        console.log(`[ws:attach] routing ${tabType} to PTY raw (renderMode=terminal)`)
      }

      // A profiled tab always takes the SDK bridge: the PTY path would start a
      // plain codex without the profile's login and sandbox.
      if (tabType === 'codex' && (tab?.codexProfile || (!project.ssh_host && getCodexDriver() === 'sdk'))) {
        console.log('[ws:attach] routing codex to sdk bridge')
        attachCodexSession(ws, { projectId, tabId, project })
        return
      }

      const sessionKey = `${projectId}:bash:${tabId}`
      const isRemote = !!project.ssh_host
      let command
      let args
      let cwd

      if (tabType === 'tmux') {
        const tmuxTarget = tab?.tmuxTarget
        if (!tmuxTarget) {
          ws.send(JSON.stringify({ type: 'error', error: 'tmux tab has no tmuxTarget' }))
          return
        }
        command = 'bash'
        args = ['-lc', `tmux attach-session -t ${sq(tmuxTarget)} 2>/dev/null || tmux new-session -t ${sq(tmuxTarget)} 2>/dev/null; exec bash -l`]
        cwd = home
      } else {
        const launcherFn = TAB_LAUNCHERS[tabType] || TAB_LAUNCHERS.bash
        const launchCmd = launcherFn()

        if (isRemote) {
          command = SSH
          args = buildSshArgs(project, `cd ${sq(project.cwd)} && ${launchCmd}`)
          cwd = home
        } else if (tabType === 'bash') {
          command = SHELL
          args = IS_WIN ? [] : ['--login']
          cwd = project.cwd
        } else {
          command = 'bash'
          args = ['-lc', launchCmd]
          cwd = project.cwd
        }
      }

      const scrollbackDir = process.env.NANOCODE_SCROLLBACK_DIR
        || (process.env.HOME ? `${process.env.HOME}/.nanocode/scrollback` : null)
      const scrollbackPath = scrollbackDir
        ? `${scrollbackDir}/${projectId}__${tabId}.bin`
        : undefined

      const existingSession = sessions.get(sessionKey)
      const session = sessions.getOrCreate(
        sessionKey,
        command,
        args,
        Math.max(1, cols || 80),
        Math.max(1, rows || 24),
        cwd,
        scrollbackPath
      )
      if (tabType === 'codex') {
        session.enableCodexAutoSkip()
      }
      // Host-side stuck detection: feed PTY-based agent tabs (claude/codex/agent/
      // opencode/meshy-aigw) into the agent-health monitor so idle/stuck states
      // are detected and broadcast as agent_health events even when running in
      // PTY/terminal mode instead of the SDK bridge.
      if (!existingSession && tabType !== 'bash' && _agentHealthMonitor) {
        const healthMeta = {
          sessionKey,
          projectId,
          tabId,
          tabType,
          provider: tabType,
          source: 'pty',
        }
        _agentHealthMonitor.startTracking(healthMeta)
        session.onOutput((text) => {
          try { _agentHealthMonitor.recordOutput(healthMeta, text) } catch {}
        })
        session.onExit(() => {
          try {
            _agentHealthMonitor.finishTracking(sessionKey, { state: 'stopped', reason: 'shell_exited' })
          } catch {}
        })
        session.onDestroy(() => {
          try {
            _agentHealthMonitor.finishTracking(sessionKey, { state: 'stopped', reason: 'session_destroyed' })
          } catch {}
        })
      }
      session.attach(ws, Math.max(1, cols || 80), Math.max(1, rows || 24))
    }

    ws.on('message', once)
  }

  // Server-shutdown teardown: kill every in-process SDK streaming session so
  // their child-process handles release and the process can exit. This is the
  // ONLY safe place to call teardownStreamingSession for a live tab — ws.close
  // deliberately does NOT do this so a browser reload (WS drop + reconnect)
  // keeps the session alive (reload-survives). The tmux bridge is a separate
  // process by design and is unaffected (tmux-routed cs have no _streamingSession).
  function disposeClaudeSessions() {
    clearInterval(cliWatchdog)
    for (const cs of claudeSessions.values()) {
      clearTimeout(cs._cliRetryTimer)
      _stopLockWatch(cs)
      try { sdkDriver.teardownStreamingSession(cs) } catch {}
      // Release the session singleton lock on shutdown. Fire-and-forget: the
      // caller (store.js registerCloseHook) does not await, same as before —
      // blocking process shutdown on a potentially-stuck /jfs write would
      // reintroduce the exact hang this task fixes. A lock left behind here
      // is still safe: its pid dies with this process, so the next
      // acquire/getLockHolder on either machine sees it as stale and reclaims it.
      if (cs._lockHeld) {
        const lockSid = cs._lockSessionId || cs.claudeSessionId
        releaseSessionLock(lockSid, { pid: process.pid, port }, home).catch(() => {})
      }
    }
    claudeSessions.clear()
    claudeSessionOwners.clear()
  }

  return {
    setAllowTeamFailover,
    setTabModelOverride,
    switchTeam,
    claudeSessions,
    claudeSessionOwners,
    codexSessions,
    handleInterrupt,
    handleReset,
    handleTerminalWs,
    primeReplayHistory,
    setAgentHealthMonitor,
    setClaudeSessionId,
    disposeClaudeSessions,
    injectClaudeMessage,
    injectCodexMessage,
    codexHomeFor,
    resetCodexThread,
    switchCodexTeam,
    ensureClaudeSession,
    ensureCodexSession,
    codexHealth: codexSdkDriver.health,
    recoverOutbox,
    recoverCodexQueues,
    turnHealth,
  }
}
