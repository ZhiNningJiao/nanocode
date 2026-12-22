#!/usr/bin/env node
/**
 * Stand-in for the codex CLI as @openai/codex-sdk runs it (`exec
 * --experimental-json … [resume <id>]`): no network, no login. Reads the prompt
 * on stdin, prints the event stream, and writes a rollout file under
 * $CODEX_HOME/sessions like the real one. Every call is logged to
 * $CODEX_HOME/calls.jsonl with the arguments and environment it was given.
 *
 * $CODEX_HOME/balance holds the balance (default 100); each call costs 1.5.
 * Prompt markers: FAKE_SLEEP=<ms>, FAKE_CAP (fails like an account at its cap).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
if (args[0] !== 'exec' || args[1] !== '--experimental-json') {
  console.error(`fake codex: unexpected arguments ${JSON.stringify(args)}`)
  process.exit(2)
}
const opts = { config: [] }
for (let i = 2; i < args.length; i++) {
  if (args[i] === '--config') opts.config.push(args[++i])
  else if (args[i] === '--skip-git-repo-check') opts.skipGit = true
  else if (args[i] === 'resume') opts.resume = args[++i]
  else if (['--model', '--sandbox', '--cd'].includes(args[i])) opts[args[i].slice(2)] = args[++i]
  else { console.error(`fake codex: unexpected argument ${args[i]}`); process.exit(2) }
}

const home = process.env.CODEX_HOME
let prompt = ''
for await (const chunk of process.stdin) prompt += chunk
mkdirSync(home, { recursive: true })
appendFileSync(join(home, 'calls.jsonl'), `${JSON.stringify({ opts, prompt, env: process.env })}\n`)

const emit = (event) => console.log(JSON.stringify(event))
const threadId = opts.resume || `fake-${process.pid}-${Date.now()}`
emit({ type: 'thread.started', thread_id: threadId })
emit({ type: 'turn.started' })

const sleep = prompt.match(/FAKE_SLEEP=(\d+)/)
if (sleep) await new Promise((r) => setTimeout(r, Number(sleep[1])))

const balanceFile = join(home, 'balance')
const capped = prompt.includes('FAKE_CAP')
const balance = capped ? 0 : (existsSync(balanceFile) ? Number(readFileSync(balanceFile, 'utf-8')) : 100) - 1.5
writeFileSync(balanceFile, String(balance))
const dir = join(home, 'sessions', '2026', '01', '02')
mkdirSync(dir, { recursive: true })
appendFileSync(join(dir, `rollout-2026-01-02T03-04-05-${threadId}.jsonl`), `${JSON.stringify({
  timestamp: new Date().toISOString(),
  type: 'event_msg',
  payload: {
    type: 'token_count',
    info: { total_token_usage: { input_tokens: 10, output_tokens: 2 } },
    rate_limits: {
      limit_id: 'codex', primary: null, secondary: null,
      credits: { has_credits: !capped, unlimited: false, balance: String(balance) },
      spend_control_reached: null, plan_type: 'test', rate_limit_reached_type: null,
    },
  },
})}\n`)

if (capped) {
  emit({ type: 'turn.failed', error: { message: 'You hit your spend cap set by the owner of your workspace.' } })
  process.exit(1)
}
emit({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: `reply:${prompt.trim()}` } })
emit({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 } })
