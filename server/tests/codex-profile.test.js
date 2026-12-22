/**
 * Codex run profiles: a tab created with `codexProfile` runs its own codex
 * program, CODEX_HOME, environment and sandbox; reports the account balance;
 * and has its replies written to a daily file. Tabs without one are untouched.
 *
 * The turns go through the real @openai/codex-sdk against fixtures/fake-codex.mjs,
 * so the arguments and environment asserted here are the ones a codex CLI gets.
 */
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { createStore } from '../store.js'
import { createTerminalRoutes } from '../../terminal/routes.js'
import { codexProfileEnv, resolveCodexProfile } from '../../terminal/codex-profile.js'
import { isCodexLimitMessage, readCodexRateLimits, summarizeRateLimits } from '../../terminal/codex-rate-limits.js'
import { CodexBlockRenderer } from '../../public/js/codex-block-renderer.js'

const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))
const cleanups = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
})

async function until(fn, label, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

class MockWs extends EventEmitter {
  constructor() { super(); this.readyState = 1; this.sent = [] }
  send(data) { this.sent.push(JSON.parse(data)) }
  close() { this.readyState = 3; this.emit('close') }
}

async function setup({ profile = {}, settings = {} } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nanocode-codex-profile-'))
  const dirs = { cwd: path.join(root, 'work'), codexHome: path.join(root, 'codex_home'), replyDir: path.join(root, 'replies') }
  mkdirSync(dirs.cwd)
  mkdirSync(dirs.codexHome)
  const store = createStore(':memory:')
  store.setSetting('codex_run_profiles', {
    vice: {
      codexPath: FAKE_CODEX,
      codexHome: dirs.codexHome,
      sandbox: 'read-only',
      model: 'model-x',
      effort: 'high',
      pathPrepend: [path.dirname(process.execPath)],
      env: { HTTPS_PROXY: 'http://127.0.0.1:1' },
      replyDir: dirs.replyDir,
      ...profile,
    },
  })
  for (const [k, v] of Object.entries(settings)) store.setSetting(k, v)
  const project = store.createProject('p', dirs.cwd)
  const { router, handleTerminalWs, sessionController } = createTerminalRoutes(store, { home: root })
  const app = express()
  app.use(express.json())
  app.use(router)
  const server = createServer(app)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  cleanups.push(async () => {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  const request = async (method, url, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }
  const attach = (tabId) => {
    const ws = new MockWs()
    handleTerminalWs(ws)
    ws.emit('message', JSON.stringify({ type: 'attach', projectId: project.id, sessionType: 'bash', tabId, cols: 80, rows: 24 }))
    return ws
  }
  const calls = () => {
    const file = path.join(dirs.codexHome, 'calls.jsonl')
    return existsSync(file) ? readFileSync(file, 'utf-8').trim().split('\n').map((l) => JSON.parse(l)) : []
  }
  const replies = () => (existsSync(dirs.replyDir)
    ? readdirSync(dirs.replyDir).sort().map((f) => readFileSync(path.join(dirs.replyDir, f), 'utf-8')).join('')
    : '')
  const newTab = async (body = { codexProfile: 'vice' }) => {
    const res = await request('POST', `/api/projects/${project.id}/tabs`, { type: 'codex', label: 'vice', ...body })
    assert.equal(res.status, 201, JSON.stringify(res.body))
    return res.body
  }
  const inject = (tabId, text, sendNow = false) =>
    request('POST', `/api/sessions/${encodeURIComponent(`${project.id}:codex:${tabId}`)}/inject`, { text, sendNow })
  return { store, project, dirs, sessionController, request, attach, calls, replies, newTab, inject }
}

describe('codex run profile: settings', () => {
  const good = { codexPath: '/bin/codex', codexHome: '/h', sandbox: 'read-only' }
  const storeWith = (value) => ({ getSetting: () => value })

  it('refuses a missing or malformed profile instead of falling back to defaults', () => {
    const cases = [
      [undefined, /not found/],
      [{}, /not found/],
      [{ p: 'x' }, /must be an object/],
      [{ p: { ...good, sandbox: undefined } }, /sandbox must be one of/],
      [{ p: { ...good, sandbox: 'readonly' } }, /sandbox must be one of/],
      [{ p: { ...good, sandBox: 'read-only' } }, /unknown field sandBox/],
      [{ p: { ...good, codexPath: 'codex' } }, /codexPath must be an absolute path/],
      [{ p: { ...good, codexHome: undefined } }, /codexHome must be an absolute path/],
      [{ p: { ...good, replyDir: 'out' } }, /replyDir must be an absolute path/],
      [{ p: { ...good, pathPrepend: ['bin'] } }, /pathPrepend/],
      [{ p: { ...good, env: { A: 1 } } }, /env values/],
      [{ p: { ...good, env: { PATH: '/x' } } }, /set PATH with pathPrepend/],
      [{ p: { ...good, model: '' } }, /model must be/],
    ]
    for (const [setting, why] of cases) {
      assert.throws(() => resolveCodexProfile(storeWith(setting), 'p'), why, JSON.stringify(setting))
    }
    assert.equal(resolveCodexProfile(storeWith({ p: good }), 'p').sandbox, 'read-only')
  })

  it('hands the child a complete environment', () => {
    const profile = resolveCodexProfile(storeWith({
      p: { ...good, pathPrepend: ['/node/bin'], env: { HTTPS_PROXY: 'http://x', OPENAI_API_KEY: null } },
    }), 'p')
    assert.deepEqual(codexProfileEnv(profile, { HOME: '/u', PATH: '/bin', OPENAI_API_KEY: 'k', CODEX_HOME: '/other' }), {
      HOME: '/u', PATH: '/node/bin:/bin', HTTPS_PROXY: 'http://x', CODEX_HOME: '/h',
    })
  })
})

describe('codex run profile: a tab end to end', () => {
  it('runs the profile\'s codex read-only, reports the balance and writes the reply down — no browser, codex_driver unset', async () => {
    const t = await setup({ settings: { codex_sandbox_mode: 'danger-full-access', codex_model: 'global-model' } })
    const tab = await t.newTab()
    assert.equal(tab.codexProfile, 'vice')
    assert.equal(tab.renderMode, 'block')

    // Never attached: an inject must open it by itself (state after a restart).
    const first = await t.inject(tab.id, 'hello vice\nsecond line')
    assert.equal(first.status, 200, JSON.stringify(first.body))
    await until(() => t.replies().includes('reply:hello vice'), 'the reply file')

    const [call] = t.calls()
    assert.equal(call.opts.sandbox, 'read-only')
    assert.equal(call.opts.model, 'model-x')
    assert.ok(call.opts.config.includes('model_reasoning_effort="high"'), call.opts.config.join(' '))
    assert.equal(call.opts.cd, t.dirs.cwd)
    assert.equal(call.env.CODEX_HOME, t.dirs.codexHome)
    assert.equal(call.env.HTTPS_PROXY, 'http://127.0.0.1:1')
    assert.ok(call.env.PATH.startsWith(`${path.dirname(process.execPath)}:`))
    assert.equal(call.env.HOME, process.env.HOME)
    assert.match(t.replies(), /^## \d\d:\d\d:\d\d · balance 98\.5\n\n> hello vice\n\nreply:hello vice\nsecond line\n/)

    const listed = (await t.request('GET', '/api/sessions')).body.sessions.find((s) => s.tabId === tab.id)
    const threadId = t.store.getTab(t.project.id, tab.id).codexThreadId
    assert.ok(threadId)
    assert.equal(listed.codexThreadId, threadId)
    assert.equal(listed.codexHome, t.dirs.codexHome)
    assert.equal(listed.codexProfile, 'vice')
    assert.equal(listed.busy, false)

    // A browser opening it later gets the balance, and lands on the SDK bridge.
    const ws = t.attach(tab.id)
    const limits = ws.sent.filter((m) => m.type === 'codex-event').map((m) => m.event).find((e) => e.type === 'nanocode:rate-limits')
    assert.equal(limits.balance, 98.5)
    assert.equal(limits.limitReached, false)

    // The next message resumes the same thread, still read-only.
    await t.inject(tab.id, 'again')
    await until(() => t.replies().includes('reply:again'), 'the second reply')
    assert.equal(t.calls()[1].opts.resume, threadId)
    assert.equal(t.calls()[1].opts.sandbox, 'read-only')
  })

  it('queues an inject behind a running turn', async () => {
    const t = await setup()
    const tab = await t.newTab()
    await t.inject(tab.id, 'one FAKE_SLEEP=600')
    await until(() => t.calls().length === 1, 'the first turn')
    await t.inject(tab.id, 'two')
    const listed = (await t.request('GET', '/api/sessions')).body.sessions.find((s) => s.tabId === tab.id)
    assert.deepEqual([listed.busy, listed.queued], [true, 1])
    await until(() => t.replies().includes('reply:two'), 'the queued turn')
    assert.ok(t.replies().includes('reply:one'), 'the running turn was not interrupted')
  })

  it('recognizes the account cap', async () => {
    const t = await setup()
    const tab = await t.newTab()
    const ws = t.attach(tab.id)
    await t.inject(tab.id, 'FAKE_CAP')
    const event = await until(() => ws.sent.find((m) => m.event?.type === 'nanocode:rate-limits')?.event, 'the limit event')
    assert.equal(event.limitReached, true)
    assert.match(event.reason, /spend cap/)
    await until(() => t.replies().includes('spend cap'), 'the failure in the reply file')
  })

  it('refuses the turn when the profile is gone — never runs on the global defaults', async () => {
    const t = await setup({ settings: { codex_path_override: FAKE_CODEX } })
    const tab = await t.newTab()
    const ws = t.attach(tab.id)
    t.store.setSetting('codex_run_profiles', {})
    await t.inject(tab.id, 'hello')
    assert.ok(ws.sent.some((m) => m.type === 'output' && /'vice': not found.*turn not run/.test(m.data)))
    assert.deepEqual(t.calls(), [])
    assert.equal(t.sessionController.codexSessions.get(`${t.project.id}:codex:${tab.id}`).busy, false)
  })

  it('refuses to create a tab with an unknown profile, or a profile on another tab type', async () => {
    const t = await setup()
    const post = (body) => t.request('POST', `/api/projects/${t.project.id}/tabs`, body)
    assert.equal((await post({ type: 'codex', codexProfile: 'nope' })).status, 400)
    assert.equal((await post({ type: 'claude', codexProfile: 'vice' })).status, 400)
    assert.deepEqual(t.store.listTabs(t.project.id), [])
  })
})

describe('codex tabs without a profile', () => {
  it('keep the attach-first rule, the global settings and the plain environment', async () => {
    const t = await setup({ settings: { codex_driver: 'sdk', codex_path_override: FAKE_CODEX, codex_sandbox_mode: 'workspace-write' } })
    const tab = await t.newTab({})
    assert.equal('codexProfile' in tab, false)
    assert.equal((await t.inject(tab.id, 'x')).status, 404)

    const ws = t.attach(tab.id)
    const before = process.env.CODEX_HOME
    process.env.CODEX_HOME = t.dirs.codexHome // so the fake logs its call inside the temp dir
    try {
      await t.inject(tab.id, 'plain')
      await until(() => ws.sent.some((m) => m.event?.type === 'turn.completed'), 'the turn')
    } finally {
      if (before === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = before
    }
    assert.equal(t.calls()[0].opts.sandbox, 'workspace-write')
    await until(() => !t.sessionController.codexSessions.get(`${t.project.id}:codex:${tab.id}`).busy, 'idle')
    assert.equal(ws.sent.some((m) => m.event?.type === 'nanocode:rate-limits'), false)
    assert.equal(t.replies(), '')
  })

  it('restore their history from ~/.codex whatever the server\'s CODEX_HOME says', async () => {
    const t = await setup({ settings: { codex_driver: 'sdk' } })
    const tab = await t.newTab({})
    t.store.updateTabMetadata(t.project.id, tab.id, { codexThreadId: 'thread-1' })
    const dir = path.join(path.dirname(t.dirs.cwd), '.codex', 'sessions', '2026', '01', '02')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'rollout-x-thread-1.jsonl'), JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'earlier reply' } }))
    const before = process.env.CODEX_HOME
    process.env.CODEX_HOME = t.dirs.codexHome
    try {
      t.attach(tab.id)
      const cs = await until(() => t.sessionController.codexSessions.get(`${t.project.id}:codex:${tab.id}`), 'the session')
      assert.match(cs.scrollback, /earlier reply/)
    } finally {
      if (before === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = before
    }
  })
})

describe('codex rate limits', () => {
  it('reads the last balance of the thread, past a long tail and a cut first line', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'nanocode-codex-limits-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const dir = path.join(root, 'sessions', '2026', '01', '02')
    mkdirSync(dir, { recursive: true })
    const line = (balance) => JSON.stringify({
      timestamp: 't', type: 'event_msg',
      payload: { type: 'token_count', rate_limits: { credits: { has_credits: true, unlimited: false, balance } } },
    })
    const filler = JSON.stringify({ type: 'response_item', payload: { text: '"rate_limits" '.repeat(100_000) } })
    writeFileSync(path.join(dir, 'rollout-x-th1.jsonl'), [line('50'), filler, line('40.25'), JSON.stringify({ type: 'end' })].join('\n'))
    assert.equal((await readCodexRateLimits({ codexHome: root, threadId: 'th1' })).balance, 40.25)
    assert.equal(await readCodexRateLimits({ codexHome: root, threadId: 'other' }), null)
  })

  it('tells an unknown balance from an empty one', () => {
    assert.equal(summarizeRateLimits({ credits: { has_credits: true, balance: null } }).balance, null)
    assert.equal(summarizeRateLimits({ credits: { has_credits: true, balance: null } }).limitReached, false)
    assert.equal(summarizeRateLimits({ credits: { has_credits: false, unlimited: false, balance: '0' } }).limitReached, true)
    assert.equal(summarizeRateLimits({ credits: { has_credits: false, unlimited: true } }).limitReached, false)
    assert.equal(summarizeRateLimits({ rate_limit_reached_type: 'workspace' }).reason, 'workspace')
    assert.equal(isCodexLimitMessage('stream disconnected before completion'), false)
  })

  it('shows the balance in the tab header, and the cap as an error', () => {
    const shown = []
    const self = {
      _accumulateSessionInfo: (key, value) => shown.push([key, value.balance]),
      _addSystemBlock: (text) => shown.push(text),
    }
    const push = (event) => CodexBlockRenderer.prototype._handleCodexEvent.call(self, { type: 'nanocode:rate-limits', ...event })
    push({ balance: 98.5, limitReached: false })
    push({ balance: 0, limitReached: true, reason: 'no credits left' })
    assert.deepEqual(shown, [['limits', 98.5], ['limits', 0], '[Error: codex limit reached \u2014 no credits left]'])
  })
})
