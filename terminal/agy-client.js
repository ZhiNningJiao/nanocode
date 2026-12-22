/**
 * agy-client.js — runs Google's Antigravity CLI (`agy`) behind the interface the
 * codex SDK driver uses (startThread / resumeThread → runStreamed), so a tab
 * whose run profile says `engine: "agy"` gets the codex tab's queue, interrupt,
 * inject and reply log unchanged.
 *
 * One turn = one headless `agy` process (documented stream-json mode): the
 * prompt goes in on stdin, NDJSON comes out and is translated to codex events.
 *
 * Always read-only: writes, commands, URLs and MCP tools are denied, and outside
 * the working directory only `readPaths` may be read. agy has no prompt to fall
 * back on in headless mode, so whatever is not allowed is refused.
 */

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const TOOL_OUTPUT_MAX = 2000
const STDERR_MAX = 4000
const KILL_AFTER_MS = 5000
const TURN_TIMEOUT = '20m'

export function agyReadOnlySettings(readPaths = []) {
  return {
    agentMode: '', // pins the ask-first mode; the default ("auto") approves edits and commands
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    useG1Credits: false, // never spill over into paid credits
    permissions: {
      allow: readPaths.map((p) => `read_file(${p})`),
      deny: ['write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'],
    },
  }
}

const clip = (text) => (text.length > TOOL_OUTPUT_MAX ? `${text.slice(0, TOOL_OUTPUT_MAX)}\n… (${text.length} chars)` : text)

/** Translate agy's NDJSON objects of ONE turn into codex events. */
export function createAgyTranslator() {
  const texts = new Map() // step_index → text so far
  const tools = new Set() // step_index of announced tools

  function* agentStep(step) {
    const id = `agy-${step.step_index}`
    if (step.text_delta) {
      if (!texts.has(id)) yield { type: 'item.started', item: { id, type: 'agent_message', text: '' } }
      texts.set(id, (texts.get(id) || '') + step.text_delta)
      yield { type: 'item.updated', item: { id, type: 'agent_message', text: texts.get(id) } }
    }
    if (step.state === 'DONE' && texts.has(id)) {
      yield { type: 'item.completed', item: { id, type: 'agent_message', text: texts.get(id) } }
      texts.delete(id)
    }
  }

  function* toolStep(step) {
    const id = `agy-${step.step_index}`
    const info = step.tool_info || {}
    const command = `${step.tool_name || info.name || 'tool'} ${JSON.stringify(info.parameters ?? {})}`
    if (!tools.has(id)) {
      tools.add(id)
      yield { type: 'item.started', item: { id, type: 'command_execution', command, status: 'in_progress' } }
    }
    if (step.state === 'DONE') {
      const output = info.error ? `${info.error.type || 'error'}: ${info.error.message || ''}` : info.output
      const text = typeof output === 'string' ? output : JSON.stringify(output ?? '')
      yield {
        type: 'item.completed',
        item: { id, type: 'command_execution', command, aggregated_output: clip(text), exit_code: info.error ? 1 : 0, status: info.error ? 'failed' : 'completed' },
      }
    }
  }

  return function* translate(message) {
    if (message.event === 'init') {
      yield { type: 'thread.started', thread_id: message.conversation_id }
      yield { type: 'turn.started' }
    } else if (message.event === 'step_update') {
      const step = message.step_update
      if (step.step_type === 'agent_response') yield* agentStep(step)
      else if (step.step_type === 'tool') yield* toolStep(step)
    } else if (message.event === 'result') {
      const { status, error, usage } = message.result
      if (status === 'SUCCESS') {
        yield {
          type: 'turn.completed',
          usage: {
            input_tokens: usage?.input_tokens ?? 0,
            cached_input_tokens: usage?.cache_read_tokens ?? 0,
            output_tokens: usage?.output_tokens ?? 0,
          },
        }
      } else {
        yield { type: 'turn.failed', error: { message: error || `agy ended with status ${status}` } }
      }
    }
  }
}

export class AgyClient {
  constructor({ agyPath, env, readPaths }) {
    this.options = { agyPath, env, readPaths }
  }

  startThread(threadOptions) {
    return this.#thread(null, threadOptions)
  }

  resumeThread(id, threadOptions) {
    return this.#thread(id, threadOptions)
  }

  #thread(id, { workingDirectory, model, modelReasoningEffort }) {
    const { agyPath, env, readPaths } = this.options
    const args = [
      '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--no-server', '--disable-slash-commands', '--print-timeout', TURN_TIMEOUT,
      '--settings', JSON.stringify(agyReadOnlySettings(readPaths)),
    ]
    if (model) args.push('--model', model)
    if (modelReasoningEffort) args.push('--effort', modelReasoningEffort)
    if (id) args.push('--conversation', id)
    return {
      runStreamed: async (prompt, { signal } = {}) => ({
        events: runTurn({ agyPath, args, env, cwd: workingDirectory, prompt, signal }),
      }),
    }
  }
}

async function* runTurn({ agyPath, args, env, cwd, prompt, signal }) {
  signal?.throwIfAborted()
  // Own process group: agyPath may be a wrapper script, and a signal must reach agy itself.
  const child = spawn(agyPath, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const closed = new Promise((resolve) => {
    child.once('error', (error) => resolve({ error }))
    child.once('close', (code, sig) => resolve({ code, sig }))
  })
  const killGroup = (sig) => {
    try { process.kill(-child.pid, sig) } catch (err) { if (err.code !== 'ESRCH') throw err }
  }
  let killTimer = null
  const stop = () => {
    if (!child.pid || killTimer) return
    killGroup('SIGINT')
    killTimer = setTimeout(() => killGroup('SIGKILL'), KILL_AFTER_MS)
  }
  signal?.addEventListener('abort', stop, { once: true })

  let stderr = ''
  child.stderr.setEncoding('utf-8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-STDERR_MAX) })
  child.stdin.on('error', () => {}) // agy exited before reading; its exit is reported below
  child.stdin.end(`${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`)

  const translate = createAgyTranslator()
  let sawResult = false
  try {
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      if (!line.trim()) continue
      let message
      try { message = JSON.parse(line) } catch { throw new Error(`agy printed something that is not JSON: ${line.slice(0, 200)}`) }
      if (message.event === 'result') sawResult = true
      yield* translate(message)
    }
    const end = await closed
    signal?.throwIfAborted()
    if (end.error) throw end.error
    if (!sawResult) throw new Error(`agy exited (${end.sig || end.code}) without a result: ${stderr.trim() || 'no message'}`)
  } finally {
    signal?.removeEventListener('abort', stop)
    if (child.exitCode === null && child.signalCode === null) stop()
    await closed
    clearTimeout(killTimer)
  }
}
