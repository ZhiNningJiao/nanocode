// Tests only. LAB_CLOCK=1: wall clock runs fast and is stepped back 3 s every 0.5 s (some hosts, WSL2 for one, do this).
if (process.env.LAB_CLOCK) {
  const Real = Date, { performance } = require('node:perf_hooks'), t0 = Real.now()
  const now = () => { const m = performance.now(); return Math.round(t0 + m + 6 * (m % 500)) }
  globalThis.Date = class extends Real { constructor(...a) { a.length ? super(...a) : super(now()) } static now() { return now() } }
}
// make child_process.spawn fail the way the kernel/node do. $HOME/ctl.spawn = {"code":"E2BIG","n":1}
const cp = require('node:child_process'), fs = require('node:fs'), { EventEmitter } = require('node:events'), { PassThrough } = require('node:stream')
const real = cp.spawn, F = process.env.HOME + '/ctl.spawn'
cp.spawn = function (cmd, args, opts) {
  if (JSON.stringify(args || []).includes('--output-format=stream-json')) {
    let c = null; try { c = JSON.parse(fs.readFileSync(F, 'utf8')) } catch {}
    if (c && c.n > 0) {
      fs.writeFileSync(F, JSON.stringify({ ...c, n: c.n - 1 }))
      const err = Object.assign(new Error(`spawn ${c.code}`), { code: c.code, syscall: 'spawn' })
      if (['EACCES', 'EAGAIN', 'EMFILE', 'ENFILE', 'ENOENT'].includes(c.code)) { // node emits these, throws the rest
        const p = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), stdio: [], pid: undefined, kill() { return false } })
        for (let i = 0; i < 6; i++) p.stdio.push(new PassThrough())
        process.nextTick(() => p.emit('error', err)); return p
      }
      throw err
    }
  }
  const p = real.apply(this, arguments)
  // $HOME/ctl.nokill: signals do nothing, like a main thread hung inside a read on a stalled mount
  if (JSON.stringify(args || []).includes('--output-format=stream-json') && fs.existsSync(process.env.HOME + '/ctl.nokill')) p.kill = () => true
  return p
}
require('node:module').syncBuiltinESMExports()
