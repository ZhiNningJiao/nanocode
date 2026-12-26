#!/usr/bin/python3 -I
"""Stand-in for the claude CLI. Reads the prompt the way the real one does (last argv
after `--`, else stdin), records it, answers in stream-json. Behaviour per run comes from $HOME/ctl.json:
hold (seconds the turn runs), and one-shot counters $HOME/ctl.<name>:
  die / die2: exit at once, before reading the prompt / after it, having reported only a start-up hook
  ghost / ghost_early: main thread exits while another thread lives on, at the end / before the first event
    -> <defunct> leader, empty cmdline, no 'exit' event for the parent ("busy, no process" on Linux)
  unsaved: hangs after its first output, the prompt never saved
  stuck: a thread reads the file named in $HOME/ctl.stuckfile (a hung FUSE mount) while the turn runs"""
import ctypes, json, os, signal, sys, threading, time
home = os.environ['HOME']
def ctl():
    try: return json.load(open(home + '/ctl.json'))
    except Exception: return {}
def take(key):                      # a counter in ctl.json that applies to the next N runs
    p = f'{home}/ctl.{key}'
    try: n = int(open(p).read())
    except Exception: return False
    if n <= 0: return False
    open(p, 'w').write(str(n - 1)); return True
def rec(**kw):
    with open(home + '/received.jsonl', 'a') as f: f.write(json.dumps({'t': time.time(), 'pid': os.getpid(), **kw}, ensure_ascii=False) + '\n')
def out(ev): sys.stdout.write(json.dumps(ev) + '\n'); sys.stdout.flush()
a = sys.argv
if take('die'): rec(kind='died'); sys.stderr.write('fake: dying at start\n'); sys.exit(3)
prompt = a[a.index('--') + 1] if '--' in a else sys.stdin.read()
sid = next((x.split('=', 1)[1] for x in a if x.startswith(('--resume=', '--session-id='))), 'x')
if take('die2'): rec(kind='died'); out({'type': 'system', 'subtype': 'hook_started'}); sys.exit(1)   # prompt read, only a start-up hook seen
ghost_early = take('ghost_early')
stuck = take('stuck')
if stuck:
    threading.Thread(target=lambda: open(open(home + '/ctl.stuckfile').read().strip()).read(), daemon=True).start(); time.sleep(.2)
def ghost():
    threading.Thread(target=lambda: time.sleep(600), daemon=False).start(); time.sleep(.05)
    ctypes.CDLL(None).syscall(60, 0)      # SYS_exit: only this thread
if ghost_early: ghost()
out({'type': 'system', 'subtype': 'init', 'session_id': sid, 'tools': [], 'model': 'fake'})
out({'type': 'stream_event', 'event': {'type': 'message_start', 'message': {}}})
if take('unsaved'): rec(kind='unsaved'); time.sleep(600)   # hangs before the prompt is saved
time.sleep(.1)                         # the real CLI (2.1.283) saves the prompt ~0.1 s after its first output; killed before = never seen
rec(kind='turn', prompt=prompt, argvmax=max(map(len, a)))
t0 = time.monotonic()
while time.monotonic() - t0 < float(ctl().get('hold', 0.05)): time.sleep(.01)   # re-read: a test ends the turn by lowering it
out({'type': 'result', 'subtype': 'success', 'session_id': sid, 'result': 'ok'})
rec(kind='end')
if take('ghost'): ghost()
if stuck: os._exit(0)
