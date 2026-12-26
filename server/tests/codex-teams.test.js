/**
 * ChatGPT teams for codex tabs, end to end on an isolated server: every way a
 * pasted token can fail, where the token may and may not be, and a conversation
 * that moves from team to team. Runs on fake_codex.mjs; with
 * NANOCODE_TEST_CODEX=<codex 0.177+> the same tests run on the real program.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { teamsLab } from './fixtures/codex-teams/teams-lab.mjs'
import { checkCodexLogin } from '../../terminal/codex-team-check.js'
import { lab, sleep } from './fixtures/cli-lab/lab.mjs'
import { setupSuite } from './fixtures/suite-hooks.mjs'

const TREE = resolve(import.meta.dirname ?? new URL('.', import.meta.url).pathname, '../..')
const REAL = !!process.env.NANOCODE_TEST_CODEX
const filesUnder = (dir) => readdirSync(dir, { recursive: true }).map((f) => join(dir, f)).filter((f) => lstatSync(f).isFile())

describe('ChatGPT teams', { concurrency: true }, () => {
  let X
  setupSuite(async () => { X = await teamsLab(TREE, 'teams') }, () => X?.stop())

  const cases = [
    ['ok', 'at-ok-k001', /能用 Astra 6\.3/, null, true],
    ['wrong', 'at-unknown-k002', /贴错了/, /access-tokens/, false],
    ['wrong', ['sk', 'proj', 'example'].join('-'), /贴错了/, /access-tokens/, false],
    ['wrong', 'hello', /贴错了/, /access-tokens/, false],
    ['expired', 'at-expired-k003', /过期了/, /access-tokens/, false],
    ['revoked', 'at-revoked-k004', /失效了/, /access-tokens/, false],
    ['localoff', 'at-localoff-k005', /没打开本机 Codex/, /admin\/permissions/, true],
    ['noastra', 'at-noastra-k006', /用不了 Astra 6\.3/, /chatgpt\.com\/admin/, true],
    ['empty', 'at-empty-k007', /额度用完了/, /admin\/billing/, true],
  ]
  for (const [kind, token, says, where, kept] of cases) {
    it(`${token.slice(0, 14)} → ${kind}`, async () => {
      const t = await X.paste(`case ${token}`, token)
      assert.equal(t.check.kind, kind)
      assert.equal(t.check.ok, kind === 'ok')
      assert.match(t.check.say, says)
      if (where) assert.match(t.check.where, where)
      assert.equal(t.last4, kept ? token.slice(-4) : null)
      if (kind === 'ok') { assert.equal(t.limits.balance, 321.5); assert.equal(t.daysLeft, 30); assert.ok(t.models.some((m) => m.slug === 'gpt-6.3-astra')) }
      if (!kept) { // nothing on disk, and "try again" says why there is nothing to try
        assert.ok(!existsSync(join(X.root, t.id, 'auth.json')) && !existsSync(join(X.root, t.id, 'token')))
        assert.equal((await X.call('POST', `/api/codex/teams/${t.id}/check`)).status, 409)
      }
    })
  }

  it('the login of this host comes first, as a link to the one real file', async () => {
    const t = await X.done('host')
    assert.equal((await X.teams())[0].id, 'host')
    assert.equal(t.check.kind, 'ok')
    assert.equal(readlinkSync(join(X.root, 'host/auth.json')), realpathSync(join(X.win, 'auth.json')))
    for (const [m, p] of [['DELETE', ''], ['POST', '/token']]) assert.equal((await X.call(m, `/api/codex/teams/host${p}`, { token: 'at-ok-zzzz' })).status, 400)
  })

  it('bad input is refused in words', async () => {
    for (const [body, says] of [[{ name: ['at', 'ok-in-the-name-box'].join('-'), token: 'x' }, /令牌框/], [{ name: 'n' }, /还没贴/]]) {
      const r = await X.call('POST', '/api/codex/teams', body)
      assert.equal(r.status, 400); assert.match(r.body.error, says)
    }
    assert.equal((await X.call('PATCH', '/api/codex/teams/nope', { name: 'x' })).status, 404)
  })

  it('the same name again is a new token for that team; the same team under another name is refused', async () => {
    const t = await X.paste('twice', 'at-expired-t001')
    assert.equal(t.check.ok, false)
    const again = await X.paste('twice', ' at-ok-\nt002 ')
    assert.equal(again.id, t.id); assert.equal(again.check.ok, true); assert.equal(again.last4, 't002')
    const other = await X.paste('other name', ['at', 'ok', 'OTHERTOKEN', 't002'].join('-'))
    assert.equal(other.check.kind, 'sameteam'); assert.match(other.check.say, /「twice」/); assert.equal(other.canRetry, false)
    assert.equal((await X.call('POST', '/api/codex/teams', { name: '本机已登录', token: 'at-ok-t009' })).status, 400)
  })

  it('rename, replace, delete', async () => {
    const t = await X.paste('before', 'at-ok-r001')
    await X.call('PATCH', `/api/codex/teams/${t.id}`, { name: 'after', days: 60 })
    assert.equal((await X.team(t.id)).name, 'after')
    assert.equal((await X.team(t.id)).daysLeft, 60)
    // A bad new token does not cost the good old one.
    await X.call('POST', `/api/codex/teams/${t.id}/token`, { token: 'at-expired-r002', days: 7 })
    let now = await X.done(t.id)
    assert.equal(now.check.ok, true); assert.equal(now.last4, 'r001'); assert.equal(now.replaceFailed.kind, 'expired')
    await X.call('POST', `/api/codex/teams/${t.id}/token`, { token: 'at-ok-r003', days: 7 })
    now = await X.done(t.id)
    assert.equal(now.last4, 'r003'); assert.equal(now.daysLeft, 7); assert.equal(now.replaceFailed, null)
    await X.call('DELETE', `/api/codex/teams/${t.id}`)
    assert.equal(await X.team(t.id), undefined)
    assert.ok(!existsSync(join(X.root, t.id)))
    assert.ok(existsSync(join(X.root, 'sessions')), 'the conversations stay')
  })
})

describe('ChatGPT teams, one server each', { concurrency: true }, () => {
  const withLab = (name, fn, opts) => it(name, async () => { const X = await teamsLab(TREE, 'solo', opts); try { await fn(X) } finally { await X.stop() } })

  withLab('a conversation goes on, whole, on another team and back', async (X) => {
    const a = await X.paste('A', 'at-ok-aaaa'), b = await X.paste('B', 'at-ok-bbbb')
    const tab = await X.openTab(`team:${a.id}`, { modelOverride: 'gpt-6.3-astra', effortOverride: 'xhigh' })
    assert.equal(tab.renderMode, 'block')
    await X.say(tab.id, 'my number is 41')
    await X.say(tab.id, 'second')
    const move = (id) => X.call('POST', `/api/projects/${X.P}/tabs/${tab.id}/codex/team`, { team: id })
    assert.equal((await move(b.id)).status, 200)
    await X.say(tab.id, 'third')
    await X.say(tab.id, 'fourth')
    assert.equal((await move(a.id)).status, 200)
    await X.say(tab.id, 'fifth')
    const mine = X.asked().filter((r) => r.text[0] === 'my number is 41')
    assert.deepEqual(mine.map((r) => r.acct.slice(5)), ['aaaa', 'aaaa', 'bbbb', 'bbbb', 'aaaa'])
    assert.deepEqual(mine.map((r) => r.effort), Array(5).fill('xhigh'))
    for (const r of mine) assert.ok(r.sealed.every((s) => s === `ENC-${r.acct.slice(5)}`), 'no other team\'s encrypted part is sent')
    const said = (n, t) => [`${n}`, `[${t}/gpt-6.3-astra] ${n}`]
    assert.deepEqual(mine.at(-1).text, [...said('my number is 41', 'aaaa'), ...said('second', 'aaaa'), ...said('third', 'bbbb'), ...said('fourth', 'bbbb'), 'fifth'])
    // After a restart the page still shows all of it.
    await X.restart()
    const page = await X.wsText(tab.id)
    for (const n of ['my number is 41', 'second', 'third', 'fourth', 'fifth']) assert.match(page, new RegExp(`› ${n}`))
  }, { builtin: false })

  withLab('the token is in one private file and nowhere else', async (X) => {
    const secret = ['at', 'ok', 'VERYSECRETVALUE', 'ssss'].join('-')
    const t = await X.paste('S', secret)
    const tab = await X.openTab(`team:${t.id}`)
    await X.say(tab.id, 'hello')
    await X.call('POST', `/api/codex/teams/${t.id}/token`, { token: secret.replace('ok', 'expired') })
    await X.done(t.id)
    const holders = [...filesUnder(X.dir), ...filesUnder(X.L.root)].filter((f) => f !== X.seen && !f.startsWith(X.net) && readFileSync(f).includes('SECRETVALUE'))
    assert.deepEqual(holders, [join(X.root, t.id, 'auth.json')])
    assert.equal(statSync(holders[0]).mode & 0o777, 0o600)
    assert.equal(statSync(X.root).mode & 0o777, 0o700)
    assert.ok(!(await X.call('GET', '/api/codex/teams')).text.includes('SECRETVALUE'))
    assert.ok(!X.L.log().includes('SECRETVALUE'))
    if (!REAL) assert.ok(!readFileSync(X.seen, 'utf8').includes('SECRETVALUE'), 'neither argv nor the environment of codex has it')
  }, { builtin: false })

  withLab('a team the codexteam tool put here is there at first sight, and works', async (X) => {
    const [t] = await X.teams()
    assert.deepEqual([t.id, t.name, t.last4, t.check.ok, t.expiresAt], ['team-1', '一队', 'aaaa', true, null])
    assert.equal((await X.done('team-1')).limits.balance, 321.5)
    const r = await X.call('POST', '/api/codex/teams', { token: 'at-ok-bbbb' }) // nothing but the token
    const b = await X.done(r.body.id)
    assert.deepEqual([b.id, b.name, b.daysLeft], ['team-2', 'Acme-bbbb', null], 'nameless = its real name')
    const file = JSON.parse(readFileSync(join(X.root, 'team-2/team.json'), 'utf8')) // what the tool's --list reads
    assert.deepEqual([file.name, file.last4, file.account, file.plan, file.astra], ['Acme-bbbb', 'bbbb', 'acct-bbbb', 'business', true])
    assert.match(file.added, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/)
    const tab = await X.openTab('team:team-1')
    await X.say(tab.id, 'one')
    assert.equal((await X.call('POST', `/api/projects/${X.P}/tabs/${tab.id}/codex/team`, { team: 'team-2' })).status, 200)
    await X.say(tab.id, 'two')
    assert.deepEqual(X.asked().at(-1).text, ['one', '[aaaa/gpt-6.3-astra] one', 'two'])
  }, { builtin: false, byTool: [{ name: '一队', token: 'at-ok-aaaa' }] })

  withLab('the codexteam tool in a terminal puts teams in the same place, without showing the token', async (X) => {
    const tool = (args, input) => new Promise((res) => {
      const p = spawn(join(TREE, 'bin/codexteam'), args, { env: { ...process.env, CODEXTEAM_URL: `http://127.0.0.1:${X.port}` } })
      let out = ''; for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { out += d })
      p.on('close', (code) => res({ code, out })); p.stdin.end(input)
    })
    const r = await tool([], '一队\nat-ok-HIDDENPART-aaaa\n二队\nat-expired-HIDDENPART-bbbb\nn\n二队\nat-ok-HIDDENPART-aaaa\nn\n\n')
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /「一队」放好了：能用 Astra 6\.3/); assert.match(r.out, /「二队」没放进去：这个令牌过期了/); assert.match(r.out, /和「一队」是同一个团队/)
    assert.ok(!r.out.includes('HIDDENPART'))
    assert.match((await tool(['--list'])).out, /现在放着 1 个 team：\n {2}一队（末四位 aaaa/)
    assert.equal((await X.teams())[0].id, 'team-1')
  }, { builtin: false })

  withLab('a team that reports no figures is not "spent"', async (X) => {
    writeFileSync(join(X.net, 'now-aaaa'), 'ok-nofigures')
    const a = await X.paste('A', 'at-ok-aaaa')
    assert.equal(a.check.kind, 'ok'); assert.equal(a.limits.balance, null); assert.equal(a.limits.limitReached, false)
    const tab = await X.openTab(`team:${a.id}`)
    await X.say(tab.id, 'one')
    assert.notEqual((await X.team(a.id)).limits.limitReached, true)
  }, { builtin: false })

  withLab('cut off: says it is the network, keeps the token, "try again" is enough', async (X) => {
    writeFileSync(join(X.net, 'down'), '')
    const t = await X.paste('D', 'at-ok-dddd')
    assert.equal(t.check.kind, 'unreachable'); assert.equal(t.last4, 'dddd')
    assert.equal(statSync(join(X.root, t.id, 'token')).mode & 0o777, 0o600)
    rmSync(join(X.net, 'down'))
    await X.call('POST', `/api/codex/teams/${t.id}/check`)
    const now = await X.done(t.id)
    assert.equal(now.check.kind, 'ok'); assert.equal(now.daysLeft, 30)
    assert.ok(!existsSync(join(X.root, t.id, 'token')))
  }, { builtin: false })

  withLab('forced free: the command codex was running is killed with it, the team and the talk go on', async (X) => {
    if (!REAL) return // the stand-in runs no commands; see codex-seat.test.js
    const a = await X.paste('A', 'at-ok-aaaa'), tab = await X.openTab(`team:${a.id}`), key = `${X.P}:codex:${tab.id}`
    await X.L.post(`/api/sessions/${encodeURIComponent(key)}/inject`, { text: 'run sleep 98765' })
    const sleeping = () => readdirSync('/proc').find((p) => { try { return /^\d+$/.test(p) && readFileSync(`/proc/${p}/cmdline`, 'utf8') === 'sleep\0' + '98765\0' } catch { return false } })
    assert.ok(await X.L.until(sleeping, 20_000), 'the command runs')
    const { pid } = await X.session(tab.id)
    const r = (await X.call('POST', `/api/projects/${X.P}/tabs/${tab.id}/interrupt?force=1`)).body
    assert.deepEqual(r, { ok: true, was_busy: true, killed_pid: pid })
    await sleep(300)
    assert.equal(sleeping(), undefined); assert.equal((await X.session(tab.id)).busy, false)
    await X.say(tab.id, 'still there')
    assert.match(await X.wsText(tab.id), /\[aaaa\/gpt-6\.3-astra\] still there/)
  }, { builtin: false })

  withLab('a team that runs dry says so and nobody is moved', async (X) => {
    const a = await X.paste('A', 'at-ok-aaaa')
    const tab = await X.openTab(`team:${a.id}`)
    await X.say(tab.id, 'one')
    assert.equal((await X.team(a.id)).limits.balance, 321.5)
    writeFileSync(join(X.net, 'now-aaaa'), 'empty')
    await X.say(tab.id, 'two')
    assert.equal((await X.team(a.id)).limits.limitReached, true)
    assert.equal((await X.tab(tab.id)).codexProfile, `team:${a.id}`)
    assert.match(await X.wsText(tab.id), /usage limit/)
  }, { builtin: false })

  withLab('a token revoked in mid-conversation: the team says why', async (X) => {
    const a = await X.paste('A', 'at-ok-aaaa')
    const tab = await X.openTab(`team:${a.id}`)
    await X.say(tab.id, 'one')
    writeFileSync(join(X.net, 'now-aaaa'), 'revoked')
    await X.say(tab.id, 'two')
    const now = await X.done(a.id)
    assert.equal(now.check.kind, 'revoked')
  }, { builtin: false })

  withLab('the login of this host is dead: no word of tokens', async (X) => {
    const t = await X.done('host')
    assert.equal(t.check.kind, 'relogin'); assert.match(t.check.say, /登录失效/); assert.doesNotMatch(t.check.say, /令牌/)
  }, { dead: true })

  withLab('no answer in time: says so, leaves nothing running', async (X) => {
    const { codexPath, env } = JSON.parse(readFileSync(X.config, 'utf8'))
    const t0 = Date.now()
    const r = await checkCodexLogin({ codexPath, env: { ...process.env, ...env, CODEX_HOME: X.dir }, token: 'at-slow-xxxx', dir: X.dir, timeoutMs: 1500 })
    assert.equal(r.kind, 'timeout'); assert.ok(Date.now() - t0 < 5000)
  }, { builtin: false })

  withLab('only a team tab moves, only when it is not answering', async (X) => {
    const a = await X.paste('A', 'at-ok-aaaa')
    const move = (tab, team) => X.call('POST', `/api/projects/${X.P}/tabs/${tab}/codex/team`, { team })
    const plain = (await X.call('POST', `/api/projects/${X.P}/tabs`, { type: 'codex' })).body
    assert.equal(plain.codexProfile, undefined)
    assert.equal((await move(plain.id, a.id)).status, 409)
    assert.equal((await move(X.T, a.id)).status, 404, 'a claude tab')
    const tab = await X.openTab(`team:${a.id}`)
    assert.equal((await move(tab.id, 'gone')).status, 404)
    assert.equal((await X.call('POST', `/api/projects/${X.P}/tabs`, { type: 'codex', codexProfile: 'team:gone' })).status, 400)
  }, { builtin: false })

  it('without the config file there are no teams and /login is the old page', async () => {
    const L = await lab(TREE, 'noteams', { env: { NANOCODE_CODEX_TEAMS_CONFIG: '/nonexistent.json' } })
    try {
      assert.deepEqual(await L.get('/api/codex/teams'), { enabled: false, teams: [] })
      assert.match(await (await fetch(`http://127.0.0.1:${L.port}/login`)).text(), /输入访问令牌/)
    } finally { await L.stop() }
  })
})
