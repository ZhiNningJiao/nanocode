#!/usr/bin/env node
/**
 * Stand-in for the Antigravity CLI in headless stream-json mode: no network, no
 * login. Event shapes follow https://antigravity.google/docs/cli/headless.md and
 * what agy 1.6.2 printed when not signed in. Calls are logged to $HOME/calls.jsonl.
 *
 * Files in $HOME: `signed_out` (every run fails like an unauthenticated one),
 * `usage.json` (printed by `agy usage --json`), `conversations/<id>`.
 * Prompt markers: FAKE_SLEEP=<ms>, FAKE_CAP, FAKE_TOOL, FAKE_CRASH, FAKE_IGNORE_INT.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const home = process.env.HOME
const args = process.argv.slice(2)
const log = (entry) => appendFileSync(join(home, 'calls.jsonl'), `${JSON.stringify({ args, cwd: process.cwd(), env: process.env, pid: process.pid, ...entry })}\n`)
const emit = (event) => console.log(JSON.stringify(event))
const usage = { input_tokens: 30, output_tokens: 4, thinking_tokens: 1, cache_read_tokens: 20, total_tokens: 34 }
const signedOut = existsSync(join(home, 'signed_out'))

if (args[0] === 'usage' && args[1] === '--json') {
  if (signedOut) { console.error("Error: authentication required. Run 'agy' to log in, then retry."); process.exit(1) }
  process.stdout.write(readFileSync(join(home, 'usage.json'), 'utf-8'))
  process.exit(0)
}

const VALUE = ['--input-format', '--output-format', '--print-timeout', '--settings', '--model', '--effort', '--conversation']
const opts = {}
for (let i = 0; i < args.length; i++) {
  if (VALUE.includes(args[i])) opts[args[i].slice(2)] = args[++i]
  else if (['--no-server', '--disable-slash-commands'].includes(args[i])) opts[args[i].slice(2)] = true
  else { console.error(`Error: unknown flag ${args[i]}`); process.exit(2) }
}
let input = ''
for await (const chunk of process.stdin) input += chunk
const prompt = JSON.parse(input).message.content
log({ opts, prompt, settings: JSON.parse(opts.settings) })

const result = (fields) => emit({ event: 'result', result: { conversation_id: '', status: 'SUCCESS', response: '', duration_seconds: 1, num_turns: 1, usage, ...fields } })
if (signedOut) {
  console.error("Error: authentication required. Run 'agy' to log in, then retry.")
  result({ status: 'ERROR', error: 'authentication failed or timed out' })
  process.exit(1)
}
mkdirSync(join(home, 'conversations'), { recursive: true })
if (opts.conversation && !existsSync(join(home, 'conversations', opts.conversation))) {
  console.error(`Error: conversation "${opts.conversation}" not found`)
  process.exit(1)
}
const id = opts.conversation || `conv-${process.pid}-${Date.now()}`
writeFileSync(join(home, 'conversations', id), '')
const step = (fields) => emit({ event: 'step_update', step_update: { conversation_id: id, ...fields } })

emit({ event: 'init', conversation_id: id, init: { cwd: process.cwd(), tools: ['view_file'], permission_mode: 'request-review' } })
step({ step_index: 0, state: 'DONE', step_type: 'user_input' })
if (prompt.includes('FAKE_CRASH')) { console.error('panic: boom'); process.exit(7) }
if (prompt.includes('FAKE_IGNORE_INT')) process.on('SIGINT', () => {})
const sleep = prompt.match(/FAKE_SLEEP=(\d+)/)
if (sleep) await new Promise((r) => setTimeout(r, Number(sleep[1])))
if (prompt.includes('FAKE_CAP')) {
  result({ conversation_id: id, status: 'ERROR', error: 'Individual quota reached. Resets in 3h.' })
  process.exit(1)
}
if (prompt.includes('FAKE_TOOL')) {
  step({ step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'looking' })
  step({ step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'view_file', tool_info: { name: 'view_file', parameters: { AbsolutePath: '/x/rules.md' } } })
  step({ step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'view_file', tool_info: { name: 'view_file', parameters: { AbsolutePath: '/x/rules.md' }, output: 'r'.repeat(5000) } })
  step({ step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'touch /x' }, error: { type: 'PERMISSION_DENIED', message: 'denied by rule' } } })
}
const reply = `reply:${prompt}`
step({ step_index: 5, state: 'ACTIVE', step_type: 'agent_response', text_delta: reply.slice(0, 5) })
step({ step_index: 5, state: 'DONE', step_type: 'agent_response', text_delta: reply.slice(5), usage })
result({ conversation_id: id, response: reply })
