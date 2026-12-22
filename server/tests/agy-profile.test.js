/**
 * Run profiles with `engine: "agy"`: a codex-type tab whose turns are answered by
 * Google's Antigravity CLI, always read-only. Everything goes through the real
 * routes, session controller and driver; only the agy program is a stand-in.
 */
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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
import { agyQuotaBuckets, isAgyLimitMessage, summarizeAgyQuota } from '../../terminal/agy-quota.js'

const here = (p) => fileURLToPath(new URL(p, import.meta.url))
const FAKE_AGY = here('./fixtures/fake-agy.mjs')
const USAGE = { groups: [
  { name: 'Gemini Models', buckets: [
    { id: 'gemini-5h', remaining_fraction: 0.82, reset_time: '2026-12-22T18:00:00Z', reset_in_seconds: 100 },
    { id: 'gemini-weekly', remaining_fraction: 0.93, reset_time: '2026-12-27T18:00:00Z' },
  ] },
  { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', remaining_fraction: 0.01 }] },
] }
const cleanups = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()() })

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

async function setup(profile = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nanocode-agy-profile-'))
  const [cwd, agyHome, replyDir] = ['work', 'agy_home', 'replies'].map((d) => path.join(root, d))
  mkdirSync(cwd); mkdirSync(agyHome)
  writeFileSync(path.join(agyHome, 'usage.json'), JSON.stringify(USAGE))
  const store = createStore(':memory:')
  // Global codex settings must never leak into an agy turn.
  for (const [k, v] of Object.entries({ codex_model: 'gpt-x', codex_effort: 'xhigh', codex_sandbox_mode: 'danger-full-access', codex_path_override: '/bin/false' })) store.setSetting(k, v)
  store.setSetting('codex_run_profiles', { gem: {
    engine: 'agy', agyPath: FAKE_AGY, agyHome, sandbox: 'read-only', model: 'gemini-4-neon-high',
    readPaths: ['/rules'], pathPrepend: [path.dirname(process.execPath)], replyDir, ...profile,
  } })
  const project = store.createProject('p', cwd)
  const { router, handleTerminalWs, sessionController } = createTerminalRoutes(store, { home: root })
  const app = express()
  app.use(express.json()); app.use(router)
  const server = createServer(app)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  cleanups.push(async () => {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  const request = async (method, url, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
    return { status: res.status, body: await res.json() }
  }
  const created = await request('POST', `/api/projects/${project.id}/tabs`, { type: 'codex', label: 'g', codexProfile: 'gem' })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const tabId = created.body.id
  const key = `${project.id}:codex:${tabId}`
  const inject = (text, sendNow = false) => request('POST', `/api/sessions/${encodeURIComponent(key)}/inject`, { text, sendNow })
  const attach = () => {
    const ws = new MockWs()
    handleTerminalWs(ws)
    ws.emit('message', JSON.stringify({ type: 'attach', projectId: project.id, sessionType: 'bash', tabId, cols: 80, rows: 24 }))
    return ws
  }
  const calls = () => {
    const file = path.join(agyHome, 'calls.jsonl')
    return existsSync(file) ? readFileSync(file, 'utf-8').trim().split('\n').map((l) => JSON.parse(l)) : []
  }
  const replies = () => (existsSync(replyDir) ? readdirSync(replyDir).map((f) => readFileSync(path.join(replyDir, f), 'utf-8')).join('') : '')
  const listed = async () => (await request('GET', '/api/sessions')).body.sessions.find((s) => s.sessionKey === key)
  const events = (ws) => ws.sent.filter((m) => m.type === 'codex-event').map((m) => m.event)
  return { store, project, tabId, cwd, agyHome, request, inject, attach, calls, replies, listed, events, session: () => sessionController.codexSessions.get(key) }
}

describe('agy run profile: settings', () => {
  const good = { engine: 'agy', agyPath: '/a/agy', agyHome: '/a/home', sandbox: 'read-only' }
  const resolve = (p) => resolveCodexProfile({ getSetting: () => ({ p }) }, 'p')

  it('refuses anything that is not a read-only agy profile', () => {
    for (const [p, why] of [
      [{ ...good, engine: 'gemini' }, /engine must be one of codex, agy/],
      [{ ...good, engine: 'toString' }, /engine must be one of/],
      [{ ...good, sandbox: 'workspace-write' }, /sandbox must be one of read-only/],
      [{ ...good, sandbox: 'danger-full-access' }, /sandbox must be one of read-only/],
      [{ ...good, agyHome: 'home' }, /agyHome must be an absolute path/],
      [{ ...good, codexHome: '/c' }, /unknown field codexHome/],
      [{ ...good, readPaths: ['rel'] }, /readPaths must be a list of absolute paths/],
      [{ ...good, env: { HOME: '/x' } }, /set HOME with agyHome/],
      [{ codexPath: '/c', codexHome: '/h', sandbox: 'read-only', readPaths: ['/x'] }, /unknown field readPaths/],
    ]) assert.throws(() => resolve(p), why, JSON.stringify(p))
  })

  it('gives agy its own HOME', () => {
    const env = codexProfileEnv(resolve({ ...good, env: { SECRET: null } }), { HOME: '/owner', PATH: '/bin', SECRET: 's' })
    assert.deepEqual(env, { HOME: '/a/home', PATH: '/bin' })
  })
})

describe('agy run profile: a tab end to end', () => {
  it('runs read-only, shows what is left, writes the reply down, resumes the conversation — no browser', async () => {
    const t = await setup()
    await t.inject('/hello\nsecond line')
    await until(() => t.replies().includes('second line'), 'the reply file')
    const [call] = t.calls()
    assert.equal(call.prompt, '/hello\nsecond line')
    assert.equal(call.opts['disable-slash-commands'], true)
    assert.equal(call.opts.model, 'gemini-4-neon-high')
    assert.equal(call.opts.effort, undefined, 'the global codex effort leaked in')
    assert.equal(call.opts.conversation, undefined)
    assert.equal(call.cwd, t.cwd)
    assert.equal(call.env.HOME, t.agyHome)
    assert.equal(call.settings.agentMode, '')
    assert.equal(call.settings.toolPermission, 'request-review')
    assert.equal(call.settings.useG1Credits, false)
    assert.deepEqual(call.settings.permissions, {
      allow: ['read_file(/rules)'], deny: ['write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'],
    })
    // 82: the tighter Gemini window; the 1 % left on other vendors' models is not ours.
    assert.match(t.replies(), /^## \d\d:\d\d:\d\d · balance 82\.0%\n\n> \/hello\n\nreply:\/hello\nsecond line\n/)

    const listed = await t.listed()
    const id = t.store.getTab(t.project.id, t.tabId).codexThreadId
    assert.match(id, /^conv-/)
    assert.deepEqual([listed.codexThreadId, listed.codexHome, listed.codexProfile, listed.busy], [id, null, 'gem', false])

    await t.inject('again')
    await until(() => t.replies().includes('reply:again'), 'the second reply')
    assert.equal(t.calls()[1].opts.conversation, id)
    assert.deepEqual(t.calls()[1].settings, call.settings)

    await t.request('POST', `/api/projects/${t.project.id}/tabs/${t.tabId}/codex/new-thread`)
    await t.inject('fresh')
    await until(() => t.replies().includes('reply:fresh'), 'the third reply')
    assert.equal(t.calls()[2].opts.conversation, undefined)
  })

  it('shows tool calls, refused ones as failed, and logs only the final answer', async () => {
    const t = await setup()
    const ws = t.attach()
    await t.inject('FAKE_TOOL')
    await until(() => t.replies().includes('reply:FAKE_TOOL'), 'the reply')
    assert.equal(t.replies().includes('looking'), false)
    const tools = t.events(ws).filter((e) => e.type === 'item.completed' && e.item.type === 'command_execution').map((e) => e.item)
    assert.deepEqual(tools.map((i) => i.exit_code), [0, 1])
    assert.equal(tools[0].command, 'view_file {"AbsolutePath":"/x/rules.md"}')
    assert.ok(tools[0].aggregated_output.length < 2100)
    assert.match(tools[1].aggregated_output, /PERMISSION_DENIED: denied by rule/)
    assert.deepEqual(t.events(ws).find((e) => e.type === 'turn.completed').usage, { input_tokens: 30, cached_input_tokens: 20, output_tokens: 4 })
  })

  it('queues behind a running turn; "send now" interrupts it and delivers', async () => {
    const t = await setup()
    await t.inject('one FAKE_SLEEP=500')
    await until(() => t.calls().length === 1, 'the first turn')
    await t.inject('two')
    const s = await t.listed()
    assert.deepEqual([s.busy, s.queued], [true, 1])
    await until(() => t.replies().includes('reply:two'), 'the queued turn')
    assert.ok(t.replies().includes('reply:one'))

    await t.inject('three FAKE_SLEEP=60000')
    await until(() => t.calls().length === 3, 'the long turn')
    const sentNow = Date.now()
    await t.inject('four', true)
    await until(() => t.replies().includes('reply:four'), 'the message sent now')
    assert.ok(Date.now() - sentNow < 4000, 'agy must get SIGINT right away, not only the late SIGKILL')
    assert.match(t.replies(), /> three FAKE_SLEEP=60000\n\n\[Error: interrupted\]/)
    assert.throws(() => process.kill(t.calls()[2].pid, 0), /ESRCH/, 'the interrupted agy is still running')
  })

  it('kills an agy that ignores the interrupt', async () => {
    const t = await setup()
    await t.inject('FAKE_IGNORE_INT FAKE_SLEEP=60000')
    await until(() => t.calls().length === 1, 'the turn')
    await new Promise((r) => setTimeout(r, 150))
    await t.inject('next', true)
    await until(() => t.replies().includes('reply:next'), 'the next turn')
    assert.throws(() => process.kill(t.calls()[0].pid, 0), /ESRCH/)
  })

  it('reports a used-up quota, a missing login, a crash and a lost conversation as errors', async () => {
    const t = await setup()
    const ws = t.attach()
    await t.inject('FAKE_CAP')
    const limit = await until(() => t.events(ws).find((e) => e.type === 'nanocode:rate-limits'), 'the limit event')
    assert.deepEqual([limit.limitReached, limit.reason], [true, 'Individual quota reached. Resets in 3h.'])
    await until(() => t.replies().includes('Individual quota reached'), 'the cap in the reply file')

    await t.inject('FAKE_CRASH')
    await until(() => /agy exited \(7\) without a result: panic: boom/.test(t.replies()), 'the crash')

    t.store.updateTabMetadata(t.project.id, t.tabId, { codexThreadId: 'gone' })
    t.session().codexThreadId = 'gone'
    await t.inject('x')
    await until(() => /conversation "gone" not found/.test(t.replies()), 'the lost conversation')

    writeFileSync(path.join(t.agyHome, 'signed_out'), '')
    await t.inject('y')
    await until(() => /authentication failed or timed out/.test(t.replies()), 'the missing login')
    assert.ok(ws.sent.some((m) => m.type === 'output' && /reading the agy balance failed: .*authentication required/.test(m.data)))
    assert.equal(t.session().busy, false)
  })

  it('reports a program that cannot be started', async () => {
    const t = await setup({ agyPath: '/nonexistent/agy' })
    await t.inject('x')
    await until(() => /ENOENT/.test(t.replies()), 'the error')
    assert.equal(t.session().busy, false)
  })
})

describe('agy quota', () => {
  it('finds the buckets wherever they sit, and keeps unknown unknown', () => {
    assert.deepEqual(agyQuotaBuckets({ quota: { 'gemini-weekly': { remaining_fraction: 0.5, reset_time: 't' } } }), [{ name: 'quota / gemini-weekly', percentLeft: 50, resetTime: 't' }])
    for (const report of [{}, { quota: { 'gemini-weekly': { reset_time: 't' } } }, { b: [{ id: 'gemini-5h', remaining_fraction: 0, disabled: true }] }]) {
      assert.deepEqual([summarizeAgyQuota(report).balance, summarizeAgyQuota(report).limitReached], [null, false])
    }
    const spent = summarizeAgyQuota({ b: [{ id: 'gemini-5h', remaining_fraction: 0 }, { id: 'gemini-weekly', remaining_fraction: 0.4 }] })
    assert.deepEqual([spent.balance, spent.limitReached, spent.reason], [0, true, 'b / gemini-5h used up'])
    assert.equal(isAgyLimitMessage('stream disconnected'), false)
  })

  it('writes the one-line file the scripts read', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'nanocode-agy-quota-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const out = path.join(root, 'quota.txt')
    const probe = () => execFileSync(process.execPath, [here('../../terminal/agy-quota.js'), '--agy', FAKE_AGY, '--home', root, '--write', out], { encoding: 'utf-8' })
    writeFileSync(path.join(root, 'usage.json'), JSON.stringify(USAGE))
    probe()
    assert.match(readFileSync(out, 'utf-8'), /^\d\d-\d\d \d\d:\d\d AGY: verdict=OK balance=82 reset=2026-12-22T18:00:00Z\n$/)
    writeFileSync(path.join(root, 'usage.json'), JSON.stringify({ x: { remaining_fraction: 0.1999 } }))
    assert.match(probe(), /verdict=NEAR_LIMIT balance=19 /)
    writeFileSync(path.join(root, 'usage.json'), '{}')
    assert.match(probe(), /verdict=NO_DATA balance=\? /)
    writeFileSync(path.join(root, 'signed_out'), '')
    assert.match(probe(), /verdict=ERROR balance=\? error=.*authentication required/)
  })
})
