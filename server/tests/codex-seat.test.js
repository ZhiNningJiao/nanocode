/**
 * A codex tab as a secretary's seat, end to end on an isolated server: what
 * GET /api/sessions says about it, that "busy" always ends — codex does not start,
 * dies at once, hangs, or goes on talking after it was cut off — and that it takes
 * messages after a restart without anybody opening it.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { lab, sleep } from './fixtures/cli-lab/lab.mjs'
import { teamsLab } from './fixtures/codex-teams/teams-lab.mjs'
import { setupSuite } from './fixtures/suite-hooks.mjs'
import { childrenOf, killTree } from '../../terminal/process-tree.js'

const TREE = resolve(import.meta.dirname ?? new URL('.', import.meta.url).pathname, '../..')
const CODEX = join(TREE, 'server/tests/fixtures/codex-teams/naughty_codex.mjs')
const running = (pid) => existsSync(`/proc/${pid}`)

describe('a codex seat', { concurrency: true }, () => {
  let L, n = 0
  setupSuite(async () => {
    L = await lab(TREE, 'seat')
    const profile = (codexPath, env = {}) => ({ codexPath, codexHome: join(L.root, 'seat-home'), sandbox: 'danger-full-access', model: 'gpt-6.3-astra', effort: 'high', env })
    mkdirSync(join(L.root, 'seat-home'))
    writeFileSync(join(L.root, 'not-executable'), '#!/bin/sh\n'); chmodSync(join(L.root, 'not-executable'), 0o644)
    await L.post('/api/settings', { key: 'codex_run_profiles', value: {
      seat: profile(CODEX), missing: profile('/nonexistent/codex'), refused: profile(join(L.root, 'not-executable')), dies: profile(CODEX, { DIE_AT_START: '1' }),
    } }, 'PUT')
  }, () => L?.stop())

  const seat = async (codexProfile = 'seat') => {
    const label = `T${++n}A 秘书`
    const tab = await L.post(`/api/projects/${L.P}/tabs`, { type: 'codex', label, codexProfile })
    const S = { id: tab.id, label, key: `${L.P}:codex:${tab.id}`, url: `/api/projects/${L.P}/tabs/${tab.id}` }
    S.row = async () => (await L.get('/api/sessions')).sessions.find((s) => s.sessionKey === S.key)
    S.say = (text, sendNow = false) => L.post(`/api/sessions/${encodeURIComponent(S.key)}/inject`, { text, sendNow })
    S.idle = (ms = 15_000) => L.until(async () => { const r = await S.row(); return r && !r.busy && !r.queued ? r : null }, ms)
    S.busy = (ms = 5000) => L.until(async () => { const r = await S.row(); return r?.busy && r.pid && r.lastOutputAgeSec != null ? r : null }, ms)
    S.force = () => L.post(`${S.url}/interrupt?force=1`, {})
    S.text = async () => { const { default: WebSocket } = await import('ws'); const ws = new WebSocket(`ws://127.0.0.1:${L.port}/ws/terminal`); let s = ''; ws.on('message', (m) => { s += m }); ws.on('open', () => ws.send(JSON.stringify({ type: 'attach', projectId: L.P, sessionType: 'bash', tabType: 'codex', tabId: S.id, cols: 80, rows: 24 }))); await sleep(500); ws.close(); return s }
    return S
  }

  it('says what it is doing in the words of the claude tabs', async () => {
    const S = await seat()
    await S.say('hang')
    await S.say('one'); await S.say('two')
    const r = await S.busy()
    assert.deepEqual([r.type, r.tabId, r.tabLabel, r.codexProfile, r.codexHome, r.busy, r.queued, r.procAlive, r.lastError], ['codex', S.id, S.label, 'seat', join(L.root, 'seat-home'), true, 2, true, null])
    assert.ok(running(r.pid)); assert.ok(Math.abs(Date.parse(r.turnStartedAt) - Date.now()) < 10_000)
    await sleep(2200)
    assert.ok((await S.row()).lastOutputAgeSec >= 2)
    await S.force()
    const idle = await S.idle()
    assert.deepEqual([idle.pid, idle.procAlive, idle.turnStartedAt, idle.lastOutputAgeSec, idle.lastError], [null, false, null, null, null], 'being cut off is no failure')
    assert.equal(idle.codexThreadId, '00000000-0000-4000-8000-000000000001')
  })

  it('keeps the words of a failed turn until the next good one', async () => {
    const S = await seat()
    await S.say('fail')
    const { lastError } = await S.idle()
    assert.equal(lastError.text, 'usage limit reached'); assert.ok(Date.parse(lastError.at))
    await S.say('hang'); await S.busy(); await S.force()
    assert.equal((await S.idle()).lastError.text, 'usage limit reached')
    await S.say('fine')
    assert.equal((await S.idle()).lastError, null)
  })

  for (const [profile, says] of [['missing', /ENOENT/], ['refused', /EACCES/], ['dies', /cannot read config\.toml/]]) {
    it(`codex cannot work (${profile}): free again, says why, what waited is not stuck`, async () => {
      const S = await seat(profile)
      await S.say('x'.repeat(200_000)); await S.say('next') // more than a pipe holds: nobody reads it
      const r = await S.idle(5000)
      assert.ok(r, 'still busy'); assert.match(r.lastError.text, says)
      assert.deepEqual(await S.force(), { ok: true, was_busy: false })
    })
  }

  it('hangs: force frees it at once, kills it with its commands, and sends what waited', async () => {
    const S = await seat()
    await S.say('hang')
    const { pid } = await S.busy()
    const sleeper = Number(await L.until(async () => /sleep pid=(\d+)/.exec(await S.text())?.[1], 5000))
    assert.ok(running(sleeper))
    await S.say('first'); await S.say('second')
    const t0 = Date.now()
    assert.deepEqual(await S.force(), { ok: true, was_busy: true, killed_pid: pid })
    assert.ok(await S.idle(3000), 'free and done within 3 s'); assert.ok(Date.now() - t0 < 3000)
    assert.ok(!running(pid) && !running(sleeper))
    assert.match(await S.text(), /echo first\\n\\nsecond/)
  })

  it('goes on talking after it was cut off: nobody listens, the new turn stays busy and is not blamed', async () => {
    const S = await seat()
    await S.say('ghost'); await S.busy(); await sleep(200)
    await S.say('hang') // the new turn, busy until we say so
    await S.force()
    const now = await S.busy()
    await sleep(3000) // the old one has talked, failed and ended by now
    const later = await S.row()
    assert.deepEqual([later.busy, later.pid, later.lastError], [true, now.pid, null])
    assert.doesNotMatch(await S.text(), /GHOST/)
    await S.force(); await S.idle()
  })

  it('dies with its output held open by another: free by itself', async () => {
    const S = await seat()
    await S.say('orphan'); await S.say('after')
    const r = await S.idle(12_000)
    assert.ok(r, 'still busy'); assert.match(await S.text(), /is gone[\s\S]*echo after/)
  })

  it('does not stop when asked nicely: killed after a while, by itself', async () => {
    const S = await seat()
    await S.say('hang'); const { pid } = await S.busy()
    await S.say('after')
    assert.equal((await L.post(`${S.url}/interrupt`, {})).ok, true)
    assert.ok(await S.idle(14_000), 'still busy'); assert.ok(!running(pid)); assert.match(await S.text(), /echo after/)
  })

  it('an ordinary codex tab that nobody opened: force is harmless', async () => {
    const tab = await L.post(`/api/projects/${L.P}/tabs`, { type: 'codex' })
    assert.deepEqual(await L.post(`/api/projects/${L.P}/tabs/${tab.id}/interrupt?force=1`, {}), { ok: true, was_busy: false })
  })
})

describe('a codex seat after a restart', () => {
  it('is back on one call, twice is fine, and takes messages', async () => {
    const L = await lab(TREE, 'seatback')
    try {
      await L.post('/api/settings', { key: 'codex_run_profiles', value: { seat: { codexPath: CODEX, codexHome: L.root, sandbox: 'danger-full-access' } } }, 'PUT')
      const tab = await L.post(`/api/projects/${L.P}/tabs`, { type: 'codex', label: 'S1 秘书', codexProfile: 'seat' })
      const key = `${L.P}:codex:${tab.id}`, row = async () => (await L.get('/api/sessions')).sessions.find((s) => s.sessionKey === key)
      const open = () => L.post(`/api/projects/${L.P}/tabs/${tab.id}/codex-session`, {})
      await L.kill(); await L.start({ ensure: false }); await L.until(() => fetch(`http://127.0.0.1:${L.port}/api/health`).then(() => true, () => false), 15_000)
      assert.equal(await row(), undefined)
      const r = await open()
      assert.deepEqual([r.ok, r.created, r.sessionKey], [true, true, key])
      assert.equal((await open()).created, false)
      assert.deepEqual([(await row()).busy, (await row()).tabLabel], [false, 'S1 秘书'])
      await L.post(`/api/sessions/${encodeURIComponent(key)}/inject`, { text: 'hello' })
      assert.ok(await L.until(async () => { const s = await row(); return !s.busy && s.codexThreadId }, 8000))
      assert.equal((await L.post(`/api/projects/${L.P}/tabs/${L.T}/codex-session`, {})).ok, false, 'a claude tab')
    } finally { await L.stop() }
  })
})

describe('codex seats on ChatGPT teams', () => {
  it('usage goes to the team; what waits is sent as one and survives a restart; the page is told; no seats file = no seats', async () => {
    const X = await teamsLab(TREE, 'seats', { builtin: false, byTool: [{ name: 'Acme', token: 'at-ok-aaaa' }, { name: 'research', login: 'rsch' }] })
    let left = []
    try {
      await Promise.all(['team-1', 'team-2'].map((id) => X.done(id)))
      const config = JSON.parse(readFileSync(X.config, 'utf8')), file = join(X.dir, 'seats.json'), homes = {}
      for (const [seat, team] of [['S1', 'team-2'], ['S2', 'team-1']]) { homes[seat] = join(X.dir, seat); mkdirSync(homes[seat]); symlinkSync(join(X.root, team, 'auth.json'), join(homes[seat], 'auth.json')) }
      const common = { sandbox: 'danger-full-access', model: 'gpt-6.3-astra', effort: 'high', env: config.env }
      await X.call('PUT', '/api/settings', { key: 'codex_run_profiles', value: { 'seat-S1': { ...common, codexPath: config.codexPath, codexHome: homes.S1 }, 'seat-S2': { ...common, codexPath: CODEX, codexHome: homes.S2 } } })
      assert.deepEqual((await X.call('GET', '/api/codex/seats')).body, { seats: [] }, 'no file yet')
      writeFileSync(X.config, JSON.stringify({ ...config, seats: file })); await X.restart()
      assert.deepEqual((await X.call('GET', '/api/codex/seats')).body, { seats: [] }, 'named, but not there')
      const t1 = await X.openTab('seat-S1'), t3 = await X.openTab('seat-S2')
      writeFileSync(file, JSON.stringify({ S1: { engine: 'codex', team: 'team-2', name: 'research', profile: 'seat-S1', home: homes.S1, tab: t1.id }, S2: { engine: 'codex', team: 'team-1', name: 'Acme', profile: 'seat-S2', home: homes.S2, tab: t3.id }, S3: { engine: 'agy', name: 'gemini', tab: 'x' } }))
      const seats = async () => (await X.call('GET', '/api/codex/seats')).body.seats
      assert.deepEqual((await seats()).map((s) => [s.seat, s.engine, s.team, s.workspace, s.limits?.balance]), [['S1', 'codex', 'team-2', 'Acme-rsch', 321.5], ['S2', 'codex', 'team-1', 'Acme-aaaa', 321.5], ['S3', 'agy', undefined, null, undefined]])
      assert.deepEqual((await X.team('team-2')).seats, ['S1'])

      if (!process.env.NANOCODE_TEST_CODEX) { // the balance as the seat's own turn left it
        writeFileSync(join(X.net, 'now-rsch'), 'empty')
        await X.say(t1.id, 'hello')
        assert.equal((await X.team('team-2')).limits.limitReached, true)
        assert.equal((await X.session(t1.id)).lastError.text.includes('usage limit'), true)
      }

      const row = () => X.session(t3.id), say = (text) => X.L.post(`/api/sessions/${encodeURIComponent(`${X.P}:codex:${t3.id}`)}/inject`, { text })
      await say('slow'); await say('three'); await say('four')
      assert.ok(await X.L.until(async () => { const r = await row(); return r && !r.busy && !r.queued ? r : null }, 8000))
      assert.match(await X.wsText(t3.id), /echo three\\n\\nfour/, 'both in one turn')
      await say('hang'); await say('one'); await say('two')
      left = await X.L.until(async () => { const pid = (await row())?.pid, kids = pid ? childrenOf(pid) : []; return kids.length ? [pid, ...kids] : null }, 5000)
      await X.restart()
      const s = await X.L.until(async () => { const r = await row(); return r && !r.busy && r.codexThreadId ? r : null }, 8000)
      assert.ok(s, 'sent after the restart, nobody opened the tab'); assert.equal(s.queued, 0)
      assert.match(await X.wsText(t3.id), /echo one\\n\\ntwo/)
      await X.restart(); await sleep(500)
      assert.equal(await row(), undefined, 'and not once more')
      // A restart while that is being answered: it was sent, it is not sent again.
      await say('slow a'); await say('slow b'); await X.restart()
      assert.ok(await X.L.until(async () => (await row())?.busy, 3000)); await X.restart(); await sleep(500)
      assert.equal(await row(), undefined, 'not sent twice')
      rmSync(file); assert.deepEqual(await seats(), [])
    } finally {
      for (const pid of left ?? []) if (running(pid)) killTree(pid) // its command is an orphan once codex is gone
      await X.stop()
    }
  })
})
