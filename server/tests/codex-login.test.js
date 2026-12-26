/**
 * Signing in to a ChatGPT team from the page, end to end on an isolated server:
 * the link, the address pasted back, whose card the login lands on, and every
 * wrong thing one can paste. One after another: `codex login` has one port, 1455.
 * With NANOCODE_TEST_CODEX=<codex 0.177+> the same tests run on the real program.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { teamsLab } from './fixtures/codex-teams/teams-lab.mjs'
import { lab, sleep } from './fixtures/cli-lab/lab.mjs'
import { setupSuite } from './fixtures/suite-hooks.mjs'
import { createCodexLogin } from '../../terminal/codex-login.js'

const TREE = resolve(import.meta.dirname ?? new URL('.', import.meta.url).pathname, '../..')
const REAL = !!process.env.NANOCODE_TEST_CODEX
const taken = () => new Promise((res) => { const s = net.connect(1455, '127.0.0.1'); s.on('connect', () => { s.destroy(); res(true) }); s.on('error', () => res(false)) })
const free = async () => { for (let i = 0; i < 40 && await taken(); i++) await sleep(50); return !(await taken()) }
const filesUnder = (dir) => readdirSync(dir, { recursive: true }).map((f) => join(dir, f)).filter((f) => lstatSync(f).isFile())
const loginProcs = (dir) => readdirSync('/proc').filter((p) => { try { return /^\d+$/.test(p) && readFileSync(`/proc/${p}/environ`, 'utf8').includes(`CODEX_HOME=${dir}`) } catch { return false } })

describe('signing in to a ChatGPT team', () => {
  let X
  const auth = (id) => join(X.root, id, 'auth.json')
  const ofTeam = (id) => JSON.parse(readFileSync(auth(id), 'utf8')).tokens?.account_id
  setupSuite(async () => {
    assert.equal(await taken(), false, 'something else is on 1455')
    X = await teamsLab(TREE, 'login', { byTool: [{ name: 'Acme', token: 'at-ok-eeee' }, { name: 'research', login: 'rsch' }] })
    await Promise.all(['host', 'team-1', 'team-2'].map((id) => X.done(id)))
  }, () => X?.stop())

  it('the three that are there: names as given, real names beside, kinds told apart', async () => {
    const pick = (t) => [t.id, t.name, t.workspace, t.signedIn, t.followsWindows, t.last4, t.check.ok, t.canMend]
    assert.deepEqual((await X.teams()).map(pick), [
      ['host', '本机已登录', 'Acme-wwww', true, true, null, true, false],
      ['team-1', 'Acme', 'Acme-eeee', false, false, 'eeee', true, false],
      ['team-2', 'research', 'Acme-rsch', true, false, null, true, false],
    ])
    const list = spawnSync(join(TREE, 'bin/codexteam'), ['--list'], { env: { ...process.env, CODEXTEAM_URL: `http://127.0.0.1:${X.port}` }, encoding: 'utf8' }).stdout
    assert.match(list, /research（登录来的，自动续期）/); assert.ok(!list.includes('None'))
  })

  it('link -> pasted address -> a card with the real name, and Astra answers a tab on it', async () => {
    const address = await X.signIn()
    const { link, phase } = await X.login()
    assert.match(link, /^https:\/\/auth\.openai\.com\/oauth\/authorize\?/); assert.equal(phase, 'waiting')
    const r = await X.answer(` ${address('one1').replace('&scope', '\n&scope')}\n`) // as copied from a wrapped line
    assert.equal(r.status, 200, r.text)
    const { team, phase: end } = await X.signedIn()
    assert.equal(end, 'done')
    const t = await X.team(team)
    assert.deepEqual([t.id, t.name, t.signedIn, t.last4, t.expiresAt, t.check.kind, t.limits.balance], ['team-3', 'Acme-one1', true, null, null, 'ok', 321.5])
    assert.equal(statSync(auth(team)).mode & 0o777, 0o600)
    assert.ok(await free()); assert.deepEqual(readdirSync(join(X.root, '.login')), ['state.json'], 'the login was moved, not copied')
    const tab = await X.openTab(`team:${team}`)
    await X.say(tab.id, 'hello')
    assert.equal(X.asked().at(-1).acct, 'acct-one1')
    // The same address once more.
    const again = await X.answer(address('one1'))
    assert.equal(again.status, 409); assert.match(again.body.error, /已经用过/)
  })

  it('a browser on this machine needs no pasting', async () => {
    const address = await X.signIn()
    await fetch(address('two2')) // follows to the last page, as a browser does
    const { phase, team } = await X.signedIn()
    assert.equal(phase, 'done'); assert.equal((await X.team(team)).name, 'Acme-two2')
  })

  it('the wrong thing pasted: each is told what it is, and the sign-in stays open', async () => {
    const old = await X.signIn(), address = await X.signIn()
    for (const [text, says] of [
      [['at', 'ok', 'SOMETOKEN', 'zzzz'].join('-'), /这是一把令牌/], ['https://example.com/x?code=1&state=2', /不是这个地址/], ['你好', /不是这个地址/], ['', /还没贴/],
      ['https://auth.openai.com/oauth/authorize?state=1', /ChatGPT 自己的页面/], [address('x').split('&state')[0], /没复制全/], ['http://127.0.0.1:1455/auth/callback?state=abc', /没复制全/],
      [old('three3'), /上一个链接/],
    ]) {
      const r = await X.answer(text)
      assert.equal(r.status, 400, text); assert.match(r.body.error, says)
      assert.equal((await X.login()).phase, 'waiting')
    }
    await X.answer(address('three3').replace('127.0.0.1', 'localhost').replace('http://', '')) // some browsers hide the scheme
    assert.equal((await X.signedIn()).phase, 'done')
  })

  it('a team that is already here, and works: refused, nothing added', async () => {
    const before = await X.teams()
    for (const [code, name] of [['wwww', '本机已登录'], ['eeee', 'Acme'], ['rsch', 'research']]) {
      await X.answer((await X.signIn())(code))
      const l = await X.signedIn()
      assert.equal(l.phase, 'failed'); assert.equal(l.say, `和「${name}」是同一个 team，在 ChatGPT 那页切到另一个再来一次。`)
    }
    assert.deepEqual((await X.teams()).map((t) => t.id), before.map((t) => t.id))
    assert.ok(lstatSync(auth('host')).isSymbolicLink())
  })

  it('dropped out: "sign in again" on the card, the old login stays until the new one is good, the talk goes on', async () => {
    const tab = await X.openTab('team:team-2')
    await X.say(tab.id, 'before')
    const fromSignIn = () => readFileSync(auth('team-2'), 'utf8').includes('SIGNINSECRET')
    writeFileSync(join(X.net, 'now-rsch'), 'revoked')
    await X.call('POST', '/api/codex/teams/team-2/check')
    let t = await X.done('team-2')
    assert.equal(t.check.kind, 'relogin'); assert.equal(t.canMend, true); assert.ok(!/令牌/.test(t.check.say), t.check.say)
    // Another team chosen by mistake, then a code OpenAI refuses, then one that is dead on arrival: nothing changes.
    await X.answer((await X.signIn('team-2'))('four4'))
    let l = await X.signedIn()
    assert.match(l.say, /不是「research」/); assert.equal(l.team, 'team-2')
    await X.answer((await X.signIn('team-2'))('bad_rsch'))
    l = await X.signedIn()
    assert.match(l.say, /OpenAI 不认这串地址/); assert.match(l.raw, /400/)
    await X.answer((await X.signIn('team-2'))('dead_rsch'))
    assert.match((await X.signedIn()).say, /原来的没动/)
    assert.equal(fromSignIn(), false, 'still the old one'); assert.equal(ofTeam('team-2'), 'acct-rsch')
    writeFileSync(join(X.net, 'now-rsch'), 'ok')
    await X.answer((await X.signIn('team-2'))('again_rsch'))
    l = await X.signedIn()
    assert.deepEqual([l.phase, l.team], ['done', 'team-2'])
    t = await X.team('team-2')
    assert.deepEqual([t.name, t.check.ok, t.canMend, t.signedIn], ['research', true, false, true])
    assert.equal(fromSignIn(), true)
    await X.say(tab.id, 'after')
    assert.deepEqual(X.asked().at(-1).text, ['before', '[rsch/gpt-6.3-astra] before', 'after'])
  })

  it('the big button with a team whose login is dead: that one gets the new login, a token card too', async () => {
    const count = (await X.teams()).length
    writeFileSync(join(X.net, 'now-eeee'), 'expired') // its card still says "ok"
    assert.equal((await X.team('team-1')).check.ok, true)
    await X.answer((await X.signIn())('new_eeee'))
    const l = await X.signedIn()
    assert.deepEqual([l.phase, l.team], ['done', 'team-1'], JSON.stringify(l))
    const t = await X.team('team-1')
    assert.deepEqual([t.name, t.signedIn, t.last4, t.expiresAt, t.check.ok], ['Acme', true, null, null, true])
    assert.equal((await X.teams()).length, count); assert.equal(ofTeam('team-1'), 'acct-eeee')
  })

  it('one at a time: a new link ends the old one; "never mind" frees 1455; a page opened later sees it', async () => {
    await X.signIn(); const first = loginProcs(join(X.root, '.login'))
    await X.signIn('team-2'); const second = loginProcs(join(X.root, '.login'))
    assert.ok(first.length && second.length && !first.some((p) => second.includes(p)))
    assert.deepEqual([(await X.login()).phase, (await X.login()).team], ['waiting', 'team-2'])
    assert.equal((await X.call('DELETE', '/api/codex/login')).body.login, null)
    assert.ok(await free()); assert.deepEqual(loginProcs(join(X.root, '.login')), [])
    assert.match((await X.answer('http://127.0.0.1:1455/auth/callback?code=ac_x&state=y')).body.error, /没有开着的登录/)
  })

  it('1455 taken by another program: says so and by whom', async () => {
    const s = http.createServer().listen(1455, '127.0.0.1'); await new Promise((r) => s.on('listening', r))
    const r = await X.call('POST', '/api/codex/login', {})
    s.close()
    assert.equal(r.status, 409); assert.match(r.body.error, /1455 端口被别的程序占着（node[^）]*）/)
    assert.equal(await X.login(), null)
  })

  it('the owner says no at ChatGPT; the network is down', async () => {
    await X.answer((await X.signIn())('x').replace('code=ac_x', 'error=access_denied&error_description=nope'))
    assert.match((await X.signedIn()).say, /没让登录/)
    const address = await X.signIn()
    writeFileSync(join(X.net, 'down'), '')
    await X.answer(address('five5'))
    const l = await X.signedIn()
    rmSync(join(X.net, 'down'))
    assert.match(l.say, /连不上 OpenAI/)
  })

  it('a restart in between: the page is told, no process is left, the next one works', async () => {
    await X.signIn()
    await X.restart()
    await X.login(); await sleep(400)
    const l = await X.login()
    assert.equal(l.phase, 'failed'); assert.match(l.say, /服务重启过/)
    assert.ok(await free()); assert.deepEqual(loginProcs(join(X.root, '.login')), [])
    await X.answer((await X.signIn())('six6'))
    assert.equal((await X.signedIn()).phase, 'done')
  })

  it('two servers on the same teams share the one sign-in', async () => {
    const L = await lab(TREE, 'second', { env: { NANOCODE_CODEX_TEAMS_CONFIG: X.config } })
    const other = (method, path, body) => fetch(`http://127.0.0.1:${L.port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) }).then((r) => r.json())
    try {
      const old = await X.signIn(), link = (await X.login()).link
      assert.equal((await other('GET', '/api/codex/teams')).login.link, link)
      const now = (await other('POST', '/api/codex/login', {})).login.link // over there: the one from here ends
      assert.notEqual(now, link); assert.equal((await X.login()).link, now)
      assert.match((await X.answer(old('seven7'))).body.error, /上一个链接/)
      const state = new URL(now).searchParams.get('state')
      assert.equal((await X.answer(`http://127.0.0.1:1455/auth/callback?code=ac_seven7&state=${state}`)).status, 200) // pasted here, opened there
      const l = await X.signedIn()
      assert.equal(l.phase, 'done', JSON.stringify(l)); assert.equal((await X.team(l.team)).name, 'Acme-seven7')
    } finally { await L.stop() }
  })

  it('no code, token or mail address in an answer, a log, an argv or any file but the logins', async () => {
    const all = (await X.call('GET', '/api/codex/teams')).text
    const log = X.L.log()
    for (const [what, text] of [['answer', all], ['log', log], ...(REAL ? [] : [['argv and environment', readFileSync(X.seen, 'utf8')]])]) {
      for (const secret of [/ac_\w+/, /SIGNINSECRET/, /eyJ[\w-]{8}/, /@example\.com/]) assert.ok(!secret.test(text), `${what}: ${secret}`)
    }
    const holders = [...filesUnder(X.dir), ...filesUnder(X.L.root)].filter((f) => f !== X.seen && !f.startsWith(X.net) && /SIGNINSECRET|\bac_\w+/.test(readFileSync(f, 'latin1')))
    assert.ok(holders.length >= 5)
    for (const f of holders) assert.match(f, /teams\/team-\d+\/auth\.json$/)
  })
})

describe('the login of this host is dead', () => {
  it('sign in here instead: a file of its own, the one of Windows is not touched, and a restart keeps it', async () => {
    const X = await teamsLab(TREE, 'hostlogin', { dead: true })
    try {
      const t = await X.done('host')
      assert.deepEqual([t.check.kind, t.canMend, t.followsWindows], ['relogin', true, true])
      const windows = readFileSync(join(X.win, 'auth.json'), 'utf8')
      await X.answer((await X.signIn())('wwww'))
      const l = await X.signedIn()
      assert.deepEqual([l.phase, l.team], ['done', 'host'], JSON.stringify(l))
      await X.restart()
      const now = await X.done('host')
      assert.deepEqual([now.name, now.check.ok, now.followsWindows], ['Acme-wwww', true, false])
      assert.ok(lstatSync(join(X.root, 'host/auth.json')).isFile())
      assert.equal(readFileSync(join(X.win, 'auth.json'), 'utf8'), windows)
    } finally { await X.stop() }
  })
})

describe('nobody goes on with it', () => {
  it('ends by itself, frees 1455 and says so', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'login-life-')), seen = join(dir, 'seen')
    const codexPath = process.env.NANOCODE_TEST_CODEX || join(TREE, 'server/tests/fixtures/codex-teams/fake_codex.mjs')
    const env = (home) => ({ ...process.env, CODEX_HOME: home, FAKE_CODEX_LOG: seen, CODEX_CA_CERTIFICATE: join(dir, 'ca.pem') })
    try {
      const login = createCodexLogin({ dir: join(dir, '.login'), codexPath, env, adopt: async () => { throw new Error('no') }, lifeSeconds: 2 })
      await login.start()
      assert.equal(login.view().phase, 'waiting'); assert.ok(await taken())
      await sleep(2600)
      assert.equal(login.view().phase, 'failed'); assert.match(login.view().say, /半小时没人/)
      assert.ok(await free()); assert.deepEqual(loginProcs(join(dir, '.login')), [])
      assert.ok(existsSync(dir))
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
