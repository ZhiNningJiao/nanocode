import { Codex as DefaultCodex } from '@openai/codex-sdk'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { resolveCodexProfile, codexProfileEnv } from './codex-profile.js'
import { readCodexRateLimits, isCodexLimitMessage } from './codex-rate-limits.js'
import { TEAM_PREFIX, codexTeams, isSeatProfile, isTeamProfile } from './codex-teams.js'
import { redact } from './codex-team-check.js'
import { birthOf, childrenOf, killTree, markedChild, processGone } from './process-tree.js'
import { appendReply } from './codex-reply-log.js'

const TURN_SEPARATOR = '────────────\n'

// "busy" must mean that something works. How long each stage may show no life before check() ends the turn.
const START_MS = 30_000 // no process and no output
const GONE_MS = 5_000 // the process is gone, its output does not end
const STOP_MS = 8_000 // asked to stop, still there
const WRAP_UP_MS = 15_000 // reading the balance after the answer
const mono = () => performance.now()

// When codex_path_override is unset, the SDK driver defaults to the user's
// locally-installed codex CLI (resilient to /usr package removal). This is the
// path the主人 reinstalled: ~/.local/lib/npm-global/bin/codex (0.144+, supports
// gpt-5.6-sol). If that file is missing too, we fall back to the SDK's bundled
// codex (0.137) and warn once per session — 0.137 can't run gpt-5.6-sol.
function userInstalledCodexPath(home) {
  return join(home || homedir(), '.local', 'lib', 'npm-global', 'bin', 'codex')
}

function ensureTrailingNewline(text) {
  if (!text) return ''
  return text.endsWith('\n') ? text : `${text}\n`
}

function formatFileChanges(changes = []) {
  if (!Array.isArray(changes) || changes.length === 0) return ''
  const lines = changes.map((change) => `patch: ${change.kind || 'update'} ${change.path || ''}`.trimEnd())
  return ensureTrailingNewline(lines.join('\n'))
}

function formatCodexEventAsOutput(event) {
  if (!event || !event.type) return ''

  if (event.type === 'item.started') {
    if (event.item?.type === 'command_execution' && event.item.command) {
      return ensureTrailingNewline(`Running: ${event.item.command}`)
    }
    if (event.item?.type === 'file_change') {
      return formatFileChanges(event.item.changes)
    }
    return ''
  }

  if (event.type === 'item.completed') {
    if (event.item?.type === 'agent_message') {
      // Agent message text is streamed delta-by-delta via codexBroadcastStreamText
      // and recorded to scrollback on completion. Don't emit the full text again
      // as a live output block.
      return ''
    }
    if (event.item?.type === 'command_execution') {
      let text = ''
      if (event.item.aggregated_output) text += ensureTrailingNewline(event.item.aggregated_output)
      if (event.item.exit_code != null && event.item.exit_code !== 0) {
        text += ensureTrailingNewline(`exit ${event.item.exit_code}`)
      }
      return text
    }
    if (event.item?.type === 'file_change') {
      return formatFileChanges(event.item.changes)
    }
    return ''
  }

  if (event.type === 'turn.completed') {
    return TURN_SEPARATOR
  }

  if (event.type === 'turn.failed') {
    return `[Error: ${event.error?.message || 'Codex turn failed'}]\n${TURN_SEPARATOR}`
  }

  if (event.type === 'error') {
    return `[Error: ${event.message || 'Codex stream error'}]\n${TURN_SEPARATOR}`
  }

  return ''
}

/**
 * One turn = cs.currentProc while it is the tab's. Whatever a turn does after the
 * tab was taken from it (forced free, or written off by check()) counts for nothing:
 * everything it touches is behind `cs.currentProc === turn`.
 */
function createTurn() {
  const abortController = new AbortController()
  const id = randomUUID()
  let pid = null
  let birth = null
  const turn = {
    _nanocodeInterrupted: false,
    signal: abortController.signal,
    env: { NANOCODE_TURN: id },
    startedAt: new Date().toISOString(),
    started: mono(),
    lastOutput: null, // when the last event came
    stoppedAt: null,
    goneSince: null,
    completed: false, // the last event came, for better or worse
    endedAt: null, // its output is over, the wrap-up runs
    error: null,
    siblings: new Set(childrenOf(process.pid)),
    // The codex SDK does not tell which process it started; the mark in the environment does.
    get pid() {
      if (!pid && (pid = markedChild(`NANOCODE_TURN=${id}`, turn.siblings))) birth = birthOf(pid)
      return pid
    },
    /** Its process, and not another one that got the number since. */
    alive: () => !!turn.pid && birthOf(pid) === birth && !processGone(pid),
    kill() {
      turn._nanocodeInterrupted = true
      turn.stoppedAt ??= mono()
      turn.abort()
    },
    abort: () => abortController.abort(new Error('interrupted')),
  }
  return turn
}

export function createCodexSdkDriver({
  store,
  codexBroadcast,
  codexBroadcastEvent,
  codexBroadcastStreamText = () => {},
  rerunTurn,
  CodexImpl = DefaultCodex,
  home,
  onBundledCodexFallback = () => {},
  saveQueue = () => {}, // called after every change of cs.queue
}) {

  // End of a profiled turn: push the account balance to the tab, and write the
  // reply down when the profile asks for it. Neither may break the tab, so both
  // report their failure in it instead of throwing.
  async function finishProfiledTurn(cs, turn, profile, { prompt, reply, error }) {
    let limits = null
    try {
      limits = await readCodexRateLimits({ codexHome: profile.codexHome, threadId: cs.codexThreadId })
    } catch (err) {
      if (cs.currentProc === turn) codexBroadcast(cs, `[Error: reading the codex balance failed: ${err.message}]\n`)
    }
    if (cs.currentProc !== turn) return
    if (isCodexLimitMessage(error)) {
      limits = { type: 'nanocode:rate-limits', at: null, balance: null, ...limits, limitReached: true, reason: error }
    }
    // Whose login was it? A seat has a home of its own with a link to the login of a team.
    const team = isTeamProfile(cs.codexProfile) ? cs.codexProfile.slice(TEAM_PREFIX.length) : codexTeams()?.teamOfHome(profile.codexHome)
    // A team that just answered is not spent, whatever the figures look like (an enterprise one reports none).
    if (limits && !error && team) limits = { ...limits, limitReached: false, reason: null }
    if (limits) {
      cs.codexRateLimits = limits
      codexBroadcastEvent(cs, limits)
    }
    if (team) {
      codexTeams().noteTurn(team, { limits, error })
      codexBroadcastEvent(cs, { type: 'nanocode:codex-team' })
    }
    if (profile.replyDir) {
      // Not awaited: the directory may sit on a network disk, and a stalled disk
      // must not hold the tab busy. Chained, so at most one write is in flight.
      const entry = { prompt, reply, error, balance: limits?.balance ?? null, unit: limits?.unit, at: new Date() }
      cs.replyWrite = (cs.replyWrite || Promise.resolve())
        .then(() => appendReply(profile.replyDir, entry))
        .catch((err) => codexBroadcast(cs, `[Error: writing the reply to ${profile.replyDir} failed: ${err.message}]\n`))
    }
  }

  async function runCodexTurn(cs, prompt, sessionKey, cwd) {
    const trimmedPrompt = typeof prompt === 'string' ? prompt.trim() : ''
    if (!trimmedPrompt) return

    if (cs.busy) {
      if (!Array.isArray(cs.queue)) cs.queue = []
      cs.queue.push(trimmedPrompt)
      saveQueue(cs)
      codexBroadcast(cs, `[queued: Message queued (position ${cs.queue.length}). Will run after current turn.]\n`)
      return
    }

    let profile = null
    if (cs.codexProfile) {
      try {
        profile = resolveCodexProfile(store, cs.codexProfile)
      } catch (err) {
        // Refuse the turn: running it on the global defaults would drop the sandbox.
        const dropped = Array.isArray(cs.queue) ? cs.queue.splice(0).length : 0
        saveQueue(cs)
        cs.lastError = { text: redact(err.message), at: new Date().toISOString() }
        codexBroadcast(cs, `[Error: ${err.message}; turn not run${dropped ? `, ${dropped} queued dropped` : ''}]\n${TURN_SEPARATOR}`)
        return
      }
    }

    const turn = createTurn()
    cs.busy = true
    cs.currentProc = turn
    cs.turnCount = (cs.turnCount || 0) + 1
    const live = () => cs.currentProc === turn

    let sawTerminalEvent = false
    let lastThreadId = cs.codexThreadId || null
    let lastReply = ''

    // Inside the try: whatever goes wrong from here on, the tab is not left busy.
    try {
      // Per-tab model override (root fix for cross-tab /model sync + codex /model
      // never reaching the SDK): cs.codexModelOverride is populated from the tab's
      // modelOverride at attach; the frontend /model picker writes the tab (not the
      // global codex_model setting) so sibling codex tabs keep their own model.
      const codexModel = cs.codexModelOverride || profile?.model || store.getSetting('codex_model') || ''
      // Per-tab reasoning-effort override (codex model picker step 2): same
      // root-fix pattern as codexModelOverride — the tab's effortOverride wins
      // over the global codex_effort setting so sibling codex tabs keep their own
      // effort. The SDK accepts minimal/low/medium/high/xhigh (ModelReasoningEffort).
      const codexEffort = cs.codexEffortOverride || profile?.effort || store.getSetting('codex_effort') || ''
      const sandboxMode = profile?.sandbox || store.getSetting('codex_sandbox_mode') || 'danger-full-access'
      const pathOverride = profile?.codexPath || store.getSetting('codex_path_override') || ''

      // Resolve the codex binary the SDK will actually spawn:
      //   1. explicit codex_path_override (user-chosen) — always wins
      //   2. default to the user-installed CLI at ~/.local/lib/npm-global/bin/codex
      //      (0.144+, supports gpt-5.6-sol) — only if that file exists
      //   3. otherwise pass no override → SDK uses its bundled 0.137 codex, which
      //      can't run gpt-5.6-sol; warn once per session via the callback so the
      //      UI can surface "version too old".
      const userCodexPath = userInstalledCodexPath(home)
      const effectiveOverride = pathOverride || (existsSync(userCodexPath) ? userCodexPath : '')
      if (!pathOverride && !effectiveOverride && !cs._codexBundledFallbackWarned) {
        cs._codexBundledFallbackWarned = true
        onBundledCodexFallback(cs)
      }

      const codexOptions = {}
      if (effectiveOverride) codexOptions.codexPathOverride = effectiveOverride
      codexOptions.env = { ...(profile ? codexProfileEnv(profile) : process.env), ...turn.env }

      const threadOptions = {
        workingDirectory: cwd,
        skipGitRepoCheck: true,
        approvalPolicy: 'never',
        sandboxMode,
        networkAccessEnabled: true,
      }
      if (codexModel) threadOptions.model = codexModel
      if (codexEffort) threadOptions.modelReasoningEffort = codexEffort

      // Surface the resolved model + reasoning effort to the frontend as a
      // structured event so the codex session-info header (the "codex 头部") shows
      // what this turn is actually using. The SDK's own events don't carry the
      // model (thread.started only has thread_id), so without this the user can't
      // see which model/effort a codex turn used — a requirement of the model
      // picker (selection must be visibly effective on the next turn). The
      // renderer's _handleCodexEvent accumulates this into the session-info bar.
      codexBroadcastEvent(cs, {
        type: 'nanocode:session-info',
        model: codexModel || null,
        effort: codexEffort || null,
      })

      const client = new CodexImpl(codexOptions)
      const thread = cs.codexThreadId
        ? client.resumeThread(cs.codexThreadId, threadOptions)
        : client.startThread(threadOptions)

      codexBroadcast(cs, `› ${trimmedPrompt}\n`)

      // Track the streaming text of each agent_message item so we can broadcast
      // only deltas to the frontend (avoiding the "whole paragraph appearing" effect).
      cs.agentMessageTextById = new Map()

      function broadcastAgentMessageDelta(itemId, newText) {
        const prev = cs.agentMessageTextById.get(itemId) || ''
        let delta
        if (newText.startsWith(prev)) {
          delta = newText.slice(prev.length)
        } else {
          // The model rewrote the prefix (rare); send the full replacement as one delta.
          delta = newText
        }
        if (delta) codexBroadcastStreamText(cs, { itemId, textDelta: delta })
        cs.agentMessageTextById.set(itemId, newText)
        return delta
      }

      const { events } = await thread.runStreamed(trimmedPrompt, { signal: turn.signal })

      for await (const event of events) {
        if (!live()) return
        turn.lastOutput = mono()
        codexBroadcastEvent(cs, event)

        if (event.type === 'thread.started' && event.thread_id) {
          lastThreadId = event.thread_id
          if (event.thread_id !== cs.codexThreadId) {
            cs.codexThreadId = event.thread_id
            const [projectId, , tabId] = sessionKey.split(':')
            store.updateTabMetadata?.(projectId, tabId, { codexThreadId: event.thread_id })
          }
        }

        if (event.type === 'item.started' && event.item?.type === 'agent_message' && event.item?.id) {
          cs.agentMessageTextById.set(event.item.id, '')
        }

        if (event.type === 'agent_message_content_delta' && event.item_id) {
          const delta = event.delta?.text || event.delta
          if (typeof delta === 'string' && delta) {
            const current = cs.agentMessageTextById.get(event.item_id) || ''
            const next = current + delta
            broadcastAgentMessageDelta(event.item_id, next)
          }
        }

        if (event.type === 'item.updated' && event.item?.type === 'agent_message' && event.item?.id) {
          const next = event.item.text || ''
          if (next) broadcastAgentMessageDelta(event.item.id, next)
        }

        if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item?.id) {
          const itemId = event.item.id
          const finalText = event.item.text || ''
          if (finalText) lastReply = finalText
          // Ensure any trailing text not yet streamed is flushed to the frontend.
          const prev = cs.agentMessageTextById.get(itemId) || ''
          if (finalText.length > prev.length) {
            broadcastAgentMessageDelta(itemId, finalText)
          }
          // Record the full response in scrollback for history/replay, but do NOT
          // re-broadcast the entire agent_message text as a live output block.
          if (finalText) codexBroadcast(cs, ensureTrailingNewline(finalText), { historyOnly: true })
          cs.agentMessageTextById.delete(itemId)
        }

        const text = formatCodexEventAsOutput(event)
        if (text) codexBroadcast(cs, text)
        if (event.type === 'turn.completed' || event.type === 'turn.failed' || event.type === 'error') {
          sawTerminalEvent = turn.completed = true
        }
        if (event.type === 'turn.failed') turn.error = event.error?.message || 'Codex turn failed'
        else if (event.type === 'error') turn.error = event.message || 'Codex stream error'
        else if (event.type === 'turn.completed') turn.error = null // an 'error' before it was retried
      }
    } catch (err) {
      if (!live()) return
      const wasInterrupted = turn._nanocodeInterrupted || err?.name === 'AbortError'
      turn.error = wasInterrupted ? 'interrupted' : (turn.error || err?.message || String(err))
      if (wasInterrupted) {
        codexBroadcast(cs, '[Request interrupted by user]\n')
        codexBroadcast(cs, TURN_SEPARATOR)
      } else {
        codexBroadcast(cs, `[Error: ${err?.message || String(err)}]\n`)
        codexBroadcast(cs, TURN_SEPARATOR)
      }
      sawTerminalEvent = true
    } finally {
      if (live()) {
        turn.endedAt = mono()
        try {
          if (profile) await finishProfiledTurn(cs, turn, profile, { prompt: trimmedPrompt, reply: lastReply, error: turn.error })
        } finally {
          if (!cs.codexThreadId && lastThreadId && live()) cs.codexThreadId = lastThreadId
          settle(cs, turn, sessionKey, cwd, { sawTerminalEvent })
        }
      }
    }
  }

  /** The end of a turn, reached once: the tab is free, then what waited goes out. */
  function settle(cs, turn, sessionKey, cwd, { sawTerminalEvent = true } = {}) {
    if (cs.currentProc !== turn) return
    cs.busy = false
    cs.currentProc = null
    if (!turn._nanocodeInterrupted) cs.lastError = turn.error ? { text: redact(turn.error), at: new Date().toISOString() } : null

    if (!Array.isArray(cs.queue)) cs.queue = []
    let next = null
    // On interrupt, AUTO-FLUSH queued messages as ONE combined turn (mirrors the
    // claude path, controller ~L933) instead of discarding them. Root fix for a
    // busy codex secretary silently dropping every queued message when the user
    // (or a "send now") interrupts the running turn: the queued messages are the
    // thing the user most wants delivered, not thrown away. Discard survives only
    // as an explicit opt-out (auto_flush_queue_on_interrupt='0'), and never for a
    // "send now" force-flush (cs._forceFlushQueue).
    const autoFlushOnInterrupt = store.getSetting('auto_flush_queue_on_interrupt') !== '0'
    const forceFlush = cs._forceFlushQueue === true
    cs._forceFlushQueue = false
    if (turn._nanocodeInterrupted) {
      if (cs.queue.length > 0 && (forceFlush || autoFlushOnInterrupt)) {
        const allQueued = cs.queue.splice(0)
        const combinedText = allQueued.join('\n\n')
        if (!forceFlush) {
          codexBroadcast(cs, `[Resuming with ${allQueued.length} queued message${allQueued.length !== 1 ? 's' : ''} after interrupt…]\n`)
        }
        next = combinedText
      } else if (cs.queue.length > 0) {
        const discarded = cs.queue.length
        cs.queue = []
        codexBroadcast(cs, `[Queue cleared (${discarded} pending message${discarded > 1 ? 's' : ''} discarded after interrupt).]\n`)
      }
    } else if (cs.queue.length > 0) {
      // To a seat it goes as one message, as in the claude tabs; other codex tabs take one per turn.
      next = isSeatProfile(cs.codexProfile) ? cs.queue.splice(0).join('\n\n') : cs.queue.shift()
    } else if (!sawTerminalEvent) {
      codexBroadcast(cs, TURN_SEPARATOR)
    }
    saveQueue(cs)
    // At once, not on the next tick: in between the tab would look idle, and a message coming in would overtake this one.
    if (next != null) rerunTurn(cs, next, sessionKey, cwd)
  }

  /** Take the tab from its turn, whatever that is doing: kill its processes, wait for nothing. */
  function release(cs, turn, sessionKey, cwd) {
    const pid = turn.pid
    if (turn.alive()) killTree(pid)
    turn.abort()
    codexBroadcast(cs, `${turn._nanocodeInterrupted ? '[Request interrupted by user]' : `[Error: ${turn.error}]`}\n${TURN_SEPARATOR}`)
    settle(cs, turn, sessionKey, cwd)
    return pid
  }

  /** `interrupt?force=1`: free the tab now. What waited in the queue goes out next, as one message. */
  function forceRelease(cs, sessionKey) {
    if (!cs.busy) return { ok: true, was_busy: false }
    const turn = cs.currentProc
    turn._nanocodeInterrupted = true
    cs._forceFlushQueue = true
    const pid = release(cs, turn, sessionKey, cs.cwd)
    console.warn(`[codex:interrupt] ${sessionKey}: forced free, killed pid ${pid ?? 'none'}`)
    return { ok: true, was_busy: true, killed_pid: pid }
  }

  /** Once a second for a busy tab: end a turn behind which nothing works any more. */
  function check(cs, sessionKey) {
    const turn = cs.currentProc
    const now = mono()
    const gone = !turn.alive()
    turn.goneSince = gone ? turn.goneSince ?? now : null
    let why
    if (turn.stoppedAt != null) { if (now - turn.stoppedAt > STOP_MS) why = 'was asked to stop and did not' }
    else if (turn.endedAt != null) { if (now - turn.endedAt > WRAP_UP_MS) why = 'the wrap-up hangs' }
    else if (!turn.pid) { if (now - (turn.lastOutput ?? turn.started) > START_MS) why = 'codex did not start' }
    else if (gone && now - turn.goneSince > GONE_MS) why = `codex (pid ${turn.pid}) is gone, its output does not end`
    if (!why) return
    console.error(`[codex:watchdog] ${sessionKey}: ${why} — freeing the tab`)
    if (turn.completed && turn.stoppedAt == null) return settle(cs, turn, sessionKey, cs.cwd) // it did answer
    turn.error ??= why
    release(cs, turn, sessionKey, cs.cwd)
  }

  /** Keep the tab busy while something else than a turn is done to it; messages wait. `act` gets live(). */
  async function occupy(cs, sessionKey, act) {
    const turn = createTurn()
    cs.busy = true
    cs.currentProc = turn
    try { return await act(() => cs.currentProc === turn) } finally { settle(cs, turn, sessionKey, cs.cwd) }
  }

  /** What GET /api/sessions says next to "busy"; the names are those of the claude tabs. */
  function health(cs) {
    const turn = cs.busy ? cs.currentProc : null
    return {
      pid: turn?.pid ?? null,
      procAlive: !!turn?.alive?.(),
      turnStartedAt: turn?.startedAt ?? null,
      lastOutputAgeSec: turn ? Math.round((mono() - (turn.lastOutput ?? turn.started)) / 1000) : null,
      queued: cs.queue?.length || 0,
      lastError: cs.lastError ?? null,
    }
  }

  return { runCodexTurn, occupy, forceRelease, check, health }
}
