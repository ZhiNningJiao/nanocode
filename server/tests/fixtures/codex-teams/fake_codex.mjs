#!/usr/bin/env node
// The slice of codex 0.177 that ChatGPT teams use: `login`, `login --with-access-token`, `app-server`, `exec [resume <id>]`.
// Same login file, rollout records and refusals as the real one (recorded from it); what a login may do is written in
// the token, see mock_openai.py. Every start leaves argv + environment in $FAKE_CODEX_LOG.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import http from 'node:http'
import { dirname, join } from 'node:path'
const argv = process.argv.slice(2), E = process.env, home = E.CODEX_HOME, net = dirname(E.CODEX_CA_CERTIFICATE)
appendFileSync(E.FAKE_CODEX_LOG, JSON.stringify({ argv, env: E }) + '\n')
const die = (m) => { process.stderr.write(m + '\n'); process.exit(1) }
const stdin = () => readFileSync(0, 'utf8')
const flat = (o) => JSON.stringify(o) + '\n'
if (argv[0] === 'login' && !argv[1]) {
  // Same words, port, pages and exit codes as the real one: https on the link, 302 to /success (id_token in it), quit once that page is fetched.
  const state = randomBytes(24).toString('base64url'), used = join(net, 'used-codes')
  const page = (res, code, text, head = {}) => res.writeHead(code, { connection: 'close', ...head }).end(text)
  const end = (say, code) => { process.stderr.write(say + '\n'); setTimeout(() => process.exit(code), 50) }
  const s = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1'), q = u.searchParams, code = q.get('code')
    if (u.pathname === '/success') { page(res, 200, 'Signed in to Codex'); return end('Successfully logged in', 0) }
    if (u.pathname !== '/auth/callback') return page(res, 404, '')
    if (q.get('state') !== state) return page(res, 400, 'State mismatch')
    if (q.get('error')) { page(res, 200, 'Codex Sign-in Error'); return end(`OAuth callback error: Sign-in failed: ${q.get('error_description')}\nError logging in: Sign-in failed: ${q.get('error_description')}`, 1) }
    const down = existsSync(join(net, 'down'))
    if (down || code.includes('bad') || (existsSync(used) && readFileSync(used, 'utf8').includes(code + '\n'))) {
      page(res, 200, 'Codex Sign-in Error')
      return end(`Error logging in: Token exchange failed: ${down ? 'error sending request for url (https://auth.openai.com/oauth/token)' : 'token endpoint returned status 400 Bad Request: Invalid request. Please try again later. (request id: 0)'}`, 1)
    }
    appendFileSync(used, code + '\n')
    const t = code.split('_').at(-1), b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const jwt = [b64({ alg: 'RS256' }), b64({ exp: Math.floor(Date.now() / 1000) + 3600, email: `${t}@example.com` }), 'c2ln'].join('.')
    writeFileSync(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: jwt, access_token: jwt, refresh_token: `rt1.SIGNINSECRET.${t}`, account_id: `acct-${t}` }, last_refresh: new Date().toISOString() }), { mode: 0o600 })
    page(res, 302, '', { location: `http://127.0.0.1:1455/success?id_token=${jwt}` })
  })
  const go = (port) => s.listen(port, '127.0.0.1', () => process.stderr.write(`Starting local login server on http://localhost:${port}.\nIf your browser did not open, navigate to this URL to authenticate:\n\nhttps://auth.openai.com/oauth/authorize?response_type=code&redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/auth/callback`)}&state=${state}&originator=codex_cli_rs\n\nOn a remote or headless machine? Use \`codex login --device-auth\` instead.\n`))
  s.once('error', () => go(1457)); go(1455)
  await new Promise(() => {}) // until end()
}
if (argv[0] === 'login') {
  const token = stdin()
  if (!token.startsWith('at-')) die('Error: failed to parse agent identity JWT')
  writeFileSync(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: null, personal_access_token: token }), { mode: 0o600 })
  process.exit(0)
}
if (!existsSync(join(home, 'auth.json'))) die('Not logged in')
const auth = JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8'))
const token = auth.personal_access_token || `at-ok-${auth.tokens.account_id.slice(5)}`
const team = token.split('-').at(-1)
const changed = join(net, `now-${team}`)
const flags = existsSync(changed) ? readFileSync(changed, 'utf8').split('-') : token.split('-').slice(1, -1)
if (argv[0] === 'exec' && auth.tokens && (auth.tokens.refresh_token.includes('.dead.') || flags.includes('revoked'))) die('Error: Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.')
if (argv[0] === 'exec' && flags.includes('revoked')) die('Error: failed to load personal access token: request failed with status 403')
const credits = { balance: flags.includes('nofigures') ? null : flags.includes('empty') ? '0' : '321.5', has: !flags.includes('empty') && !flags.includes('nofigures') }
if (argv[0] === 'app-server') {
  let buf = ''
  process.stdin.on('data', (d) => {
    buf += d
    const lines = buf.split('\n'); buf = lines.pop()
    for (const m of lines.map((l) => JSON.parse(l))) {
      if (m.method === 'initialize') process.stdout.write(flat({ id: m.id, result: {} }))
      if (m.method === 'account/rateLimits/read') process.stdout.write(flat({ id: m.id, result: { rateLimits: { primary: null, secondary: null, planType: 'business', rateLimitReachedType: null, spendControlReached: null, credits: { hasCredits: credits.has, unlimited: false, balance: credits.balance } } } }))
      if (m.method === 'account/read') process.stdout.write(flat({ id: m.id, result: { account: { type: 'chatgpt', email: `${team}@example.com`, planType: 'business', workspaceName: `Acme-${team}` }, requiresOpenaiAuth: true } }))
      if (m.method === 'model/list') process.stdout.write(flat({ id: m.id, result: { data: ['gpt-6.3-astra', 'gpt-6-luna'].map((id) => ({ id, hidden: false, supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map((e) => ({ reasoningEffort: e })) })) } }))
    }
  })
} else {
  const opt = (k) => { const i = argv.indexOf(k); return i < 0 ? null : argv[i + 1] }
  const model = opt('-m') || opt('--model'), effort = argv.map((a) => /^model_reasoning_effort="(.+)"$/.exec(a)?.[1]).find(Boolean)
  const prompt = stdin().trim(), resume = opt('resume'), say = (o) => process.stdout.write(flat(o))
  const base = join(home, 'sessions')
  const found = resume && readdirSync(base, { recursive: true }).find((f) => f.includes(resume))
  if (resume && !found) die(`Error: no rollout found for thread id ${resume}`)
  const id = resume || `01a2ad99-cb96-71a1-861f-${randomUUID().slice(24)}`
  const file = found ? join(base, found) : join(base, '2026/01/02', `rollout-2026-01-02T00-00-00-${id}.jsonl`)
  const old = found ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [{ type: 'session_meta', payload: { id, session_id: id, creator_account_id: `acct-${team}`, account_scoped: true } }]
  let input = []
  for (const r of old) { if (r.type === 'response_item') input.push(r.payload); if (r.type === 'compacted') input = r.payload.replacement_history }
  const fresh = [], put = (type, payload) => fresh.push({ timestamp: new Date().toISOString(), type, payload })
  const msg = (role, text) => ({ type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] })
  const item = (type, text) => put('event_msg', { type: 'item_completed', thread_id: id, item: { type, content: [{ type: 'text', text }] } })
  put('response_item', msg('user', prompt)); item('UserMessage', prompt)
  input = [...input, msg('user', prompt)]
  appendFileSync(join(net, 'log.jsonl'), flat({ p: '/fake/responses', acct: `acct-${team}`, b: { model, reasoning: { effort }, input } }))
  say({ type: 'thread.started', thread_id: id }); say({ type: 'turn.started' })
  const no = flags.includes('noastra') && model === 'gpt-6.3-astra' ? '{"detail":"The \'gpt-6.3-astra\' model is not supported when using Codex with a ChatGPT account."}'
    : flags.includes('empty') ? 'You’ve hit your usage limit. To get more access now, send a request to your admin or try again later.'
      : input.some((i) => i.encrypted_content && i.encrypted_content !== `ENC-${team}`) ? '{"error":{"code":"invalid_encrypted_content"}}' : null
  const text = `[${team}/${model}] ${prompt}`
  if (!no) {
    put('response_item', { type: 'reasoning', summary: [], encrypted_content: `ENC-${team}` })
    put('response_item', msg('assistant', text)); item('AgentMessage', text)
    if (prompt === 'compact now') put('compacted', { message: '', replacement_history: [msg('user', 'kept'), { type: 'compaction', encrypted_content: `ENC-${team}` }] })
  }
  put('event_msg', { type: 'token_count', rate_limits: { credits: { balance: credits.balance, has_credits: credits.has, unlimited: false }, plan_type: 'business' } })
  put('event_msg', { type: 'task_complete' })
  if (!argv.includes('--ephemeral')) { mkdirSync(dirname(file), { recursive: true }); appendFileSync(file, (found ? fresh : [...old, ...fresh]).map(flat).join('')) }
  if (no) { say({ type: 'turn.failed', error: { message: no } }); process.exitCode = 1 } else {
    say({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text } })
    say({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 } })
  }
}
