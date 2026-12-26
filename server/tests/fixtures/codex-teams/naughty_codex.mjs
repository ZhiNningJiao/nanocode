#!/usr/bin/env node
// `codex exec --experimental-json` that misbehaves on demand; the prompt says how. Anything else is answered with "echo <prompt>".
import { spawn } from 'node:child_process'
import { closeSync, readFileSync } from 'node:fs'
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n')
if (process.env.DIE_AT_START) { closeSync(0); process.stderr.write('Error: cannot read config.toml\n'); process.exit(3) } // never reads what it is sent
const prompt = readFileSync(0, 'utf8').trim()
const answer = (text) => { say({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text } }); say({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }) }
say({ type: 'thread.started', thread_id: '00000000-0000-4000-8000-000000000001' }); say({ type: 'turn.started' })
const forever = () => setInterval(() => {}, 1000)
const [how] = prompt.split(' ')
if (how === 'fail') { say({ type: 'turn.failed', error: { message: 'usage limit reached' } }); process.exitCode = 1
} else if (how === 'hang') { // silent, deaf to SIGTERM, with a command running in a session of its own
  process.on('SIGTERM', () => {})
  const c = spawn('sleep', ['987654'], { detached: true, stdio: 'ignore' })
  say({ type: 'item.started', item: { id: 'c', type: 'command_execution', command: `sleep pid=${c.pid}`, status: 'in_progress' } }); forever()
} else if (how === 'ghost' || how === 'orphan') {
  // Leaves behind a process that has its output open: `ghost` goes on talking through it, `orphan` only keeps it from ending.
  const late = JSON.stringify({ type: 'item.completed', item: { id: 'item_9', type: 'agent_message', text: 'GHOST' } })
  const last = JSON.stringify({ type: 'turn.failed', error: { message: 'GHOST ERROR' } })
  spawn('sh', ['-c', how === 'ghost' ? `(sleep 1; echo '${late}'; sleep 1; echo '${last}') &` : '(sleep 60) &'], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] })
  if (how === 'ghost') { process.on('SIGTERM', () => {}); forever() } else setTimeout(() => process.kill(process.pid, 'SIGKILL'), 300)
} else if (how === 'slow') setTimeout(() => answer(`echo ${prompt}`), 1500)
else answer(`echo ${prompt}`)
