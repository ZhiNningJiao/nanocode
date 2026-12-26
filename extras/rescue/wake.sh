#!/usr/bin/env bash
# wake.sh "text" — say something to an agent session through nanocode's own API. Without NANO_MATCH it goes to whoever is on duty.
#
#   NANO_MATCH=<tab id>   which session (substring of session key, tab id, tab label or cwd)
#   SEND_NOW=1            interrupt what it is doing; default 0 = wait until its current turn ends
#   NANO_PORT / NANO_BASE / NANO_SOCK / NANO_TOKEN   where the server is, when it is not the one from the config file
#
# Exit codes: 0 accepted / 1 no such session or server unreachable / 2 refused.
# "Accepted" only means queued. Whether the agent really got it: liveness.py --watch-order.
set -uo pipefail
HERE=$(cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")" && pwd)
exec python3 - "$HERE" "${1:-}" <<'PY'
import base64, http.client, json, os, socket, sys, time, urllib.parse
here, text = sys.argv[1:3]
sys.path.insert(0, here)
import rescue_conf
cfg, env = rescue_conf.load(), os.environ.get

def say(*a, err=False):
    print("[wake-secretary]", *a, file=sys.stderr if err else sys.stdout, flush=True)

if not text:
    text = "【提醒·没给正文】接着干没做完的事"
    say("WARN 调用方没给正文，用默认话：" + text, err=True)
base = urllib.parse.urlparse(env("NANO_BASE") or "http://127.0.0.1:%s" % (env("NANO_PORT") or cfg["nano_port"]))
sock, now = env("NANO_SOCK"), env("SEND_NOW") == "1"

def call(method, path, body=None, timeout=10):
    c = (http.client.HTTPSConnection if base.scheme == "https" else http.client.HTTPConnection)(base.hostname, base.port, timeout=timeout)
    if sock:
        c.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        c.sock.settimeout(timeout)
        c.sock.connect(sock)
    head = {"X-Nanocode-Token": env("NANO_TOKEN")} if env("NANO_TOKEN") else {}
    if body is not None:
        body, head["Content-Type"] = json.dumps(body, ensure_ascii=False).encode(), "application/json"
    c.request(method, base.path.rstrip("/") + path, body, head)
    r = c.getresponse()
    return r.status, r.read().decode("utf-8", "replace")

def open_tab(project, tab):
    """Do what a browser does when it opens this tab: one "attach" message over the terminal websocket. The session stays after we leave."""
    msg = json.dumps({"type": "attach", "sessionType": "bash", "tabType": "codex", "projectId": project, "tabId": tab}).encode()
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) if sock else socket.create_connection((base.hostname, base.port or 80), 5)
    with s:
        s.settimeout(5)
        if sock:
            s.connect(sock)
        s.sendall(("GET %s/ws/terminal HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: %s\r\n%s\r\n" % (
            base.path.rstrip("/"), base.netloc, base64.b64encode(os.urandom(16)).decode(), "X-Nanocode-Token: %s\r\n" % env("NANO_TOKEN") if env("NANO_TOKEN") else "")).encode())
        if b" 101 " not in s.recv(4096).split(b"\r\n")[0]:
            return
        mask = os.urandom(4)
        s.sendall(bytes([0x81, 0x80 | 126]) + len(msg).to_bytes(2, "big") + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(msg)))
        time.sleep(1)

match = env("NANO_MATCH") or ""
if not match:
    try:
        match = json.load(open(env("DUTY_STATUS") or cfg["duty_json"], encoding="utf-8")).get("tab") or ""
    except (OSError, ValueError, AttributeError):
        pass
try:
    code, raw = call("GET", "/api/sessions", timeout=5)
    arr = json.loads(raw)
    arr = arr if isinstance(arr, list) else arr["sessions"]
except (OSError, ValueError, KeyError, TypeError, http.client.HTTPException) as e:
    say("server unreachable: %s（%s）" % (base.geturl(), e), err=True)
    sys.exit(1)
arr = [s for s in arr if s.get("type") in ("claude", "codex")]
key = next((s["sessionKey"] for s in arr if match.lower() in " ".join(str(s.get(k) or "") for k in ("sessionKey", "tabId", "tabLabel", "cwd")).lower()), "")
if not key and match:
    # a Codex tab that nobody opened since nanocode started is not listed
    r = next((r for n, r in rescue_conf.seats(cfg).items() if r["engine"] == "codex" and match in (n, r["tab"])), None)
    key = "%s:codex:%s" % (r["project"], r["tab"]) if r else ""
if not key:
    say("no matching secretary session found: %s（有的会话：%s）" % (match, ", ".join(str(s.get("sessionKey")) for s in arr)[:300]), err=True)
    sys.exit(1)
say("target session: %s (sendNow=%d)" % (key, now))
try:
    send = lambda: call("POST", "/api/sessions/%s/inject" % urllib.parse.quote(key, safe=""), {"text": text, "sendNow": now})
    code, raw = send()
    if code == 404 and ":codex:" in key:
        open_tab(*key.split(":codex:"))
        code, raw = send()
except (OSError, http.client.HTTPException) as e:
    say("inject request failed: %s" % e, err=True)
    sys.exit(2)
say("HTTP %d: %s" % (code, raw[:300]))
if code != 200:
    say("inject failed (HTTP %d)" % code, err=True)
    sys.exit(2)
say("OK — injected: " + text)
PY
