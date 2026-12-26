/** What another team gets to read of a conversation — on the record shapes codex 0.177 writes. */
import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { carryThread } from '../../terminal/codex-thread-carry.js'
import { classify, redact, tokenExpiry } from '../../terminal/codex-team-check.js'
import { reconstructCodexScrollback } from '../../terminal/codex-history.js'

const ID = '00000000-0000-4000-8000-000000000001'
const msg = (role, text) => ({ type: 'message', role, content: [{ type: 'input_text', text }] })

async function carry(records, tail = '') {
  const home = mkdtempSync(join(tmpdir(), 'carry-'))
  const day = join(home, 'sessions/2026/01/02')
  mkdirSync(day, { recursive: true })
  const source = join(day, `rollout-2026-01-02T03-04-05-${ID}.jsonl`)
  const text = records.map((r) => JSON.stringify(r)).join('\n') + '\n' + tail
  writeFileSync(source, text)
  try {
    const id = await carryThread({ codexHome: home, threadId: ID })
    assert.equal(readFileSync(source, 'utf8'), text, 'the original stays as it was')
    assert.equal(readdirSync(day).length, 2)
    const copy = join(day, `rollout-2026-01-02T03-04-05-${id}.jsonl`)
    return { id, copy: readFileSync(copy, 'utf8').trim().split('\n').map((l) => JSON.parse(l)), page: reconstructCodexScrollback(copy, { items: true }) }
  } finally { rmSync(home, { recursive: true, force: true }) }
}

it('drops what is sealed and who made it, keeps the rest', async () => {
  const { id, copy, page } = await carry([
    { type: 'session_meta', payload: { id: ID, session_id: ID, cwd: '/x', creator_user_id: 'u', creator_account_id: 'a', account_scoped: true } },
    { type: 'response_item', payload: msg('user', 'hi') },
    { type: 'event_msg', payload: { type: 'item_completed', thread_id: ID, item: { type: 'UserMessage', content: [{ type: 'text', text: 'hi' }] } } },
    { type: 'response_item', payload: { type: 'reasoning', summary: [], encrypted_content: 'ENC' } },
    { type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c', name: 'exec', input: 'x' } },
    { type: 'event_msg', payload: { type: 'item_completed', thread_id: ID, item: { type: 'CommandExecution', command: ['/bin/bash', '-lc', 'ls /tmp'] } } },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c', output: [{ type: 'input_text', text: 'Output:\n' }, { type: 'input_text', text: 'file-1' }] } },
    { type: 'response_item', payload: { type: 'agent_message', content: [{ type: 'encrypted_content', encrypted_content: 'ENC' }, { type: 'input_text', text: 'open part' }] } },
  ], '{"type":"response_item","payl')
  assert.deepEqual(copy[0].payload, { id, session_id: id, cwd: '/x' })
  assert.ok(!JSON.stringify(copy).includes('ENC') && !JSON.stringify(copy).includes(ID))
  assert.deepEqual(copy.map((r) => r.payload.type).filter(Boolean), ['message', 'item_completed', 'custom_tool_call', 'item_completed', 'custom_tool_call_output', 'agent_message'])
  assert.deepEqual(copy.at(-1).payload.content, [{ type: 'input_text', text: 'open part' }])
  assert.equal(page, '› hi\nRunning: ls /tmp\nfile-1\n')
})

it('a compacted past, sealed in a summary, comes back as the words themselves', async () => {
  const { copy } = await carry([
    { type: 'session_meta', payload: { id: ID } },
    { type: 'response_item', payload: msg('user', 'my number is 41') },
    { type: 'response_item', payload: msg('assistant', 'noted, 41') },
    { type: 'compacted', payload: { message: '', replacement_history: [msg('user', 'my number is 41'), { type: 'compaction', encrypted_content: 'ENC' }] } },
    { type: 'response_item', payload: msg('user', 'later') },
  ])
  const past = copy[3].payload.replacement_history
  assert.equal(past.length, 2)
  assert.match(past[1].content[0].text, /user: my number is 41\n\nassistant: noted, 41/)
  assert.ok(!past[1].content[0].text.includes('later'))
})

it('tells the refusals of OpenAI and codex apart', () => {
  for (const [text, kind] of [
    ['HTTP 403 {"error":{"message":"Unknown personal access token."}}', 'wrong'],
    ['Personal access token has expired.', 'expired'],
    ['token has been revoked', 'revoked'],
    ['Codex local access is disabled for this workspace.', 'localoff'],
    ['This token is suspended because local Codex access is not enabled.', 'localoff'],
    ["The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.", 'noastra'],
    ['You’ve hit your usage limit.', 'empty'],
    ['Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.', 'relogin'],
    ['workspace routing discovery unauthorized (401)', 'relogin'],
    ['curl: (56) CONNECT tunnel failed, response 502', 'unreachable'],
    ['curl: (28) Failed to connect to auth.openai.com', 'unreachable'],
    ['something new', 'other'],
  ]) assert.equal(classify(text), kind, text)
})

it('no token survives redaction; a JWT says when it ends', () => {
  const jwt = ['{"alg":"none"}', '{"exp":2000000000}', 'sig'].map((x) => Buffer.from(x).toString('base64url')).join('.')
  assert.equal(tokenExpiry(jwt), 2_000_000_000)
  assert.equal(tokenExpiry('at-abc'), null)
  for (const t of [jwt, ['at', 'abcdefghijkl'].join('-'), ['sk', 'proj', 'abcdefgh'].join('-'), 'rt.1.abcdefgh', 'odd token']) assert.ok(!redact(`bad: ${t}!`, 'odd token').includes(t), t)
})
