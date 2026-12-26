/**
 * CLI driver: no message is lost and no tab stays "busy" without a process.
 * Every case runs the REAL server/index.js on its own port, HOME and data dir
 * with a fake claude (fixtures/cli-lab). What turns each one red is in its name.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lab, sleep } from './fixtures/cli-lab/lab.mjs'
import { createTurnOutbox, messageOrigin, AUTO_INLINE_BYTES } from '../../terminal/turn-outbox.js'

const WebSocket = createRequire(import.meta.url)('ws')
const TREE = fileURLToPath(new URL('../..', import.meta.url))
const M = (i) => `<<msg-${i}>>`
const OWNER = (t) => `【飞书入站·打断】先在飞书回这条\n【飞书入站】\n${t}`
const AUTO = (t) => `【盯里程碑·自动·更新】${t}`

const cases = []
const scenario = (name, fn, opts) => cases.push([name, fn, opts])
async function allSeen(L, marks, ms = 8000) {
  const ok = await L.until(() => marks.every((m) => L.seen().includes(m)), ms)
  assert.ok(ok, `lost: ${marks.filter((m) => !L.seen().includes(m)).join(' ')}`)
}
const idle = async (L, ms = 8000) => assert.ok(await L.until(async () => { const r = await L.row(); return !r.busy && r.queued === 0 }, ms), 'tab did not become idle: ' + JSON.stringify(await L.row()))

// The turn's own message is off the disk: claude has it for good.
const crossedOff = (L) => L.until(() => !readdirSync(join(L.root, 'run/data/outbox', String(L.port))).some((f) => f.endsWith('.json')), 6000)

scenario('200 KB piled up: all arrive, owner first and whole, old notices in a file, nothing on argv', async (L) => {
  L.ctl('hold', 60); await L.say('first ' + M('a')); await L.until(() => L.turns().length === 1, 3000)
  const marks = []; await L.say('【定时提醒】' + M('rem')) // older than every notice, must still stay inline
  for (let i = 0; i < 50; i++) { await L.say(AUTO(M(i) + 'x'.repeat(4000))); marks.push(M(i)) }
  const own = OWNER('主人原话' + M('own') + '长'.repeat(25_000) + M('own-end')); await L.say(own); L.ctl('hold', 0.05)
  await allSeen(L, [...marks, M('own'), M('own-end'), M('rem')]); await idle(L)
  const t = L.turns()[1]
  assert.ok(t.startsWith(own), 'owner message is not first / not whole')
  assert.match(t, /前面还有 \d+ 条较早的自动通知没贴在这里.*\/outbox\/\d+\/spill\//)
  assert.ok(t.includes(M(49)) && t.includes(M('rem')) && !t.includes(M(0)), 'keeps the newest notices and every reminder inline')
  assert.ok(Math.max(...L.rec().filter((r) => r.argvmax).map((r) => r.argvmax)) < 1000)
})
for (const code of ['E2BIG', 'ENOMEM', 'EAGAIN', 'ENOENT']) {
  scenario(`spawn fails with ${code}: free at once, delivered on retry`, async (L) => {
    L.ctl('spawn', { code, n: 1 }); await L.say(M(1))
    let r; await L.until(async () => { r = await L.row(); return r.startError && !r.busy }, 3000)
    assert.equal(r.startError?.attempts, 1); assert.match(r.startError.reason, new RegExp(code)); assert.equal(r.queued, 1)
    await L.say(M(2)); await allSeen(L, [M(1), M(2)]); await idle(L)
    assert.equal((await L.row()).startError, null)
  })
}
scenario('keeps failing: not busy, reason on page and API, message still there, then delivered', async (L) => {
  const ws = new WebSocket(`ws://127.0.0.1:${L.port}/ws/terminal`), got = []
  ws.on('message', (d) => got.push(JSON.parse(d))); await new Promise((r) => ws.once('open', r))
  ws.send(JSON.stringify({ type: 'attach', projectId: L.P, tabId: L.T, sessionType: 'bash', tabType: 'claude' })); await sleep(300)
  L.ctl('spawn', { code: 'E2BIG', n: 2 }); await L.say(M(1))
  assert.ok(await L.until(async () => (await L.row()).startError?.attempts === 2, 3000)); const r = await L.row()
  assert.equal(r.busy, false); assert.equal(r.queued, 1); assert.ok(r.oldestQueuedSec >= 1)
  assert.ok(got.some((m) => m.event?.subtype === 'spawn_error' && /E2BIG.*1 条消息都还在/.test(m.event.text)))
  assert.ok(got.some((m) => m.type === 'turn-health' && m.startError && m.queued === 1))
  await allSeen(L, [M(1)]); ws.close()
})
scenario('dies at start (before / after reading the prompt)', async (L) => {
  L.ctl('die', 1); L.ctl('die2', 1); await L.say(M(1)); await allSeen(L, [M(1)]); await idle(L)
  assert.equal(L.turns().length, 1, 'delivered once')
})
scenario('login token file unreadable, then back', async (L) => {
  const f = join(L.home, 'tok/T5.token'); spawnSync('chmod', ['000', f]); await L.say(M(1))
  assert.ok(await L.until(async () => /exited before starting \(code 97\)/.test((await L.row()).startError?.reason || ''), 3000))
  spawnSync('chmod', ['600', f]); await allSeen(L, [M(1)]); await idle(L)
}, { token: true })
scenario('message lands in the very moment a turn ends (40 rounds)', async (L) => {
  L.ctl('hold', 0.03); const s = []
  for (let i = 0; i < 40; i++) { const n = L.rec().filter((r) => r.kind === 'end').length; s.push(M(`x${i}`), M(`y${i}`)); await L.say(M(`x${i}`)); await L.until(() => L.rec().filter((r) => r.kind === 'end').length > n, 3000, 3); await L.say(M(`y${i}`)) }
  await allSeen(L, s); await idle(L)
})
scenario('"send now" at random moments (60 messages)', async (L) => {
  L.ctl('hold', 0.4); const s = []
  for (let i = 0; i < 60; i++) { s.push(M(i)); await L.say(M(i), i % 2 === 1); await sleep((i * 37) % 200) }
  await allSeen(L, s); await idle(L)
})
scenario('hand-over: /compact is a turn of its own, the stand-down order follows', async (L) => {
  L.ctl('hold', 0.5); await L.say('work ' + M(0)); await sleep(250); await L.say('/compact'); await L.say('【交接·卸任令】' + M(1))
  await allSeen(L, [M(0), M(1)]); assert.deepEqual(L.turns().slice(1), ['/compact', '【交接·卸任令】' + M(1)])
})
for (const when of ['ghost', 'ghost_early']) {
  scenario(`process half-exited, no exit event (${when}): freed by the watchdog, logged`, async (L) => {
    L.ctl(when, 1); await L.say(M(1)); await L.until(() => L.rec().length, 3000); await sleep(400); await L.say(M(2))
    assert.ok(await L.until(async () => { const r = await L.row(); return r.busy && r.pid && r.procAlive === false }, 3000), 'API does not show the dead process')
    await allSeen(L, [M(1), M(2)], 10_000); await idle(L); assert.match(L.log(), /\[claude:watchdog\].*releasing/)
  })
}
scenario('killed process that never reports its exit: written off after 5 s', async (L) => {
  L.ctl('ghost_early', 1); await L.say(M(1)); await L.until(() => L.rec().length, 3000); await sleep(300); await L.say(OWNER(M(2)), true)
  await allSeen(L, [M(1), M(2)], 9000); await idle(L)
})
scenario('kill has no effect at all: written off 5 s after the kill', async (L) => {
  L.ctl('nokill', 1); L.ctl('hold', 60); await L.say(M(0)); await L.until(() => L.turns().length, 3000); rmSync(join(L.home, 'ctl.nokill'))
  const n = L.turns().length; await L.say(OWNER(M(1)), true); assert.ok(await L.until(() => L.turns().length > n, 9000)); await allSeen(L, [M(1)]); L.ctl('hold', 0.05); await idle(L)
})
scenario('killed before the prompt was saved, and the kill has no effect: goes out again', async (L) => {
  L.ctl('nokill', 1); L.ctl('unsaved', 1); await L.say(M(0)); assert.ok(await L.until(() => L.rec().some((r) => r.kind === 'unsaved'), 3000)); rmSync(join(L.home, 'ctl.nokill'))
  await L.say(OWNER(M(1)), true); await allSeen(L, [M(0), M(1)], 10_000); await idle(L)
  process.kill(L.rec()[0].pid, 'SIGKILL')
})
scenario('the written-off process exits later: the running turn is not touched', async (L) => {
  L.ctl('ghost', 1); await L.say(M(0)); await L.until(() => L.turns().length, 3000); await sleep(300); L.ctl('hold', 60); await L.say(M(1))
  assert.ok(await L.until(() => L.turns().length === 2, 9000)); const pid = (await L.row()).pid; process.kill(L.rec()[0].pid, 'SIGKILL'); await sleep(700)
  const r = await L.row(); assert.equal(r.busy, true); assert.equal(r.pid, pid); assert.equal(r.procAlive, true); L.ctl('hold', 0.05); await idle(L)
})
scenario('another server takes the session: waiting messages stay, delivered once it is ours again', async (L) => {
  L.ctl('hold', 60); await L.say(M(0)); assert.ok(await crossedOff(L)); await L.say(M(1))
  const dir = join(L.home, '.nanocode/session-locks'); const f = join(dir, readdirSync(dir).find((x) => x.includes(L.sid)))
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), pid: process.pid, port: 1 }))
  assert.ok(await L.until(() => L.log().includes('lock stolen by'), 9000)); L.ctl('hold', 0.05)
  assert.ok(await L.until(async () => !(await L.row()).busy, 9000)); await sleep(500); assert.equal(L.turns().length, 1, 'ran a turn on a session it does not own'); assert.equal((await L.row()).queued, 1)
  await L.say(M(2)); await allSeen(L, [M(1), M(2)])
})
scenario('service killed with messages waiting: delivered after restart, no browser', async (L) => {
  L.ctl('hold', 60); await L.say(M(0)); assert.ok(await crossedOff(L)); await L.say(M(1)); await L.say(OWNER(M(2)))
  await L.kill(); L.ctl('hold', 0.05); await L.start({ ensure: false }); await allSeen(L, [M(1), M(2)])
  assert.equal(L.turns().filter((t) => t.includes(M(0))).length, 1, 'a begun turn is not sent twice')
})
scenario('typed on the page while busy (stored on the tab): delivered when the turn ends', async (L) => {
  L.ctl('hold', 0.6); await L.say(M(0)); await sleep(200)
  await L.post(`/api/projects/${L.P}/tabs/${L.T}/queue`, { queue: [M('typed')] }, 'PUT'); await allSeen(L, [M('typed')]); await idle(L)
})
scenario('Stop before the turn began drops that message, keeps the queued one', async (L) => {
  L.ctl('hold', 3); await L.say(M(0)); await L.until(() => L.turns().length, 3000); await L.say(M(1))
  await L.post(`/api/projects/${L.P}/tabs/${L.T}/interrupt`, {}); L.ctl('hold', 0.05); await allSeen(L, [M(1)]); await idle(L)
})
scenario('wall clock stepped back 3 s twice a second: nothing stuck, nothing lost', async (L) => {
  L.ctl('hold', 0.2); const s = []
  for (let i = 0; i < 40; i++) { s.push(M(i)); if (i === 10) L.ctl('die', 1); if (i === 20) L.ctl('spawn', { code: 'E2BIG', n: 1 }); if (i === 30) L.ctl('ghost', 1); await L.say(M(i), i % 3 === 0); await sleep(80); const r = await L.row(); assert.ok((r.oldestQueuedSec ?? 0) >= 0 && (r.lastOutputAgeSec ?? 0) >= 0) }
  await allSeen(L, s, 15_000); await idle(L)
}, { env: { LAB_CLOCK: '1' } })

describe('claude CLI driver: nothing lost, never busy without a process', { concurrency: 8 }, () => {
  for (const [name, fn, opts] of cases) it(name, async () => { const L = await lab(TREE, name.replace(/\W+/g, '-').slice(0, 24), opts); try { await fn(L) } catch (e) { e.message += '\n' + L.log().split('\n').slice(-12).join('\n'); throw e } finally { await L.stop() } })
})

describe('turn outbox', () => {
  it('tells owner, automatic and other messages apart', () => {
    assert.equal(messageOrigin(OWNER('x\n[史官简报 10:00]')), 'owner')
    for (const t of ['[史官简报 18:33]\n…', '‼️【异常禀报】求援 A；B（打断谈话）\n[史官简报 18:33]', AUTO('x')]) assert.equal(messageOrigin(t), 'auto')
    for (const t of ['/compact', '【交接·卸任令】x', '【定时提醒·每天】x', '看一下 [史官简报 18:33]']) assert.equal(messageOrigin(t), 'other')
  })
  it('a path is not a slash command', () => {
    const o = createTurnOutbox(); o.add('k', '/home/me/x 看一下', 'owner'); o.add('k', 'b', 'other'); assert.equal(o.nextBatch('k').ids.length, 2)
  })
  it('without a disk everything stays inline', () => {
    const o = createTurnOutbox(); for (let i = 0; i < 3; i++) o.add('k', 'y'.repeat(AUTO_INLINE_BYTES), 'auto'); assert.equal(o.nextBatch('k').text.length, 3 * AUTO_INLINE_BYTES + 4)
  })
})

describe('server log file', () => {
  it('keeps the last words of a process that exits at once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nc-log-')); const mod = new URL('../log-file.js', import.meta.url).href
    spawnSync(process.execPath, ['--input-type=module', '-e', `import {installLogFile} from ${JSON.stringify(mod)}; installLogFile({dir:${JSON.stringify(dir)}}); console.error('why-it-died'); process.exit(3)`])
    assert.match(readFileSync(join(dir, 'nanocode.log'), 'utf8'), /why-it-died/); rmSync(dir, { recursive: true })
  })
  it('rotates by size, deletes only by age, keeps every line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nc-log-')); const old = join(dir, 'nanocode-20200101.log'), recent = join(dir, 'nanocode-20200102.log')
    writeFileSync(old, 'old'); writeFileSync(recent, 'recent'); const day = 86400; const t = Date.now() / 1000; utimesSync(old, t - 15 * day, t - 15 * day); utimesSync(recent, t - 8 * day, t - 8 * day)
    const mod = new URL('../log-file.js', import.meta.url).href
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import {installLogFile} from ${JSON.stringify(mod)}; installLogFile({dir:${JSON.stringify(dir)},maxBytes:2000}); for(let i=0;i<200;i++){console.log('line-'+i+'-'); if(i%10===0) await new Promise(r=>setTimeout(r,3))} console.error('last-words')`], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr); const files = readdirSync(dir); const all = files.map((f) => readFileSync(join(dir, f), 'utf8')).join('')
    for (let i = 0; i < 200; i++) assert.ok(all.includes(`line-${i}-`), `line ${i} missing`)
    assert.ok(all.includes('last-words')); assert.ok(files.length > 3, 'did not rotate'); assert.ok(!existsSync(old) && existsSync(recent))
    assert.equal(statSync(join(dir, 'nanocode.log')).mode & 0o777, 0o600); rmSync(dir, { recursive: true })
  })
})
