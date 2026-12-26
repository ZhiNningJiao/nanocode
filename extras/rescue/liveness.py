#!/usr/bin/env python3
"""liveness.py — is this agent session alive, stuck, or just quiet? And: free it, stop it, wait for it to answer.

Every other script asks here; none keeps its own idea of "alive". One JSON line on stdout, exit code 0 (2 = bad arguments).

  liveness.py --tab TAB --cfg CONFIG_DIR [--port 9475]                     verdict for one tab
  liveness.py --seat TAB:CONFIG_DIR [--seat …]                             can it take over right now?
  liveness.py --watch-order ID --tab TAB --cfg DIR --since SID:SIZE        did the order with this id reach its session file, and did it answer?
  liveness.py --unstick TAB:CONFIG_DIR --project P                         free a stuck tab (touches ZOMBIE only)
  liveness.py --stop-turn TAB --project P                                  make it stop; --reset-session TAB gives the tab a new session
  liveness.py --owner-look --tab TAB --cfg DIR                             is it really working?
  liveness.py --agent-quota [SEAT …]                                       what a Codex seat has left (costs nothing to ask)

Verdicts
  API_DOWN       nanocode does not answer
  NO_SESSION     the tab has no live session
  UNKNOWN        cannot see the processes (server on another machine, claude_driver is not "cli", busy but the file was just written)
  JSONL_MISSING  the session file cannot be found, so its age proves nothing
  ZOMBIE         shown as busy, but two looks apart there is no session process and the file has not grown: anything sent to it only queues up
  IO_STALL       every session process hangs on a network file system; another seat would hang as well
  HUNG           a process is there, but nothing was written for a long time
  ALIVE / IDLE   working / waiting

How a session process is recognised: a descendant of the process that listens on nanocode's port whose arguments carry this exact session id
(`claude --print --resume=<sid>` and friends), or, for a Codex seat, `codex exec` with that seat's CODEX_HOME. Taking a stranger for a session
process only makes us slower; missing one would declare a living agent dead and give you two of them, so when in doubt it counts as alive.

Freeing a stuck tab (unstick) uses nanocode's own forced interrupt with flush: "busy" is cleared and queued messages go out as one turn.
Restarting the server would lose them. For a seat that is not on duty the queued messages are old, so it is told to ignore them.

What counts as "it answered": the order's id is in the part of the session file that was written after we sent it, and a real reply follows.
"The file grew" is not enough, and neither is "the server accepted the message". The model is read from that reply, not from the tab setting.

A Codex seat writes nothing while it thinks hard or compacts, so with a process running it gets 10 minutes, 15 when its context is nearly full.
"""
import argparse
import calendar
import glob
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import rescue_conf

CFG = rescue_conf.load()
FUSE_WCHAN = ("fuse", "request_wait_answer")
STORE_REL = os.path.join("data", "nanocode.json")


NEW_THREAD = "new"           # ChatGPT 席的标签开着、还没说过第一句话：没有会话号
AGENT_FRESH_SEC = 600        # ChatGPT 席有进程时，会话文件多久没动还算在干活（它长想的时候不写）
AGENT_SQUEEZE_SEC = 900      # 上下文快满了：多半在压缩，再放宽


def agent_seats():
    """{席位名: 登记的那一行}，只要 ChatGPT 席（engine 不是 claude）。每次现读：席位表可以在运行中改。"""
    try:
        return {n: r for n, r in rescue_conf.seats(rescue_conf.load(), tabs=False).items() if r["engine"] != "claude"}
    except (OSError, ValueError) as e:
        print("席位表读不了：%s" % e, file=sys.stderr)
        return {}


def agent_seat(key):
    """席位名 / 标签 / 家目录 → 那一行；不是 ChatGPT 席 = None。"""
    return next((r for n, r in agent_seats().items() if key and key in (n, r.get("tab"), r.get("home"))), None)


def _cfg_of(tab, cfg):
    """这个标签的会话文件在哪：ChatGPT 席是它自己的家，别的照给的配置目录。"""
    seat = agent_seat(tab)
    return seat["home"] if seat else cfg


def _rollouts(home):
    return glob.glob(os.path.join(home, "sessions", "*", "*", "*", "rollout-*.jsonl"))


def pool_name(path):
    """池名：配置目录 basename 去掉前导点（~/.claude-work 和本机副本 claude-work 都是 claude-work）。"""
    return os.path.basename((path or "").rstrip("/")).lstrip(".")


def local_jsonl_path(cfg_dir, sid):
    """当值会话 jsonl 的权威路径：本机池优先，没有本机池才用 cfg 下那份。找不到返回 ""。"""
    if not sid:
        return ""
    if agent_seat(cfg_dir):
        hits = [p for p in _rollouts(cfg_dir) if p.endswith("-%s.jsonl" % sid)]
        return max(hits, key=os.path.getmtime) if hits else ""
    # 有本机副本就只看本机的：那个目录在共享盘上时，盘一卡，stat 会把本进程一起卡住
    pools = CFG["local_pools_dir"]
    local_pool = os.path.join(pools, pool_name(cfg_dir)) if pools else ""
    root = local_pool if local_pool and os.path.isdir(local_pool) else cfg_dir
    hits = glob.glob(os.path.join(root, "projects", "*", sid + ".jsonl"))
    return max(hits, key=os.path.getmtime) if hits else ""


def _fetch_sessions(base, timeout=6):
    """/api/sessions 的列表，或 None（API 不通）。只调这一个接口，不碰 list / preview。"""
    try:
        with urllib.request.urlopen(base.rstrip("/") + "/api/sessions", timeout=timeout) as r:
            arr = json.load(r)
    except Exception:
        return None
    return arr if isinstance(arr, list) else arr.get("sessions", [])


def _sessions(base, tab, timeout=6):
    """(busy, sid) 或 None（API 不通）或 (None, "")（查无 tab）。"""
    arr = _fetch_sessions(base, timeout)
    if arr is None:
        return None
    found = _pick(arr, tab)
    seat = agent_seat(tab) if found[1] in ("", NEW_THREAD) else None
    if not seat:
        return found
    at_rest = _agent_idle(base, seat, timeout)
    return (found[0], at_rest[1] or found[1]) if found[1] and at_rest else at_rest      # 有的版本这里不给会话号，标签上有


def _pick(arr, tab):
    for s in arr:
        key = str(s.get("sessionKey") or "")
        if s.get("type") == "codex" or ":codex:" in key:
            if str(s.get("tabId") or "") == tab or key.endswith(":codex:" + tab):
                return bool(s.get("busy")), str(s.get("codexThreadId") or NEW_THREAD)
        elif str(s.get("tabId") or "") == tab or key.endswith(":claude:" + tab):
            return bool(s.get("busy")), str(s.get("claudeSessionId") or "")
    return None, ""


def _agent_idle(base, seat, timeout=6):
    """ChatGPT 席的标签没人点开、也没投过话时不在 /api/sessions 里（会话服务重启后都这样），但投一句它就开：标签还在 = 闲着。"""
    try:
        with urllib.request.urlopen("%s/api/projects/%s/tabs" % (base.rstrip("/"), seat["project"]), timeout=timeout) as r:
            tabs = json.load(r)
    except Exception:
        return None
    t = next((t for t in tabs if t.get("id") == seat["tab"]), None)
    return (None, "") if t is None else (False, str(t.get("codexThreadId") or NEW_THREAD))


def _is_local(base):
    return urllib.parse.urlparse(base).hostname in ("127.0.0.1", "localhost", "::1")


def _port(base):
    p = urllib.parse.urlparse(base)
    return p.port or (443 if p.scheme == "https" else 80)


# ---- /proc（本机内存文件系统，不会卡）----

def _own_pids():
    me = os.getuid()
    for d in os.listdir("/proc"):
        if d.isdigit():
            try:
                if os.stat("/proc/" + d).st_uid == me:
                    yield int(d)
            except OSError:
                pass


def _read(path, mode="rb"):
    try:
        with open(path, mode) as f:
            return f.read()
    except OSError:
        return None


def _listen_inodes(port):
    inodes = set()
    for fn in ("/proc/net/tcp", "/proc/net/tcp6"):
        for line in (_read(fn, "r") or "").splitlines()[1:]:
            f = line.split()
            if len(f) > 9 and f[3] == "0A" and int(f[1].rsplit(":", 1)[1], 16) == port:
                inodes.add(f[9])
    return inodes


def _listener_pids(port, pids):
    """监听 port 的本账号进程（按 socket inode 对 /proc/<pid>/fd）。"""
    want = {"socket:[%s]" % i for i in _listen_inodes(port)}
    out = []
    if not want:
        return out
    for pid in pids:
        try:
            fds = os.listdir("/proc/%d/fd" % pid)
        except OSError:
            continue
        for fd in fds:
            try:
                if os.readlink("/proc/%d/fd/%s" % (pid, fd)) in want:
                    out.append(pid)
                    break
            except OSError:
                pass
    return out


def _claude_driver(pid):
    """nanocode store 里的 claude_driver（读监听进程 cwd 下 data/nanocode.json）；读不到返回 None。"""
    raw = _read(os.path.join("/proc/%d/cwd" % pid, STORE_REL))
    try:
        return (json.loads(raw).get("settings") or {}).get("claude_driver") if raw else None
    except (ValueError, AttributeError):
        return None


def _descendants(roots, pids):
    children = {}
    for pid in pids:
        st = _read("/proc/%d/stat" % pid, "r")
        if st:
            children.setdefault(int(st.rsplit(")", 1)[1].split()[1]), []).append(pid)
    out, todo = set(), list(roots)
    while todo:
        for c in children.get(todo.pop(), []):
            if c not in out:
                out.add(c)
                todo.append(c)
    return out


def _is_session_argv(argv, sid, pid, pool):
    """见文件开头。argv 是 /proc/<pid>/cmdline 按 \\0 切开的 str 列表。"""
    if not argv:
        return False
    if os.path.basename(argv[0]) in ("bash", "sh") and len(argv) >= 3 and argv[1] in ("-lc", "-c"):
        body = argv[2]
        if "exec claude " not in body:
            return False
        if "'--resume=%s'" % sid in body or "'--session-id=%s'" % sid in body:
            return True
        cont = "'--continue'" in body
    else:
        if "--print" not in argv:
            return False
        for i, a in enumerate(argv):
            if a in ("--resume=" + sid, "--session-id=" + sid):
                return True
            if a in ("--resume", "--session-id") and i + 1 < len(argv) and argv[i + 1] == sid:
                return True
        cont = "--continue" in argv
    if not cont:
        return False
    env = _read("/proc/%d/environ" % pid) or b""
    for kv in env.split(b"\0"):
        if kv.startswith(b"CLAUDE_CONFIG_DIR="):
            return pool_name(kv[len(b"CLAUDE_CONFIG_DIR="):].decode("utf-8", "replace")) == pool
    return False


def _is_agent_proc(argv, pid, seat):
    """ChatGPT 席这一轮的 codex：一个标签一个家，家对上就是它（第一轮的命令行里还没有会话号，不能拿会话号认）。它起的命令也带着这个环境变量，所以还要看 exec。"""
    if "exec" not in argv or "--experimental-json" not in argv:
        return False
    env = dict(kv.split(b"=", 1) for kv in (_read("/proc/%d/environ" % pid) or b"").split(b"\0") if b"=" in kv)
    return (env.get(b"CODEX_HOME") or env.get(b"HOME", b"") + b"/.codex").decode("utf-8", "replace") == seat["home"]


def _proc_age(pid):
    """这个进程起来多少秒了；看不到 = 0。"""
    try:
        with open("/proc/%d/stat" % pid) as f, open("/proc/uptime") as u:
            return float(u.read().split()[0]) - int(f.read().rpartition(")")[2].split()[19]) / os.sysconf("SC_CLK_TCK")
    except (OSError, ValueError, IndexError):
        return 0


def kill_agent_turn(seat, base, min_age=0):
    """ChatGPT 席这一轮的 codex 连它起的命令一起硬停（会话服务随后自己清「忙」，排着的话接着发）。→ 停了几个 codex 进程
    min_age：只停起来超过这么多秒的（刚起来的那个正拿着排着的话，停了它话就丢了）。"""
    roots, pids = _view(_port(base))
    mine = [p for p, _, _ in _session_procs("", seat["seat"], roots, pids) if _proc_age(p) >= min_age] if roots else []
    for pid in list(_descendants(mine, pids)) + mine:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    return len(mine)


def _view(port):
    """(nanocode 监听进程列表, 本账号全部 pid)。看不到监听者 → ([], pids)。"""
    pids = [p for p in _own_pids() if p != os.getpid()]
    return _listener_pids(port, pids), pids


def _session_procs(sid, pool, roots, pids):
    """nanocode 子孙里属于该会话的进程：[(pid, state, wchan)]。"""
    me, out = os.getpid(), []
    seat = agent_seats().get(pool)
    for pid in sorted(_descendants(roots, pids)):
        if pid == me:
            continue
        raw = _read("/proc/%d/cmdline" % pid)
        if not raw:
            continue
        argv = [a.decode("utf-8", "replace") for a in raw.rstrip(b"\0").split(b"\0")]
        if not (_is_agent_proc(argv, pid, seat) if seat else _is_session_argv(argv, sid, pid, pool)):
            continue
        st = _read("/proc/%d/stat" % pid, "r")
        wchan = (_read("/proc/%d/wchan" % pid, "r") or "").strip()
        if st:
            out.append((pid, st.rsplit(")", 1)[1].split()[0], wchan))
    return out


def ensure_session(base, project, tab, wait_sec=60, _sleep=time.sleep):
    """无浏览器拉起 tab 的会话。→ {"ok": bool, "http": int|None, "body": str, "sid": str, "why": str, "readOnly": bool}。"""
    if agent_seat(tab):   # ChatGPT 席：标签在就行，投一句话会话服务自己会打开它
        s = _sessions(base, tab)
        return {"ok": bool(s and s[1]), "http": None, "body": "", "sid": s[1] if s else "", "why": "投一句就会打开" if s and s[1] else "标签不在了"}
    url = "%s/api/projects/%s/tabs/%s/claude-session" % (base.rstrip("/"), urllib.parse.quote(project, safe=""),
                                                        urllib.parse.quote(tab, safe=""))
    out = {"ok": False, "http": None, "body": "", "sid": "", "why": ""}
    try:
        req = urllib.request.Request(url, data=b"", method="POST")
        with urllib.request.urlopen(req, timeout=30) as r:
            out["http"], out["body"] = r.status, r.read(400).decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        out["http"], out["body"] = e.code, (e.read(400) or b"").decode("utf-8", "replace")
    except Exception as e:  # 端口不通 / 超时
        out["why"] = "POST 失败：%s" % type(e).__name__
        return out
    try:
        body = json.loads(out["body"])
    except ValueError:
        body = {}
    if out["http"] != 200 or body.get("ok") is not True:
        out["why"] = "接口回 http=%s（404 且不是 JSON = nanocode 没装无浏览器开会话补丁）" % out["http"]
        return out
    # readOnly:true = 会话锁（~/.nanocode/session-locks，跨机器，心跳 120s 过期）在另一台 nanocode 手里。会话照样在
    # /api/sessions 里，第一条用户消息（桥 / 叫醒的 inject）会抢锁（nanocode steal-on-user-message），所以算拉起，标出来。
    out["readOnly"] = body.get("readOnly") is True
    out["lockHolderPort"] = body.get("lockHolderPort")
    deadline = time.time() + wait_sec
    while True:
        s = _sessions(base, tab)
        if s and s[1]:
            out.update(ok=True, sid=s[1], why="已拉起" + ("（只读：锁在 :%s，第一条用户消息会抢锁）" % out.get("lockHolderPort") if out.get("readOnly") else ""))
            return out
        if time.time() >= deadline:
            out["why"] = "接口回 ok，但 %ds 内 /api/sessions 里没出现这个 tab" % wait_sec
            return out
        _sleep(2)


def _post(base, path, body, timeout=12):
    """POST JSON → (http 或 None, dict)。会话服务的接口，只在本机回环上调。"""
    req = urllib.request.Request(base.rstrip("/") + path, data=json.dumps(body, ensure_ascii=False).encode(), method="POST",
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            code, raw = r.status, r.read(4000)
    except urllib.error.HTTPError as e:
        code, raw = e.code, e.read(4000) or b""
    except Exception as e:
        return None, {"error": type(e).__name__}
    try:
        out = json.loads(raw)
    except ValueError:
        out = {}
    return code, out if isinstance(out, dict) else {}


def _tab_api(base, project, tab, action, body):
    q = urllib.parse.quote
    return _post(base, "/api/projects/%s/tabs/%s/%s" % (q(project, safe=""), q(tab, safe=""), action), body)


def interrupt(base, project, tab, force=True, flush=True):
    return _tab_api(base, project, tab, "interrupt" + ("?" + "&".join(k + "=1" for k, v in (("force", force), ("flush", flush)) if v)
                                                       if force or flush else ""), {"force": force, "andFlush": flush})


def _has_proc(base, cfg, sid):
    """这个会话有没有进程；看不见进程（不是本机 / 找不到监听者 / 驱动不是 cli）= None。"""
    if not _is_local(base):
        return None
    roots, pids = _view(_port(base))
    if not roots or (not agent_seat(cfg) and {_claude_driver(r) for r in roots} != {"cli"}):
        return None
    return bool(_session_procs(sid, pool_name(cfg), roots, pids))


def _tail(path, size=4 << 20):
    with open(path, "rb") as f:
        f.seek(0, 2)
        f.seek(max(0, f.tell() - size))
        return f.read().decode("utf-8", "replace").splitlines()


def _is_rollout(path):
    return os.path.basename(path or "").startswith("rollout-")


def _epoch(stamp):
    return calendar.timegm(time.strptime(stamp[:19], "%Y-%m-%dT%H:%M:%S"))


def _rows_back(path, *marks):
    """会话文件末尾往前，含这些字样的行。"""
    for ln in reversed(_tail(path) if path else []):
        if any(m in ln for m in marks):
            try:
                o = json.loads(ln)
                if isinstance(o.get("payload"), dict):
                    yield o, o["payload"]
            except (ValueError, AttributeError):
                continue


def _said_in(p):
    """rollout 的一行 → 它说的话（没有 = ""）。"""
    if p.get("type") != "message" or p.get("role") != "assistant":
        return ""
    return " ".join(" ".join(str(c.get("text") or "") for c in p.get("content") or [] if isinstance(c, dict)).split())


def _turn_error(p):
    """rollout 的 task_complete → 这一轮报的错；没报错 = ""。"""
    e = p.get("error") if p.get("type") == "task_complete" else None
    return "" if not e else json.dumps(e if isinstance(e, dict) else {"message": str(e)}, ensure_ascii=False)


def agent_context(path):
    """(最后一次的上下文 token 数, 窗口多大)；读不到 = (0, 0)。"""
    for _o, p in _rows_back(path, '"token_count"'):
        info = p.get("info") if p.get("type") == "token_count" else None
        if info:
            return int((info.get("last_token_usage") or {}).get("total_tokens") or 0), int(info.get("model_context_window") or 0)
    return 0, 0


def _agent_model(path):
    """这一轮真在用的型号：每次模型回完它自己记一行，没有就看这一轮开头记的。"""
    return next((str(p["model"]) for o, p in _rows_back(path, '"token_usage_record"', '"turn_context"')
                 if o.get("type") in ("token_usage_record", "turn_context") and p.get("model")), "")


def _agent_quiet_ok(path, age):
    """ChatGPT 席有进程、会话文件 age 秒没动：还算在干活的理由；不算 = ""。"""
    if age < AGENT_FRESH_SEC:
        return "在想" if age >= 60 else "还有动静"
    used, window = agent_context(path)
    if window and used >= 0.7 * window and age < AGENT_SQUEEZE_SEC:
        return "多半在整理记忆"
    return ""


def _age_of(path, seat, now):
    """会话文件多少秒没动。ChatGPT 席连它派的帮手一起看（帮手各写各的会话文件，都在同一个家里）。"""
    return int(now - max([os.path.getmtime(path)] + ([os.path.getmtime(p) for p in _rollouts(seat["home"])] if seat else [])))


def last_said(path, _now=time.time):
    """会话文件末尾 → (它最后一句话的前 40 个字, 几秒前, 最近三条回复是不是全是接口报错)。没有 = ("", None, …)。"""
    errs = []
    if _is_rollout(path):
        for o, p in _rows_back(path, '"task_complete"', '"assistant"'):
            said = _said_in(p)
            if said:
                return said[:40] + ("…" if len(said) > 40 else ""), max(0, int(_now() - _epoch(o["timestamp"]))), bool(errs) and all(errs[:3])
            if p.get("type") == "task_complete":
                errs.append(bool(_turn_error(p)))
        return "", None, bool(errs) and all(errs[:3])
    for ln in reversed(_tail(path) if path else []):
        if '"assistant"' not in ln:
            continue
        try:
            o = json.loads(ln)
            if o.get("type") != "assistant" or o.get("isSidechain"):
                continue
            errs.append(o.get("isApiErrorMessage") is True)
            if errs[-1] or o["message"].get("model") == "<synthetic>":
                continue
            said = " ".join(" ".join(c.get("text", "") for c in o["message"]["content"] if c.get("type") == "text").split())
            if said:
                try:
                    at = calendar.timegm(time.strptime(o["timestamp"][:19], "%Y-%m-%dT%H:%M:%S"))
                except (KeyError, ValueError, TypeError):
                    at = os.path.getmtime(path)
                return said[:40] + ("…" if len(said) > 40 else ""), max(0, int(_now() - at)), all(errs[:3])
        except (ValueError, KeyError, TypeError, AttributeError):
            continue
    return "", None, bool(errs) and all(errs[:3])


def _command_running(roots, since):
    """这些进程下面有没有 since 之后才起的命令：最后一次写会话文件是「要跑这条命令」，命令还没回来，文件才没动。
    后台命令一起就会往会话文件写一笔（起得比最后那次写早），不算。"""
    up = float((_read("/proc/uptime", "r") or "0").split()[0])
    for pid in _descendants(roots, list(_own_pids())):
        raw, st = _read("/proc/%d/cmdline" % pid), _read("/proc/%d/stat" % pid, "r")
        if raw and st and os.path.basename(raw.split(b"\0")[0]) in (b"bash", b"sh", b"zsh"):
            if time.time() - up + int(st.rsplit(")", 1)[1].split()[19]) / os.sysconf("SC_CLK_TCK") >= since - 0.05:
                return True
    return False


def owner_look(tab, cfg, base, fresh_sec=300, cmd_sec=1200, looks=3, gap=4, _sleep=time.sleep):
    """主人亲口说「救秘书」时问的：它是不是真在干活。→ {state: working | idle | stuck, why, said, said_age}
    working 要拿得出证据：有会话进程，而且 fresh_sec 内有输出（它自己或它派的子 agent 的文件），或者正跑着一条命令。
    「会话文件刚写过」单独不算（可能刚写完进程就没了）。显示在忙却没进程要连看 3 次，免得撞上一轮刚开头。"""
    out = {"state": "stuck", "why": "", "said": "", "said_age": None}
    seat = agent_seat(tab)
    cfg = _cfg_of(tab, cfg)
    for i in range(looks):
        s = _sessions(base, tab)
        if not s or not s[1]:
            return dict(out, why="会话服务没回应" if s is None else "没有活会话")
        busy, sid = s
        pool = _pool_of(cfg, sid)
        path = local_jsonl_path(pool, sid)
        if path:
            out["said"], out["said_age"], errs = last_said(path)
        if not busy:
            return dict(out, state="idle", why="闲着")
        roots, pids = _view(_port(base))
        procs = _session_procs(sid, pool_name(pool), roots, pids) if roots else []
        if procs:
            break
        if i + 1 < looks:
            _sleep(gap)
    else:
        return dict(out, why="显示在忙，连看 %d 次都没有会话进程" % looks)
    if not path:
        return dict(out, why="有进程，但找不到会话文件")
    if errs:
        return dict(out, why="最近几条回复全是接口报错")
    if all(st == "D" and any(k in w for k in FUSE_WCHAN) for _, st, w in procs):
        return dict(out, why="会话进程卡在共享盘上")
    wrote = os.path.getmtime(path)
    subs = [os.path.getmtime(f) for f in glob.glob(os.path.join(path[:-len(".jsonl")], "**", "*.jsonl"), recursive=True)]
    age = int(time.time() - max([wrote] + subs))
    if seat:
        age = _age_of(path, seat, time.time())
        quiet = _agent_quiet_ok(path, age)
        if quiet and age >= fresh_sec:
            return dict(out, state="working", why="正在干活，%s（%d 分钟没出声）" % (quiet, age // 60))
    if age < fresh_sec:
        return dict(out, state="working", why="正在干活，%d 秒前还有动静" % age)
    if age < cmd_sec and _command_running([p for p, _, _ in procs], wrote):
        return dict(out, state="working", why="正在跑一条命令，跑了 %d 分钟" % (age // 60))
    return dict(out, why="有进程，但 %d 分钟没有输出，也没在跑命令" % (age // 60))


STALE_NOTE = ("【席位体检·不用回】你这个标签刚才卡死了，刚被解开。前面排着的都是卡死期间积下的旧消息，已经过时："
              "一条都别处理，不发消息、不接着干，回一个「好」就结束。")


def unstick(tab, cfg, base, project, fresh_sec=300, recheck_sec=20, wait_sec=40, stale=False, _sleep=time.sleep, _now=time.time):
    """死标签（ZOMBIE）解开。→ {tab, was, did, ok, why}。不是 ZOMBIE 就什么都不做（did=False，ok = 本来就不用解）。"""
    seat = agent_seat(tab)
    cfg = _cfg_of(tab, cfg)
    r = judge(tab, cfg, base, fresh_sec=fresh_sec, recheck_sec=recheck_sec, _sleep=_sleep, _now=_now)
    out = {"tab": tab, "was": r["verdict"], "did": False, "ok": r["verdict"] in ("ALIVE", "IDLE"), "why": r["why"]}
    if r["verdict"] != "ZOMBIE":
        return out
    if stale:
        _post(base, "/api/sessions/%s/inject" % urllib.parse.quote("%s:%s:%s" % (project, "codex" if seat else "claude", tab), safe=""), {"text": STALE_NOTE, "sendNow": False})
    code, body = interrupt(base, project, tab)
    out["did"] = True
    if code != 200:
        return dict(out, ok=False, why="会话服务不肯解开（http=%s %s）" % (code, body.get("error") or body.get("reason") or ""))
    end = _now() + wait_sec
    while True:
        s = _sessions(base, tab)
        if s and s[1]:
            if not s[0]:
                return dict(out, ok=True, why="解开了，现在闲着")
            jp = local_jsonl_path(cfg, s[1])
            up = _has_proc(base, cfg, s[1])
            # 进程刚起来、文件还是几小时前的：这时说「好了」，下一问 seat_ready 会当它卡死。等它真写了才算
            if up and jp and _now() - os.path.getmtime(jp) < fresh_sec:
                return dict(out, ok=True, why="解开了，正在处理排着的消息")
        if _now() >= end:
            if s and s[1] and _has_proc(base, cfg, s[1]):
                return dict(out, ok=False, why="解开后进程起来了，但 %d 秒没写过东西" % wait_sec)
            return dict(out, ok=False, why="让会话服务强制解开过，%d 秒后还是显示在忙、没有进程" % wait_sec)
        _sleep(2)


def stop_turn(tab, base, project, wait_sec=12, _sleep=time.sleep, _now=time.time):
    """让标签停笔：先好好停，6 秒不停就硬停。排着的消息不放出来。→ {ok, was_busy, why}。"""
    s = _sessions(base, tab)
    if not s or not s[1]:
        return {"ok": True, "was_busy": False, "why": "没有活会话，本来就没在写"}
    if not s[0]:
        return {"ok": True, "was_busy": False, "why": "本来就闲着"}
    t0, hard = _now(), False
    interrupt(base, project, tab, force=False, flush=False)
    while _now() - t0 < wait_sec:
        _sleep(1)
        s = _sessions(base, tab)
        if not s or not s[0]:
            return {"ok": True, "was_busy": True, "why": "已经停笔" + ("（硬停的）" if hard else "")}
        if not hard and _now() - t0 >= 6:
            hard = True
            interrupt(base, project, tab, force=True, flush=False)
    seat = agent_seat(tab)   # ChatGPT 席停掉一轮，会话服务马上拿排着的话起下一轮：一轮轮硬停，停到它真闲下来（没发的话由新秘书去群里补）
    for _ in range(10 if seat else 0):
        kill_agent_turn(seat, base)
        _sleep(1)
        s = _sessions(base, tab)
        if not s or not s[0]:
            return {"ok": True, "was_busy": True, "why": "已经停笔（硬停的）"}
    return {"ok": False, "was_busy": True, "why": "%d 秒没停下来" % wait_sec}


def reset_session(tab, base, project):
    """同一个标签换个新会话（会话服务自己的 reset）：杀掉旧进程、清忙、丢掉排队的消息、换新会话号。旧会话文件还在盘上。"""
    seat = agent_seat(tab)
    if seat:   # codex 标签没有 reset：先停干净，再让它忘掉会话号，下一句就是新会话
        stopped = stop_turn(tab, base, project)
        if not stopped["ok"]:
            kill_agent_turn(seat, base)
            time.sleep(2)
        code, body = _tab_api(base, project, tab, "codex/new-thread", {})
        return {"ok": code == 200, "http": code, "sid": "", "discarded": None, "why": "" if code == 200 else "http=%s" % code}
    code, body = _tab_api(base, project, tab, "reset", {})
    return {"ok": code == 200 and body.get("ok") is True, "http": code, "sid": body.get("newSessionId") or "",
            "discarded": body.get("discarded"), "why": "" if code == 200 else "http=%s %s" % (code, body.get("error") or "")}


def judge(tab, cfg, base="http://127.0.0.1:9475", fresh_sec=300, stale_sec=1200, recheck_sec=20,
          _sleep=time.sleep, _now=time.time):
    res = {"tab": tab, "verdict": "", "busy": None, "sid": "", "jsonl": "", "jsonl_age": None,
           "procs": [], "why": ""}
    seat = agent_seat(tab)
    cfg = _cfg_of(tab, cfg)
    s = _sessions(base, tab)
    if s is None:
        res.update(verdict="API_DOWN", why="nanocode /api/sessions 不通")
        return res
    busy, sid = s
    res.update(busy=busy, sid=sid)
    if not sid:
        res.update(verdict="NO_SESSION", why="/api/sessions 查无 tab 的活会话")
        return res
    jp = local_jsonl_path(cfg, sid)
    if jp:
        res.update(jsonl=jp, jsonl_age=_age_of(jp, seat, _now()))
    if not _is_local(base):
        res.update(verdict="UNKNOWN", why="nanocode 不在本机，看不到进程")
        return res
    roots, pids = _view(_port(base))
    if not roots:
        res.update(verdict="UNKNOWN", why="找不到监听 %s 的本账号进程，看不到会话进程" % _port(base))
        return res
    drivers = {_claude_driver(r) for r in roots}
    if drivers != {"cli"} and not seat:   # ChatGPT 席每一轮也是一个进程，和这个设置无关
        res.update(verdict="UNKNOWN", why="nanocode 驱动不是 cli（store claude_driver=%s），进程形状不同，不判" %
                   ",".join(sorted(str(d) for d in drivers)))
        return res
    pool = pool_name(cfg)
    procs = _session_procs(sid, pool, roots, pids)
    if not procs and busy:
        age = res["jsonl_age"]
        if age is None:
            res.update(verdict="JSONL_MISSING", why="busy 且没认出会话进程，但本机找不到 %s.jsonl，不判死" % sid[:8])
            return res
        if age < fresh_sec:
            res.update(verdict="UNKNOWN", why="busy 且没认出会话进程，但本机 jsonl %ds 前还在写（< %ds），不判死" % (age, fresh_sec))
            return res
        _sleep(recheck_sec)  # busy 先置、进程后起：隔一拍再看一次，防回合刚开始时误判
        s2 = _sessions(base, tab)
        if s2 is None or s2[1] != sid:
            res.update(verdict="UNKNOWN", why="复查时 %s" % ("API 不通" if s2 is None else "sid 变了（%s）" % (s2[1] or "无")[:8]))
            return res
        res["busy"] = s2[0]
        roots, pids = _view(_port(base))
        if not roots:
            res.update(verdict="UNKNOWN", why="复查时监听进程不见了")
            return res
        procs = _session_procs(sid, pool, roots, pids)
        if s2[0] is True and not procs:
            jp = local_jsonl_path(cfg, sid)
            age = int(_now() - os.path.getmtime(jp)) if jp else None
            res.update(jsonl=jp, jsonl_age=age)
            if age is not None and age >= fresh_sec:
                res.update(verdict="ZOMBIE", why="nanocode 标 busy，%ds 内两次都没有 sid=%s 的会话进程，本机 jsonl %ds 没写"
                           % (recheck_sec, sid[:8], age))
                return res
            res.update(verdict="UNKNOWN", why="复查时本机 jsonl 动了或不见了，不判死")
            return res
    res["procs"] = [{"pid": p, "state": st, "wchan": w} for p, st, w in procs]
    if not procs:
        res.update(verdict="IDLE", why="没有会话进程且 nanocode 不标 busy（cli 驱动空闲）")
        return res
    if all(st == "D" and any(k in w for k in FUSE_WCHAN) for _, st, w in procs):
        res.update(verdict="IO_STALL", why="会话进程全部卡在 FUSE（共享盘），换席也会一样卡")
        return res
    age = res["jsonl_age"]
    if age is None:
        res.update(verdict="JSONL_MISSING", why="有会话进程，但本机找不到 %s.jsonl" % sid[:8])
    elif seat and age >= AGENT_FRESH_SEC and not _agent_quiet_ok(jp, age) and not _command_running([p for p, _, _ in procs], os.path.getmtime(jp)):
        res.update(verdict="HUNG", why="有进程，但 %d 秒没写过东西，也没在跑命令" % age)
    elif age >= stale_sec and not seat:
        res.update(verdict="HUNG", why="有进程但本机 jsonl %ds 没写" % age)
    else:
        res.update(verdict="ALIVE", why="有进程，本机 jsonl %ds 前在写" % age)
    return res


def seat_ready(res, fresh_sec=300):
    """judge() 的结果 → (能不能接班, 一句话原因)。"""
    v, age = res["verdict"], res["jsonl_age"]
    if v == "API_DOWN":
        return False, "nanocode /api/sessions 不通，查不清这个标签在忙还是闲"
    if v == "NO_SESSION":
        return False, "nanocode 里没有这个标签的活会话"
    if res["busy"] is not True:
        return True, "闲着"
    if age is None:
        return False, "标签显示在忙，但找不到会话文件 %s.jsonl，看不出它在干活" % res["sid"][:8]
    if age < fresh_sec:
        return True, "在忙，会话文件 %d 秒前还在写" % age
    dead = "标签显示在忙，但会话文件 %d 秒没写过东西（最后一次 %s），" % (
        age, time.strftime("%m-%d %H:%M:%S", time.localtime(time.time() - age)))
    if v == "ALIVE":
        pids = " ".join(str(p["pid"]) for p in res["procs"])
        return True, "在忙，会话文件 %d 秒没写，但会话进程还在（pid %s），当它在跑长命令" % (age, pids)
    if v == "HUNG":
        return False, dead + "会话进程虽然在，停这么久当卡死"
    if v == "IO_STALL":
        return False, dead + "会话进程卡在共享盘上"
    if v == "ZOMBIE":
        return False, dead + "也没有会话进程：死标签，发给它的话只会排队"
    return False, dead + "又看不到会话进程（%s），当它死了" % res["why"]


def _pool_of(cfg, sid):
    """这个会话的文件在哪个池：先看给的那个，没有就翻同一处的其他池（标签的实际池可能和登记的不同）。"""
    if not sid or agent_seat(cfg) or local_jsonl_path(cfg, sid):
        return cfg
    pools = CFG["local_pools_dir"]
    roots = [os.path.join(pools, d) for d in os.listdir(pools)] if pools and os.path.isdir(pools) else \
        [r["config_dir"] for r in rescue_conf.seats(CFG, tabs=False).values() if r["engine"] == "claude" and r.get("config_dir")]
    return next((r for r in sorted(roots) if glob.glob(os.path.join(r, "projects", "*", sid + ".jsonl"))), cfg)


def seats_ready(pairs, base, fresh_sec=300, stale_sec=1200, recheck_sec=20):
    """[(标签, 配置目录)] → {标签: {ok, why, verdict, sid, jsonl, size}}。先一次问清谁在忙，只有在忙的才去翻进程。"""
    arr = _fetch_sessions(base)

    def one(pair):
        tab, cfg = pair
        busy, sid = (None, "") if arr is None else _pick(arr, tab)
        if arr is not None and not sid and agent_seat(tab):
            busy, sid = _sessions(base, tab) or (None, "")
        cfg = _pool_of(_cfg_of(tab, cfg), sid)
        if arr is not None and sid and not busy:
            jp = local_jsonl_path(cfg, sid)
            res = {"verdict": "IDLE", "busy": False, "sid": sid, "jsonl": jp, "jsonl_age": None, "procs": [], "why": ""}
        else:
            res = judge(tab, cfg, base, fresh_sec, stale_sec, recheck_sec)
        ok, why = seat_ready(res, fresh_sec)
        return tab, {"ok": ok, "why": why, "verdict": res["verdict"], "sid": res["sid"], "jsonl": res["jsonl"],
                     "size": os.path.getsize(res["jsonl"]) if res["jsonl"] else 0}

    with ThreadPoolExecutor(max(1, len(pairs))) as ex:
        return dict(ex.map(one, pairs))


def _model_ok(want, got):
    """claude-fable-5-2 认 claude-fable-5-2、它带日期的写法、claude-fable-5-2[1m]；不认 claude-fable-5。"""
    return bool(got) and re.fullmatch(re.escape(want) + r"(-\d{8})?(\[1m\])?", got) is not None


def _proc_model(base, cfg, sid):
    """会话进程命令行里的 --model；没有进程 / 看不到 = ""。ChatGPT 席看会话文件里它自己记的。"""
    if agent_seat(cfg):
        return _agent_model(local_jsonl_path(cfg, sid))
    roots, pids = _view(_port(base)) if _is_local(base) else ([], [])
    for pid, _st, _w in _session_procs(sid, pool_name(cfg), roots, pids) if roots else []:
        m = re.search(r"--model'?[= \0]'?([A-Za-z0-9._\[\]-]+)", (_read("/proc/%d/cmdline" % pid) or b"").decode("utf-8", "replace"))
        if m:
            return m.group(1)
    return ""


def _reply_of(o, raw, speech):
    """一条 assistant 记录 → None（不算回复）| "ok" | 报错原文。speech = 只有说了话或动了手才算，光在想不算。"""
    msg = o.get("message") if isinstance(o.get("message"), dict) else {}
    if o.get("isApiErrorMessage") is True:
        # 真的报错行前面有几百个字的编号和用量，直接截断会把报错那句截没了
        said = " ".join(str(c.get("text") or "") for c in msg.get("content") or [] if isinstance(c, dict)).strip()
        return '{"text":"%s"}' % said.replace('"', "'")[:280] if said else raw.decode("utf-8", "replace")[:300]
    if msg.get("model") == "<synthetic>":   # 被打断的回合 claude 自己补的「No response requested.」，不是模型说的
        return None
    if speech and not any(isinstance(c, dict) and (c.get("type") == "tool_use" or (c.get("type") == "text" and str(c.get("text") or "").strip()))
                          for c in msg.get("content") or []):
        return None
    return "ok"


def _agent_reply(o, p, speech):
    """rollout 的一行 → None（不算回复）| "ok" | 报错原文。动手（调工具）也算开口，光在想不算（speech 时）。"""
    err = _turn_error(p)
    if err:
        return err
    if o.get("type") != "response_item":
        return None
    if _said_in(p) or str(p.get("type") or "").endswith("_call"):
        return "ok"
    return "ok" if p.get("type") == "reasoning" and not speech else None


def _error_words(raw):
    """报错原文 → 人话。"""
    m = re.search(r'"(?:text|message)"\s*:\s*"([^"]{1,200})', raw)
    t = m.group(1) if m else raw[:200]
    if re.search(r"limit|quota|429|credit", t, re.I):
        return "额度用光了（%s）" % t
    if re.search(r"401|403|authenticat|OAuth|log ?in|sign(?:ing)? in|token.{0,40}(?:expired|revoked)", t, re.I):
        return "登录失效了（%s）" % t
    return t


def _scan_order(path, offset, tag, seen, speech=False):
    """从 offset 读新写的整行。→ (读到哪, 见没见到上任令, 之后第一句回复 None | "ok" | 报错原文, 那句回复的模型)。"""
    reply, model = None, ""
    rollout = _is_rollout(path)
    with open(path, "rb") as f:
        f.seek(offset)
        for raw in f:
            if not raw.endswith(b"\n"):
                break
            offset += len(raw)
            try:
                o = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(o, dict) or o.get("type") == "queue-operation":
                continue
            if rollout:
                p = o.get("payload") if isinstance(o.get("payload"), dict) else {}
                if not seen:
                    seen = p.get("type") == "message" and p.get("role") == "user" and tag.encode() in raw
                else:
                    reply = _agent_reply(o, p, speech)
                    if reply:
                        model = _agent_model(path)
                        break
                continue
            if not seen:
                seen = o.get("type") != "assistant" and tag.encode() in raw
            elif o.get("type") == "assistant":
                reply = _reply_of(o, raw, speech)
                if reply:
                    model = str((o.get("message") or {}).get("model") or "")
                    break
    return offset, seen, reply, model


def _context(path):
    """最后一次回复时的上下文大小（token）；读不到 = 0。"""
    if _is_rollout(path):
        return agent_context(path)[0]
    for ln in reversed(_tail(path) if path else []):
        if '"usage"' in ln:
            try:
                u = json.loads(ln)["message"]["usage"]
                return sum(int(u.get(k) or 0) for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
            except (ValueError, KeyError, TypeError, AttributeError):
                continue
    return 0


def watch_order(tab, cfg, base, tag, since_sid="", since_size=0, wait_sec=180, reply_sec=20, poll_sec=3,
                want_model="", need_reply=False, unstick_project="", _sleep=time.sleep, _now=time.time):
    """等 tag 这一单的上任令出现在会话文件里。→ {ok, why, sid, jsonl, grew, model, unstuck}。
    会话号可能在注入后换新（nanocode 首轮翻新）：每拍重问一次，换了就从新文件开头看。"""
    t0, sid, path, offset, start, seen, seen_at = _now(), since_sid, "", since_size, since_size, False, None
    dead = quiet = unstuck = gone = 0
    boot0 = time.monotonic()   # 和进程年龄比，只能用开机钟：墙上钟会被往回拨，混着比会把刚起来的那个当成旧的停掉
    seat = agent_seat(tab)
    cfg = _cfg_of(tab, cfg)
    while True:
        s = _sessions(base, tab)
        if s and s[1] and s[1] != sid and not seen:
            sid, offset, start = s[1], 0, 0
        pool = _pool_of(cfg, sid)
        path = local_jsonl_path(pool, sid)
        reply, model = None, ""
        if path:
            offset, seen, reply, model = _scan_order(path, offset, tag, seen, need_reply)
        if seen and seen_at is None:
            seen_at = _now()
        size = os.path.getsize(path) if path else 0
        out = {"ok": False, "sid": sid, "jsonl": path, "grew": size - start, "sec": int(_now() - t0), "model": model, "unstuck": unstuck}
        if reply and reply != "ok":
            return dict(out, why="上任令进了会话文件，但它第一句回复就是接口报错：%s" % (_error_words(reply) if need_reply else reply))
        if reply or (seen and not need_reply and _now() - seen_at >= reply_sec):
            if want_model:
                out["model"] = model = model or _proc_model(base, pool, sid)
                if not _model_ok(want_model, model):
                    return dict(out, why="它真正在用的模型是 %s，不是 %s" % (model or "（看不出来）", want_model))
            return dict(out, ok=True, why="会话文件长了 %d 字节，上任令在里面%s%s" % (
                size - start, "，已经开始回" if reply else "（还没回第一句）", "，用的是 %s" % model if model else ""))
        # ChatGPT 席：打断它 12 秒了，旧的那一轮还占着、话没进去 → 硬停它的 codex，排着的话就会发出去。
        # 只停投话之前就在跑的：会话服务的新版自己会在 8 秒时放开它、拿排着的话起新的一轮，停了那个话就丢了
        if seat and unstick_project and not seen and s and s[0] and unstuck < 2 and _now() - t0 >= 12 * (unstuck + 1):
            if kill_agent_turn(seat, base, min_age=time.monotonic() - boot0 + 1):
                unstuck += 1
        # ChatGPT 席：话投进去 12 秒了，标签闲着、会话文件里却没有它 = codex 一起来就退了（登录失效时就是这样，一个字都不写）
        gone = gone + 1 if seat and not seen and s and s[0] is False and _now() - t0 >= 12 else 0
        if gone >= 2:
            q = agent_quota(seat)
            return dict(out, why=q["words"] if q["state"] in ("login", "spent") else "话没送进去，它那一回合刚开头就结束了")
        # 标着忙、连着两拍没有进程、文件也没动 = 又成了死标签：当场再解一次（最多 2 次）
        if unstick_project and s and s[0] and sid and _has_proc(base, pool, sid) is False:
            dead += 1
            if dead >= 2:
                if unstuck >= 2:   # 旧进程没退干净时，会话服务收下打断却什么都不变：不干等，交给调用方开新会话
                    return dict(out, why="解了 %d 次，标签还是显示在忙、没有进程，解不开" % unstuck)
                interrupt(base, unstick_project, tab)
                unstuck, dead = unstuck + 1, 0
        else:
            dead = 0
        quiet = quiet + 1 if seen and s and s[0] is False else 0
        if need_reply and seen and quiet * poll_sec >= 12:
            return dict(out, why="话送到了，它那一回合结束了却一个字没说")
        if (need_reply or not seen) and _now() - t0 >= wait_sec:
            tok = _context(path) if s and s[0] and _has_proc(base, pool, sid) else 0
            if tok >= 150000:   # 有进程、一直不出声、上下文又快满了 = 自动压缩上下文，一次要两三分钟，期间不写文件
                return dict(out, why="%d 秒内没开口，上下文有 %d 万 token，多半在整理记忆" % (wait_sec, tok // 10000))
            what = ("话送到了，但它没开口" if seen else "找不到会话文件" if not path else "会话文件一个字没长" if size <= start else
                    "会话文件长了 %d 字节，但里面没有上任令" % (size - start))
            return dict(out, why="%d 秒内%s（标签现在%s）" % (
                wait_sec, what, "查不到" if not s or not s[1] else "显示在忙" if s[0] else "显示空闲"))
        _sleep(poll_sec)


# ---- ChatGPT 席的额度 ----

LOGIN_BAD = re.compile(r"refresh token|log ?in again|sign(?:ing)? in again|not logged in|\b40[13]\b|unauthorized|token.{0,40}(?:expired|revoked|invalid)|(?:expired|revoked).{0,40}token", re.I)
LIMIT_HIT = re.compile(r"usage_limit|usage limit|spend cap|out of credits|insufficient credits|quota exceeded", re.I)
WARN_5H, WARN_7D = 85, 90    # 到这个百分比就该换席了


def _ask_codex(seat, timeout=20):
    """问 codex 自己这个号还剩多少（不调模型、不花额度）。→ (rateLimits 或 None, 报错原文)"""
    env = {k: v for k, v in dict(os.environ, **(seat.get("env") or {})).items() if v is not None}
    env["CODEX_HOME"] = seat["home"]
    env["PATH"] = ":".join([*seat.get("pathPrepend", []), env.get("PATH", "/usr/bin:/bin")])   # codex 是个 node 脚本，定时单元的 PATH 里没有 node
    asks = [{"id": 0, "method": "initialize", "params": {"clientInfo": {"name": "seat-quota", "version": "1"}}}, {"method": "initialized"},
            {"id": 1, "method": "account/rateLimits/read"}]
    try:
        p = subprocess.Popen([seat["codexPath"], "app-server"], env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, start_new_session=True)
    except OSError as e:
        return None, "codex 起不来：%s" % e
    stop = threading.Timer(timeout, lambda: _kill_group(p.pid))
    stop.start()
    try:
        p.stdin.write("".join(json.dumps(a) + "\n" for a in asks).encode())
        p.stdin.flush()
        for ln in p.stdout:
            try:
                m = json.loads(ln)
            except ValueError:
                continue
            if m.get("id") == 1 and not m.get("method"):
                return (m.get("result") or {}).get("rateLimits"), str((m.get("error") or {}).get("message") or "")
        return None, "%d 秒没问到" % timeout
    except OSError as e:
        return None, str(e)
    finally:
        stop.cancel()
        _kill_group(p.pid)
        p.wait()


WHOAMI = "https://auth.openai.com/api/accounts/v1/user-auth-credential/whoami"   # codex 登录时查的就是这个地址


def _token_refused(seat, _sleep=time.sleep):
    """贴进来的访问令牌作废了吗。→ OpenAI 的原话；没作废、连不上、不是这种登录 = ""。
    codex 对「令牌作废」和「网断了」报的是同一句，只能拿令牌再问一次（走标准输入，不进命令行）。连着两次都拒才算。"""
    try:
        with open(os.path.join(seat["home"], "auth.json"), encoding="utf-8") as f:
            token = json.load(f).get("personal_access_token")
    except (OSError, ValueError, AttributeError):
        return ""
    if not token:
        return ""
    env = {k: v for k, v in dict(os.environ, **(seat.get("env") or {})).items() if v is not None}
    for again in (False, True):
        if again:
            _sleep(3)
        try:
            r = subprocess.run(["curl", "-sS", "-m", "15", "-H", "@-", "-w", "\n%{http_code}", WHOAMI], input="Authorization: Bearer %s\n" % token,
                               env=env, capture_output=True, text=True, timeout=20)
            body, _, code = r.stdout.rpartition("\n")
            said = str(json.loads(body)["error"]["message"])     # 不是 OpenAI 自己的回话（代理的拦截页）就不算
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
            return ""
        if r.returncode or code not in ("401", "403"):
            return ""
    return "%s %s" % (code, " ".join(said.split())[:120])


def _kill_group(pid):
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass


def _num(v):
    try:
        return None if v is None or v == "" or isinstance(v, bool) else float(v)
    except (TypeError, ValueError):
        return None


def _figures(raw, at):
    """codex 给的 rateLimits（app-server 的驼峰写法和会话文件里的下划线写法都认）→ 统一的几个数。没给的 = None。"""
    def g(d, *names):
        return next((d[n] for n in names if isinstance(d, dict) and d.get(n) is not None), None)
    out = {"p5": None, "p7": None, "r5": None, "r7": None, "balance": _num(g(raw.get("credits"), "balance")),
           "plan": g(raw, "planType", "plan_type"), "at": at,
           "hit": next((str(raw[k]) for k in ("rateLimitReachedType", "rate_limit_reached_type", "spendControlReached", "spend_control_reached") if raw.get(k)), "")}
    for name, n in (("primary", "5"), ("secondary", "7")):
        w = raw.get(name)
        pct = _num(g(w, "usedPercent", "used_percent"))
        mins = _num(g(w, "windowDurationMins", "window_minutes"))
        if pct is not None:
            n = n if mins is None else "5" if mins <= 1440 else "7"   # 窗口多长以它自己说的为准：有的号只有一个七天的窗口
            out["p" + n], out["r" + n] = pct, _num(g(w, "resetsAt", "resets_at"))
    return out


def _last_figures(home):
    """会话文件里最后一次的数，和之后有没有撞到上限 / 登录报错。→ (数 或 None, 报错原文)"""
    for path in sorted(_rollouts(home), key=os.path.getmtime, reverse=True)[:5]:
        err = ""
        for o, p in _rows_back(path, '"token_count"', '"task_complete"'):
            if p.get("type") == "task_complete" and not err:
                err = _turn_error(p) or "-"
            raw = p.get("rate_limits") if p.get("type") == "token_count" else None
            if raw:
                f = _figures(raw, _epoch(o["timestamp"]))
                if any(f[k] is not None for k in ("p5", "p7", "balance")) or f["hit"]:
                    return f, err.strip("-")
        if err.strip("-"):
            return None, err
    return None, ""


def agent_quota(seat, ask=True, _now=time.time):
    """ChatGPT 席还剩多少。→ {seat, state, words, p5, p7, r5, r7, balance, plan, at, src, error}
    state: ok | near（到换席的线了）| spent（用光）| login（登录失效）| unknown（没给：不当用完，也不当满）"""
    raw, err = _ask_codex(seat) if ask else (None, "")
    if "authentication required" in err:
        err = _token_refused(seat) or err
    old, last_err = (None, "") if raw else _last_figures(seat["home"])
    f = _figures(raw, _now()) if raw else old or _figures({}, None)
    if not raw:        # 旧数：窗口到点清零了的不能再算（不然问不到的时候，几小时前的「用光」会一直算数）
        gone = [n for n in "57" if f["p" + n] is not None and f["r" + n] and f["r" + n] <= _now()]
        f = dict(f, **{"p" + n: None for n in gone})
        if gone and f["p5"] is None and f["p7"] is None:
            f["hit"] = last_err = ""
    out = dict(f, seat=seat["seat"], src="codex" if raw else "会话文件" if old else "", error=err)
    floor = _num(seat.get("minBalance")) or 0
    said = [w for w in (f["p5"] is not None and "5 小时窗口用了 %g%%" % round(f["p5"], 1), f["p7"] is not None and "7 天窗口用了 %g%%" % round(f["p7"], 1),
                        f["balance"] is not None and "剩 %g 点" % round(f["balance"], 1)) if w]
    words = "，".join(said) or "没给"
    if not raw and LOGIN_BAD.search(err):
        return dict(out, state="login", words="登录失效了")
    windows = [p for p in (f["p5"], f["p7"]) if p is not None]
    if f["hit"] or LIMIT_HIT.search(last_err) or any(p >= 100 for p in windows) or not windows and f["balance"] is not None and f["balance"] <= 0:
        return dict(out, state="spent", words="额度用光了" + ("（%s）" % words if said else ""))
    if not said:
        return dict(out, state="unknown", words="没给")
    # 有百分比的号按百分比算（Business 的点数本来就是空的）；只有点数的按点数算
    near = (f["p5"] or 0) >= WARN_5H or (f["p7"] or 0) >= WARN_7D or not windows and f["balance"] < floor
    return dict(out, state="near" if near else "ok", words=words)


def _hm(epoch):
    return time.strftime("%m-%dT%H:%M", time.localtime(epoch)) if epoch else ""


def quota_line(q):
    """额度记录里的一行（不含时刻）。"""
    n = lambda v, unit="%": "?" if v is None else "%g%s" % (round(v, 1), unit)
    return "%s: 5h=%s 7d=%s fable=? reset5h=%s reset7d=%s resetfb= extra=? bal=%s state=%s src=%s" % (
        q["seat"], n(q["p5"]), n(q["p7"]), _hm(q["r5"]), _hm(q["r7"]), n(q["balance"], ""), q["state"], q["src"] or "没给")


def agent_guard(seat, base):
    """当值的 ChatGPT 席该不该自动交给别的席位。→ {state: ok | handover | silent, why}。silent = 先救它，救不回再换"""
    q = agent_quota(seat)
    if q["state"] in ("near", "spent", "login"):
        return {"state": "handover", "why": "%s的%s" % (seat["seat"], "额度快用完了（%s）" % q["words"] if q["state"] == "near" else q["words"]), "quota": q}
    path = local_jsonl_path(seat["home"], (_sessions(base, seat["tab"]) or (None, ""))[1])
    fails = []
    for _o, p in _rows_back(path, '"task_complete"'):
        if p.get("type") == "task_complete":
            fails.append(_turn_error(p))
        if len(fails) == 3 or not fails[-1]:
            break
    if fails and LOGIN_BAD.search(fails[0]):
        return {"state": "handover", "why": "%s 登录失效了" % seat["seat"], "quota": q}
    if len(fails) == 3 and all(fails):
        return {"state": "silent", "why": "%s 连着三次都报错（%s）" % (seat["seat"], _error_words(fails[0])[:80]), "quota": q}
    r = judge(seat["tab"], seat["home"], base)
    if r["verdict"] in ("ZOMBIE", "HUNG"):
        return {"state": "silent", "why": "%s 卡住了（%s）" % (seat["seat"], r["why"]), "quota": q}
    return {"state": "ok", "why": "额度：" + q["words"], "quota": q}


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--tab", default="")
    ap.add_argument("--cfg", default="", help="它的 Claude 配置目录")
    ap.add_argument("--seat", action="append", default=[], metavar="标签:配置目录", help="能不能接班，可重复")
    ap.add_argument("--watch-order", default="", metavar="单号", help="等这一单的上任令进会话文件（要 --tab --cfg）")
    ap.add_argument("--since", default=":0", metavar="会话号:字节数", help="--watch-order 的起点（注入前 --seat 给的 sid:size）")
    ap.add_argument("--wait", type=int, default=180, help="--watch-order 最多等多少秒")
    ap.add_argument("--want-model", default="", help="--watch-order：核它真正在用的模型")
    ap.add_argument("--need-reply", action="store_true", help="--watch-order：必须真说出一句话")
    ap.add_argument("--auto-unstick", action="store_true", help="--watch-order：等的时候又成了死标签就再解（要 --project）")
    ap.add_argument("--unstick", action="append", default=[], metavar="标签:配置目录", help="死标签解开，可重复（要 --project）")
    ap.add_argument("--stale", action="store_true", help="--unstick：排着的是旧话（不当值的席位），让它别处理")
    ap.add_argument("--stop-turn", default="", metavar="标签", help="让它停笔（要 --project）")
    ap.add_argument("--owner-look", action="store_true", help="主人亲口说「救秘书」：它是不是真在干活（要 --tab --cfg）")
    ap.add_argument("--said", action="store_true", help="判活结果里带上它最后一句话是几秒前（said_age）")
    ap.add_argument("--reset-session", default="", metavar="标签", help="同一个标签换新会话（要 --project）")
    ap.add_argument("--agent-row", default="", metavar="席位或标签", help="ChatGPT 席在席位表里那一行（JSON）；没有就退出码 1")
    ap.add_argument("--agent-quota", nargs="*", metavar="席位", help="ChatGPT 席还剩多少，一行一个 JSON；不给席位 = 全部")
    ap.add_argument("--agent-snap", action="store_true", help="全部 ChatGPT 席，一行一个，给额度记录用")
    ap.add_argument("--agent-guard", default="", metavar="席位", help="当值的 ChatGPT 席该不该自动交班")
    ap.add_argument("--base", default="http://127.0.0.1:%s" % CFG["nano_port"])
    ap.add_argument("--port", help="等价于 --base http://127.0.0.1:PORT")
    ap.add_argument("--fresh-sec", type=int, default=300)
    ap.add_argument("--stale-sec", type=int, default=1200)
    ap.add_argument("--recheck-sec", type=int, default=20)
    ap.add_argument("--ensure", action="store_true", help="判出 NO_SESSION 时无浏览器拉起（要 --project），拉完重判")
    ap.add_argument("--project", default="", help="nanocode 项目编号")
    ap.add_argument("--ensure-wait", type=int, default=60)
    a = ap.parse_args(argv)
    base = "http://127.0.0.1:%s" % a.port if a.port else a.base
    if a.agent_row:
        row = agent_seat(a.agent_row)
        print(json.dumps(row or {}, ensure_ascii=False))
        return 0 if row else 1
    if a.agent_quota is not None or a.agent_snap:
        rows = [r for n, r in sorted(agent_seats().items()) if r.get("engine") == "codex" and (not a.agent_quota or n in a.agent_quota)]
        with ThreadPoolExecutor(max(1, len(rows))) as ex:
            for q in ex.map(agent_quota, rows):
                print(quota_line(q) if a.agent_snap else json.dumps(q, ensure_ascii=False))
        return 0
    if a.agent_guard:
        row = agent_seats().get(a.agent_guard)
        if not row:
            ap.error("席位表里没有 %s" % a.agent_guard)
        print(json.dumps(agent_guard(row, base), ensure_ascii=False))
        return 0
    if (a.unstick or a.stop_turn or a.reset_session or a.auto_unstick) and not a.project:
        ap.error("要 --project")
    if a.unstick:
        with ThreadPoolExecutor(len(a.unstick)) as ex:
            rows = ex.map(lambda x: unstick(x[0], _pool_of(x[1], (_sessions(base, x[0]) or (0, ""))[1]), base, a.project, a.fresh_sec, a.recheck_sec, stale=a.stale),
                          [x.split(":", 1) for x in a.unstick])
        print(json.dumps({r["tab"]: r for r in rows}, ensure_ascii=False, sort_keys=True))
        return 0
    if a.stop_turn:
        print(json.dumps(stop_turn(a.stop_turn, base, a.project), ensure_ascii=False, sort_keys=True))
        return 0
    if a.reset_session:
        print(json.dumps(reset_session(a.reset_session, base, a.project), ensure_ascii=False, sort_keys=True))
        return 0
    if a.seat:
        res = seats_ready([tuple(x.split(":", 1)) for x in a.seat], base, a.fresh_sec, a.stale_sec, a.recheck_sec)
        print(json.dumps(res, ensure_ascii=False, sort_keys=True))
        return 0
    if not a.tab or not (a.cfg or agent_seat(a.tab)):
        ap.error("要 --tab 和 --cfg（或 --seat）")
    if a.owner_look:
        print(json.dumps(owner_look(a.tab, a.cfg, base), ensure_ascii=False, sort_keys=True))
        return 0
    if a.watch_order:
        sid, size = a.since.rsplit(":", 1)
        print(json.dumps(watch_order(a.tab, a.cfg, base, a.watch_order, sid, int(size), a.wait, want_model=a.want_model,
                                     need_reply=a.need_reply, unstick_project=a.project if a.auto_unstick else ""), ensure_ascii=False, sort_keys=True))
        return 0
    res = judge(a.tab, a.cfg, base, a.fresh_sec, a.stale_sec, a.recheck_sec)
    if a.ensure and res["verdict"] == "NO_SESSION":
        if a.project:
            ens = ensure_session(base, a.project, a.tab, a.ensure_wait)
            if ens["ok"]:
                res = judge(a.tab, a.cfg, base, a.fresh_sec, a.stale_sec, a.recheck_sec)
        else:
            ens = {"ok": False, "why": "没给 --project，没法拉起"}
        res["ensure"] = ens
    if a.said:
        res["said_age"] = last_said(res["jsonl"])[1]
    print(json.dumps(res, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
