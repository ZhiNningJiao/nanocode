#!/usr/bin/env -S python3 -s
"""rescuectl — the one way in. Chat (rescue_feishu.py), the web page (web/) and you on the command line all call this; nobody has a rescue of their own.

  revive            rescue the agent on duty        takeover.sh REVIVE (switches by itself when that fails)
  switch [--seat]   put another agent on duty       takeover.sh AUTO|<seat> --force
  restart-nanocode  restart the session service     "hot_restart" from the config
  restart-bridge    restart the chat bridge         systemctl --user restart, then wait until it is really connected
Only this fixed table: no commands, paths or environment variables are accepted from outside.

Every command except follow prints one line of JSON:
  rescuectl.py status                       how the agent, the service, the bridge and the shared disk are doing
  rescuectl.py start ACTION --by WHO [--seat S] [--owner-named]   the same action already running → that run is returned; another one → refused
  rescuectl.py job [ID]                     how far it got, did it work, what next (default: the latest)
  rescuectl.py follow [ID]                  print step by step until it ends; exit code 0 worked / 1 did not
  rescuectl.py address                      the address a phone can open
Chat:
  rescuectl.py hear --from bridge|watch --mid MESSAGE_ID [--create-ms N]  < text
      exit code 0 taken / 3 not for us / 4 unsure, answered with the list of words, the agent should get it too / other: nothing started
  rescuectl.py feed "words" --drill         the same path as a real message, really acts, replies are marked 【演练】
A seat with "owner_only" needs --owner-named.

Each action runs in a systemd unit of its own, so restarting the service, the bridge or the web page cannot take it down.
"""
import argparse
import concurrent.futures
import datetime
import fcntl
import json
import os
import re
import signal
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import rescue_conf  # noqa: E402

CFG = rescue_conf.load()

CALLERS = ("web", "feishu", "shell", *CFG["helpers"])
# 到点就 TERM（接管脚本收到会自己退回原样），再等 term_grace 才 KILL
PY = [sys.executable, "-s"]     # -s：不去家目录找 site-packages。家要是在共享盘上，盘一卡 python 自己都起不来
ACTIONS = {
    "revive": {"title": "救秘书", "timeout": 1500, "term_grace": 300, "needs_disk": True},
    "switch": {"title": "换一个秘书", "timeout": 2400, "term_grace": 300, "needs_disk": True},
    "restart-nanocode": {"title": "重启会话服务", "timeout": 1200, "term_grace": 30, "needs_disk": True},
    "restart-bridge": {"title": "重启飞书桥", "timeout": 900, "term_grace": 10, "needs_disk": False},
}
STOP_AND_CALL = "先停手，别反复试。%s，把这几句给他看。" % CFG["helper_hint"]
# 「下一步」里的动作，按他在哪儿说的写成他能照做的样子
HOW = {
    "revive": ("发「救秘书」", "点「救秘书」"),
    "switch": ("发「强制接管 %s」（换成你要的那位）" % rescue_conf.example_seat(CFG, rescue_conf.seats(CFG, tabs=False)), "点「换一个秘书」"),
    "restart-nanocode": ("发「%s」" % CFG["restart_say"], "点「重启会话服务」"),
    "restart-bridge": ("发「重启飞书桥」", "点「重启飞书桥」"),
}


def now():
    return int(time.time())


def clock(t=None):
    return datetime.datetime.fromtimestamp(t or time.time()).strftime("%H:%M:%S")


def write_json(path, obj):
    tmp = "%s.tmp.%d" % (path, os.getpid())
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def log_line(text):
    with open(sdir("rescue.log"), "a", encoding="utf-8") as f:
        f.write("%s %s\n" % (time.strftime("%F %T"), text))


def base_env(job=False):
    env = {k: v for k, v in os.environ.items() if k in ("LANG", "LC_ALL", "USER", "LOGNAME", "RESCUE_CONFIG", "TMPDIR")}
    uid = os.getuid()
    env["HOME"] = CFG["job_home" if job else "home"]
    env["PATH"] = CFG["job_path" if job else "path"]
    env["XDG_RUNTIME_DIR"] = os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % uid
    env["DBUS_SESSION_BUS_ADDRESS"] = os.environ.get("DBUS_SESSION_BUS_ADDRESS") or "unix:path=%s/bus" % env["XDG_RUNTIME_DIR"]
    if CFG["config_file"]:
        env["RESCUE_CONFIG"] = CFG["config_file"]      # 判活库、接管脚本和这里看同一份配置
    env.setdefault("LANG", "C.UTF-8")
    return env


def run(argv, timeout):
    """跑一个只读小命令 → (rc, stdout)。卡住（共享盘 D 态杀不掉）也不等它：rc=None。"""
    try:
        p = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             env=base_env(), cwd="/", start_new_session=True)
    except OSError:
        return None, ""
    try:
        out, _ = p.communicate(timeout=timeout)
        return p.returncode, out.decode("utf-8", "replace")
    except subprocess.TimeoutExpired:
        p.kill()
        return None, ""


# ───────────────────────── 现在怎么样 ─────────────────────────

def disk_ok(on_slow=None):
    """共享盘通不通；没配就当没有这回事。慢一下很常见：每隔 10 秒探一次，连着三次不通才算卡住。on_slow：第一次没通时叫一声。"""
    if not CFG["disk_probe"]:
        return True
    for i in range(3):
        nxt = time.time() + CFG["disk_retry_sec"]
        rc, out = run(["/bin/bash", CFG["disk_probe"]], 8)
        if rc == 0 and out.strip().endswith("OK"):
            return True
        if i == 0 and on_slow:
            on_slow()
        if i < 2:
            time.sleep(max(0, nxt - time.time()))
    return False


def secretary_env():
    """当值秘书是谁。共享盘那份是真身；共享盘读不动就用本机副本。"""
    for path in CFG["env_files"]:
        rc, out = run(["/bin/cat", path], 4)
        if rc == 0 and out.strip():
            got = dict(re.findall(r'^export ([A-Z_]+)="?([^"\n]*)"?\s*$', out, re.M))
            if got.get("WAKE_TAB"):
                return got
    return {}


def http_ok(path):
    try:
        with urllib.request.urlopen("http://127.0.0.1:%d%s" % (CFG["nano_port"], path), timeout=6) as r:
            return r.status == 200
    except Exception:
        return False


def unit_props(unit, *props):
    rc, out = run([CFG["systemctl"], "--user", "show", unit, "-p", ",".join(props)], 8)
    return dict(l.split("=", 1) for l in out.splitlines() if "=" in l) if rc == 0 else {}


def service_state():
    if http_ok("/api/sessions"):
        return {"state": "ok", "text": "好的"}
    act = unit_props(CFG["nano_unit"], "ActiveState").get("ActiveState", "")
    if act == "active":
        return {"state": "bad", "text": "进程在，但不回应"}
    if act == "activating":
        return {"state": "wait", "text": "正在起"}
    return {"state": "bad", "text": "没在跑"}


# 桥真连上飞书的标志：lark-cli 自己打的日志行
BRIDGE_START = "starting;"
BRIDGE_CONNECTED = "[source] feishu-websocket: connected"
BRIDGE_READY = "[event] ready event_key="


def bridge_log_path(pid):
    try:
        with open("/proc/%d/environ" % pid, "rb") as f:
            for kv in f.read().split(b"\0"):
                if kv.startswith(b"LOG="):
                    return kv[4:].decode()
    except OSError:
        pass
    return CFG["bridge_log"]


def tail_text(path, size):
    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - size))
            return f.read().decode("utf-8", "replace")
    except OSError:
        return ""


def bridge_state():
    """ok = 进程在、而且最近一次启动之后真的连上了飞书。"""
    if not CFG["bridge_unit"]:
        return None
    p = unit_props(CFG["bridge_unit"], "ActiveState", "MainPID")
    pid = int(p.get("MainPID") or 0)
    if p.get("ActiveState") != "active" or not pid:
        return {"state": "bad", "text": "没在跑", "pid": 0}
    log = tail_text(bridge_log_path(pid), 4 << 20)
    i = log.rfind(BRIDGE_START)
    after = log[i:] if i >= 0 else log
    if i >= 0 and not (BRIDGE_CONNECTED in after and BRIDGE_READY in after):
        return {"state": "wait", "text": "起来了，还没连上飞书", "pid": pid}
    return {"state": "ok", "text": "好的", "pid": pid}


def last_spoke(jsonl):
    """会话文件里秘书最后一句话 → [时间, 前 40 个字]；找不到 = [0, ""]。"""
    if os.path.basename(jsonl).startswith("rollout-"):     # ChatGPT 席的会话文件是另一种写法，读法在判据库里
        from liveness import last_said
        said, age, _ = last_said(jsonl)
        return [now() - age, said] if said else [0, ""]
    for ln in reversed(tail_text(jsonl, 4 << 20).splitlines()):
        if '"assistant"' not in ln or '"text"' not in ln:
            continue
        try:
            d = json.loads(ln)
            if d.get("type") != "assistant" or d.get("isApiErrorMessage") or d.get("isSidechain") or d["message"].get("model") == "<synthetic>":      # 被打断时框架替它补的话，不是它说的
                continue
            said = " ".join(" ".join(c["text"] for c in d["message"]["content"] if c.get("type") == "text").split())
            if said:
                t = datetime.datetime.fromisoformat(d["timestamp"].replace("Z", "+00:00")).timestamp()
                return [int(t), said[:40] + ("…" if len(said) > 40 else "")]
        except (ValueError, KeyError, TypeError, AttributeError):
            continue
    return [0, ""]


# 判死活只听 liveness.py，这里只把它的结论翻成人话
VERDICTS = {
    "ALIVE": ("working", "活着，正在干活"),
    "IDLE": ("idle", "活着，闲着"),
    "ZOMBIE": ("stuck", "卡死了（显示在忙，其实没在跑）"),
    "HUNG": ("stuck", "卡住了，很久没动静"),
    "IO_STALL": ("stuck", "被共享盘卡住了"),
    "NO_SESSION": ("stuck", "会话不在了"),
    "API_DOWN": ("unknown", "看不到，会话服务没回应"),
    "JSONL_MISSING": ("unknown", "没动静，会话文件也找不到，多半说不了话"),
    "UNKNOWN": ("unknown", "没动静，多半说不了话"),
}
ALIVE = ("working", "idle")


def secretary_state(env=None):
    env = env if env is not None else secretary_env()
    if not env:
        return {"state": "unknown", "text": "不知道现在是谁当值（当值记录读不到）", "seat": "", "spoke": 0, "said": ""}
    lib = next((p for p in CFG["liveness"] if os.path.isfile(p)), CFG["liveness"][-1])
    cfg_dir = env.get("SECRETARY_CONFIG_DIR", "")
    rc, out = run([*PY, lib, "--tab", env["WAKE_TAB"], "--port", str(CFG["nano_port"]),
                   "--cfg", cfg_dir, "--recheck-sec", str(CFG["recheck_sec"])], 25)
    try:
        d = json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        d = {}
    state, text = VERDICTS.get(d.get("verdict"), VERDICTS["UNKNOWN"])
    jsonl = d.get("jsonl") or ""
    if not jsonl and env.get("SECRETARY_SESSION"):   # 会话服务死了也要能说出「最后一次说话是几点」
        code = ("import sys; sys.path.insert(0, sys.argv[1]); import liveness as l; "
                "s = l.agent_seat(sys.argv[4]); print(l.local_jsonl_path(s['home'] if s else sys.argv[2], sys.argv[3]))")
        rc, out = run([*PY, "-c", code, HERE, cfg_dir, env["SECRETARY_SESSION"], env["WAKE_TAB"]], 5)
        jsonl = out.strip() if rc == 0 else ""
    spoke, said = 0, ""
    if jsonl:
        # 会话文件可能在共享盘上，另起一个进程读，卡住也不带走自己
        rc, out = run([*PY, os.path.abspath(__file__), "_spoke", jsonl], 5)
        spoke, said = json.loads(out) if rc == 0 else (0, "")
    return {"state": state, "text": text, "verdict": d.get("verdict", ""), "seat": env.get("SECRETARY_TEAM", ""), "spoke": spoke, "said": said}


def agent_seats():
    """登记了的 ChatGPT 席名字。"""
    return sorted(n for n, r in rescue_conf.seats(CFG, tabs=False).items() if r["engine"] == "codex")


def agent_quota():
    """ChatGPT 席各还剩多少 → ["C1 7 天窗口用了 12%", …]。读不到写「没给」。"""
    if not agent_seats():
        return []
    lib = next((p for p in CFG["liveness"] if os.path.isfile(p)), CFG["liveness"][-1])
    rc, out = run([*PY, lib, "--agent-quota"], 30)
    try:
        return ["%s %s" % (q["seat"], q["words"]) for q in map(json.loads, out.strip().splitlines())] if rc == 0 else []
    except (ValueError, KeyError):
        return []


def ready_seats():
    """自动席里现在就能接班的（判据同接管脚本预检）。查不到 = None。"""
    rows = {n: r for n, r in rescue_conf.seats(CFG).items() if r["auto"] and r["tab"]}
    tabs = {n: r["tab"] for n, r in rows.items()}
    if not tabs:
        return None
    lib = next((p for p in CFG["liveness"] if os.path.isfile(p)), CFG["liveness"][-1])
    argv = [*PY, lib, "--port", str(CFG["nano_port"]), "--recheck-sec", "2"]
    for t, tab in tabs.items():
        argv += ["--seat", "%s:%s" % (tab, rows[t].get("config_dir") or "")]
    rc, out = run(argv, 30)
    try:
        d = json.loads(out.strip().splitlines()[-1])
        return sorted(t for t, tab in tabs.items() if d[tab]["ok"])
    except (ValueError, IndexError, KeyError):
        return None


def status(on_slow=None):
    with concurrent.futures.ThreadPoolExecutor(4) as ex:
        s, v, b, j = ex.submit(secretary_state), ex.submit(service_state), ex.submit(bridge_state), ex.submit(disk_ok, on_slow)
        disk = j.result()
        out = {"at": now(), "secretary": s.result(), "service": v.result(), "bridge": b.result(),
               "disk": {"state": "ok" if disk else "bad", "text": "好的" if disk else "卡住了"} if CFG["disk_probe"] else None}      # 没配的 = None，不显示
    out["advice"] = advise(out)
    return out


def advise(st):
    """一句话：现在该点哪个。顺序 = 先底层后上层。"""
    bridge = (st["bridge"] or {}).get("state")
    if st["disk"] and st["disk"]["state"] == "bad":
        return CFG["disk_name"] + "卡住了，这时候救谁都没用。等五分钟再看，还不好就找人。"
    if st["service"]["state"] == "bad":
        return "会话服务没在跑，先点「重启会话服务」。"
    if st["secretary"]["state"] == "stuck":
        return "秘书卡住了，点「救秘书」。"
    if bridge == "bad":
        return "飞书桥断了，所以飞书没人回。点「重启飞书桥」。"
    if "wait" in (st["service"]["state"], bridge):
        return "有东西正在起，等一两分钟再看。"
    if st["secretary"]["state"] == "unknown":
        return "没看到秘书在动，点「救秘书」。它要是在干活，不会打断它。"
    return "都好着，不用救。"


# ───────────────────────── 起动作 ─────────────────────────

def sdir(*p):
    return os.path.join(CFG["state_dir"], *p)


def job_path(jid):
    if not re.fullmatch(r"[a-z-]+-\d{8}-\d{6}-\d+", jid or ""):
        raise ValueError("编号不对")
    return sdir("jobs", jid + ".json")


def lock_held(name):
    with open(sdir(name), "a") as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return False
        except BlockingIOError:
            return True


def read_job(jid=None):
    """某一次动作；缺省最近一次。跑它的进程没了又没留结果，就如实说断了。"""
    jid = jid or (read_json(sdir("current.json")) or {}).get("id")
    if not jid:
        return None
    job = read_json(job_path(jid))
    if job and job["state"] == "running" and now() - job["started"] > CFG["spawn_grace_sec"] and not lock_held("action.lock"):
        job = read_json(job_path(jid)) or job     # 刚好在这一瞬间收尾的，重读一次
        if job["state"] == "running":
            job.update(state="fail", ended=now(), final="中途断了，没有结果（可能机器重启过）。",
                       next="看一眼上面的状态；还没好就再来一次。")
            write_json(job_path(jid), job)
    return job


def refuse(code, text):
    return {"ok": False, "code": code, "text": text}


def spawn_unit(unit, args):
    """在自己的 systemd 临时单元里跑 rescuectl 的一个内部命令，谁重启都带不走它。→ (起没起来, 报错)。"""
    env = base_env()
    argv = [CFG["systemd_run"], "--user", "--collect", "--quiet", "-p", "KillMode=process", "--unit=" + unit, "-p", "WorkingDirectory=" + CFG["state_dir"]]
    argv += ["--setenv=%s=%s" % (k, env[k]) for k in ("HOME", "PATH", "LANG", "RESCUE_CONFIG") if env.get(k)]
    argv += [*PY, os.path.abspath(__file__)] + args
    try:
        p = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, timeout=8)
        return p.returncode == 0, p.stdout.decode("utf-8", "replace")
    except (OSError, subprocess.TimeoutExpired) as e:
        return False, "%s\n" % e


def cancel(jid):
    """让正在跑的那次停下（只给「强制接管」顶掉上一次用）；接管脚本收到会先退回原样。"""
    open(sdir("jobs", jid + ".cancel"), "w").close()


def start(action, by, seat="", owner_named=False):
    if action not in ACTIONS:
        return refuse("bad_action", "没有这个动作")
    if by not in CALLERS:
        return refuse("bad_caller", "不认识的来源")
    seat = seat or ""
    rows = rescue_conf.seats(CFG, tabs=False)
    if seat and action != "switch":
        return refuse("bad_seat", "没有这个席位")
    if seat and seat not in rows:
        return refuse("bad_seat", "%s 还没登记，换不了。登记了的有 %s。" % (seat, "、".join(rows) or "（一个都没有）"))
    if seat and rows[seat].get("owner_only") and not owner_named:
        return refuse("owner_only", "%s 是 %s，要主人亲口点名才行。" % (seat, CFG["owner_only_name"]))
    os.makedirs(sdir("jobs"), mode=0o700, exist_ok=True)
    with open(sdir("start.lock"), "a") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        cur = read_job()
        if cur and cur["state"] == "running":
            if cur["action"] == action and cur["seat"] == seat:
                return {"ok": True, "already": True, "job": cur}
            return dict(refuse("busy", "正在「%s」，等它结束再点。" % cur["title"]), job=cur)
        jid = "%s-%s-%d" % (action, time.strftime("%Y%m%d-%H%M%S"), os.getpid())
        title = ACTIONS[action]["title"] + ("（%s）" % seat if seat else "")
        job = {"id": jid, "action": action, "seat": seat, "title": title, "by": by, "owner_named": bool(owner_named),
               "started": now(), "ended": 0, "state": "running", "steps": [{"t": now(), "text": "收到，在做了"}], "final": "", "next": ""}
        write_json(job_path(jid), job)
        write_json(sdir("current.json"), {"id": jid})
        ok, err = spawn_unit("rescue-" + jid, ["_run", jid])
        if not ok:
            with open(sdir("jobs", jid + ".log"), "a", encoding="utf-8") as f:
                f.write(err)
            job.update(state="fail", ended=now(), final="任务没起来，什么都没做。", next=STOP_AND_CALL)
            write_json(job_path(jid), job)
            return dict(refuse("spawn_failed", job["final"]), job=job)
        return {"ok": True, "already": False, "job": job}


# ───────────────────────── 跑动作（在自己的 systemd 单元里）─────────────────────────

# 接管脚本带着 RESCUE_RELAY=1 跑时自己说大白话：每步一行【进度】，最后一行【结果】，只转这两种
RELAY = re.compile(r"【(进度|结果)】\s*(.+)")
# 重启脚本没有这个约定：它的日志行 → 看得懂的一步，对照表在配置里。没认出来的行只进原始日志
STEPS = CFG["restart_steps"]
REASON = re.compile(r"(?:\[takeover\] |\[revive\] )?(?:FATAL|REFUSED|AUTO_NO_[A-Z_]*SEAT)[:：]?\s*(.+)")


def step_text(line):
    return next((text for pat, text in STEPS if re.search(pat, line)), None)


class Job:
    def __init__(self, jid):
        self.path = job_path(jid)
        self.d = read_json(self.path)
        self.log = sdir("jobs", jid + ".log")

    def step(self, text):
        if self.d["steps"][-1]["text"] != text:
            self.d["steps"].append({"t": now(), "text": text})
            write_json(self.path, self.d)

    def finish(self, ok, final, nxt):
        """nxt 里的 {动作名} 换成他能照做的说法。"""
        i = 0 if self.d["by"] == "feishu" else 1
        nxt = re.sub(r"\{([a-z-]+)\}", lambda m: HOW[m.group(1)][i], nxt)
        self.d.update(state="ok" if ok else "fail", ended=now(), final=final, next=nxt)
        write_json(self.path, self.d)


def run_script(job, argv, extra_env):
    """跑现成脚本，边跑边转它说的话。→ (rc 或 None=被叫停, 它说的结果 / 最后一条失败原因, 全部输出)。
    输出直接写文件再读：接管脚本会留下后台进程，走管道的话它们拿着管道不放、永远等不到头。"""
    spec = ACTIONS[job.d["action"]]
    env = dict(base_env(job=True), RESCUE_RELAY="1", **extra_env)
    with open(job.log, "ab") as out:
        p = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, env=env,
                             cwd=CFG["state_dir"], start_new_session=True)
    deadline = time.time() + spec["timeout"]
    buf, reason, timed_out, relayed = "", "", False, False
    cancel_file = job.path[:-5] + ".cancel"
    with open(job.log, encoding="utf-8", errors="replace") as f:
        while True:
            done = p.poll() is not None
            buf += f.read()
            lines = buf.split("\n")
            buf = "" if done else lines.pop()
            for ln in lines:
                m = RELAY.search(ln)
                if m:
                    relayed = True
                    if m.group(1) == "进度":
                        job.step(m.group(2).strip())
                    else:
                        reason = m.group(2).strip()
                    continue
                t = step_text(ln)
                if t:
                    job.step(t)
                m = REASON.search(ln)
                if m and not relayed:
                    reason = m.group(1).strip()[:200]
            if done:
                break
            stop = os.path.exists(cancel_file)
            if time.time() > deadline or (stop and not timed_out):
                if timed_out:
                    p.kill()
                    p.wait()
                else:
                    timed_out = True
                    deadline = time.time() + spec["term_grace"]
                    job.step("后面又来了一条强制接管，先把这次停下" if stop else "太久了，叫停它")
                    p.send_signal(signal.SIGTERM)
            time.sleep(0.3)
    with open(job.log, encoding="utf-8", errors="replace") as f:
        text = f.read()
    return (None if timed_out else p.returncode), reason, text


def wait_reply(job, sec):
    """脚本说成了还不算，要亲眼看到它活着、最好听到它说一句。→ (活没活, 一句话)。"""
    job.step("等它开口说一句，确认真的活了")
    end = time.time() + sec
    while True:
        st = secretary_state()
        spoke_now = st["spoke"] >= job.d["started"]
        if (st["state"] in ALIVE and spoke_now) or time.time() > end:
            break
        time.sleep(CFG["poll_sec"])
    who = "现在当值是 %s，" % (st["seat"] or "？")
    if st["state"] not in ALIVE:
        return False, who + "但它" + st["text"]
    if spoke_now:
        return True, who + "它刚回了一句「%s」" % st["said"]
    return True, who + st["text"] + "，还没开口" + ("；上一句是 %s 说的「%s」" % (clock(st["spoke"])[:5], st["said"]) if st["spoke"] else "")


def why(reason, rc):
    if rc is None:
        return "太久没结果，已经叫停" + ("，" + reason if reason else "")
    return reason or "脚本没说原因（退出码 %s）" % rc


def do_takeover(job):
    a, seat = job.d["action"], job.d["seat"]
    argv = ["/bin/bash", CFG["takeover"], *(["REVIVE"] if a == "revive" else [seat or "AUTO", "--force"])]
    # 点名席的硬门在接管脚本里也有一道；只有主人点名（start 已核）才带这个
    extra = {"SECRETARY_ALLOW_OWNER_ONLY": "1"} if seat and job.d["owner_named"] else {}
    rc, reason, text = run_script(job, argv, extra)
    if rc is None and os.path.exists(job.path[:-5] + ".cancel"):
        return job.finish(False, "没做完：被你后面那条强制接管顶掉了。", "看后面那条的结果。")
    if rc in (0, 10):
        if "交接在飞" in text and "TAKEOVER_OK" not in text:
            return job.finish(False, "没插手：已经有人在换秘书。", "等三分钟再看状态；还没好就再{revive}。")
        busy = re.match(r"(.+活着，.+没打断它)，(.+)$", reason or "")      # 它真在干活，脚本没碰它：不等它开口，把最后一句转给他
        if a == "revive" and busy:
            return job.finish(True, busy.group(1) + "。", busy.group(2))
        ok, who = wait_reply(job, CFG["reply_wait_sec"])
        if ok:
            # 点的那位（或者原来当值的）说不了话，脚本换了别人：要讲明白
            swapped = "自动接到了" in (reason or "") or seat and secretary_state()["seat"] != seat
            return job.finish(True, "好了：%s。" % who + (reason if swapped else ""), "跟它说句话试试。")
        return job.finish(False, "没救成：%s。" % who, "{switch}，换一个能说话的。" if a == "revive" else "{restart-nanocode}。")
    # 接管脚本的结果里自己带了「你现在可以……」就用它的。它说的是「回哪句话」，网页上没处回，还是说点哪个
    m = re.match(r"(?:没救成|没换成)?[：。]?(.+?)[。，]?(?:你现在)?(可以[：:回发].+)$", why(reason, rc), re.S)
    said, nxt = m.group(1) if m else re.sub(r"^(没救成|没换成)[：。]", "", why(reason, rc)), "{restart-nanocode}，做完了再{%s}。" % a
    if m and job.d["by"] != "web":
        nxt = re.sub(r"^可以[：:]", "", m.group(2))
    job.finish(False, "没救成：%s。" % said.rstrip("。"), nxt)


def do_restart_nanocode(job):
    # 换成了自己的重启脚本、它也会发消息的话：RESCUE_QUIET=1 / hot_restart_env 让它别再发一遍，这里已经一步步在转
    rc, reason, _ = run_script(job, ["/bin/bash", CFG["hot_restart"]], dict(CFG["hot_restart_env"], RESCUE_QUIET="1"))
    svc = service_state()
    if rc in (0, 2) and svc["state"] == "ok":
        ok, who = wait_reply(job, CFG["reply_wait_sec"])
        if ok:
            return job.finish(True, "好了：会话服务重启完，%s。" % who, "跟它说句话试试。")
        return job.finish(False, "会话服务重启好了，但秘书没回来：%s。" % who, "{revive}。")
    if rc == 3:
        return job.finish(False, "没重启：%s。" % (reason or "另一个重启正在跑"), "等几分钟再看状态。")
    job.finish(False, "没救成：会话服务没起来（现在%s）。" % svc["text"] + ("" if rc in (0, 1, 2) else why(reason, rc) + "。"), STOP_AND_CALL)


def do_restart_bridge(job):
    t0 = time.time()
    old = bridge_state().get("pid", 0)
    job.step("正在重启飞书桥")
    rc, _ = run([CFG["systemctl"], "--user", "restart", CFG["bridge_unit"]], 120)
    with open(job.log, "a", encoding="utf-8") as f:
        f.write("[%s] restart %s rc=%s old_pid=%s\n" % (clock(), CFG["bridge_unit"], rc, old))
    good, end = 0, t0 + CFG["bridge_wait_sec"]
    while time.time() < end:
        st = bridge_state()
        # 连着两拍都好、而且是新进程，才算（刚起就掉的不算）
        good = good + 1 if st["state"] == "ok" and st["pid"] != old else 0
        if good >= 2:
            return job.finish(True, "好了：飞书桥重启完，已经连上飞书。", "在飞书给秘书发句话试试。")
        if st["state"] == "wait":
            job.step("桥起来了，等它连上飞书（最多七八分钟：飞书那边要先放掉旧连接）")
        time.sleep(CFG["poll_sec"])
    job.finish(False, "没救成：飞书桥没连上（现在%s）。" % bridge_state()["text"],
               "先用会话页跟秘书说话；救援的话在飞书里照样能打。" + STOP_AND_CALL)


RUNNERS = {"revive": do_takeover, "switch": do_takeover, "restart-nanocode": do_restart_nanocode, "restart-bridge": do_restart_bridge}


def run_job(jid):
    job = Job(jid)
    with open(sdir("action.lock"), "a") as lk:
        try:
            fcntl.flock(lk, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            job.finish(False, "另一个动作正在跑，这次没做。", "等它结束再来一次。")
            return 1
        try:
            if ACTIONS[job.d["action"]]["needs_disk"] and not disk_ok(lambda: job.step(CFG["disk_name"] + "这会儿没应，再探两次")):
                job.finish(False, CFG["disk_name"] + "卡住了，救援脚本也读不出来，什么都没做。", CFG["disk_hint"])
            else:
                RUNNERS[job.d["action"]](job)
        except Exception as e:      # 救援程序自己出错也要给主人一句话，不能停在「在做了」
            with open(job.log, "a", encoding="utf-8") as f:
                f.write("rescuectl error: %r\n" % e)
            job.finish(False, "救援程序自己出错了（%s）。" % type(e).__name__, STOP_AND_CALL)
    return 0 if job.d["state"] == "ok" else 1


def follow(jid):
    shown = 0
    while True:
        job = read_job(jid)
        if not job:
            print("还没有做过任何动作")
            return 1
        for s in job["steps"][shown:]:
            print("%s %s" % (clock(s["t"]), s["text"]), flush=True)
        shown = len(job["steps"])
        if job["state"] != "running":
            print("%s\n下一步：%s" % (job["final"], job["next"]))
            return 0 if job["state"] == "ok" else 1
        jid = job["id"]
        time.sleep(1)


def address():
    d = {"ip": CFG["address"], "at": now(), "rescue": True} if CFG["address"] else read_json(CFG["address_file"]) or {}
    ip = d.get("ip", "")
    urls = urls_for(ip)
    # 救援页没装 / 打不开时不报它的地址
    return {"ip": ip, "at": d.get("at", 0), "session_url": urls[0] if ip else "", "rescue_url": urls[1] if ip and d.get("rescue") else ""}


def urls_for(ip):
    return [CFG[k].format(ip=ip, nano_port=CFG["nano_port"], web_port=CFG["web_port"]) for k in ("session_url", "rescue_url")]


def main(argv):
    ap = argparse.ArgumentParser(prog="rescuectl.py")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status")
    sub.add_parser("address")
    sub.add_parser("labels")      # 网页要的那几项配置
    p = sub.add_parser("start")
    p.add_argument("action", choices=sorted(ACTIONS))
    p.add_argument("--by", required=True, choices=CALLERS)
    p.add_argument("--seat", default="")
    p.add_argument("--owner-named", action="store_true")
    p = sub.add_parser("hear")
    p.add_argument("--from", dest="ear", required=True, choices=("bridge", "watch"))
    p.add_argument("--mid", required=True)
    p.add_argument("--create-ms", type=int, default=0)
    p = sub.add_parser("feed")
    p.add_argument("text")
    p.add_argument("--演练", "--drill", dest="drill", action="store_true", required=True)
    sub.add_parser("_handle").add_argument("mid")
    for c in ("job", "follow"):
        sub.add_parser(c).add_argument("id", nargs="?")
    sub.add_parser("_run").add_argument("id")
    sub.add_parser("_spoke").add_argument("path")
    a = ap.parse_args(argv)
    if a.cmd == "_run":
        return run_job(a.id)
    if a.cmd == "_spoke":
        print(json.dumps(last_spoke(a.path)))
        return 0
    if a.cmd == "follow":
        return follow(a.id)
    os.makedirs(CFG["state_dir"], mode=0o700, exist_ok=True)
    if a.cmd in ("hear", "feed", "_handle"):
        import rescue_feishu as fs
        if a.cmd == "hear":
            return fs.hear(sys.stdin.read(), a.mid, a.ear, a.create_ms)
        return fs.feed(a.text) if a.cmd == "feed" else fs.handle(a.mid)
    if a.cmd == "status":
        out = status()
    elif a.cmd == "address":
        out = address()
    elif a.cmd == "labels":
        out = {k: CFG[k] for k in ("disk_name", "net_hint", "helpers", "web_host", "web_port", "nano_store", "state_dir")}
    elif a.cmd == "job":
        out = {"job": read_job(a.id)}
    else:
        out = start(a.action, a.by, a.seat, a.owner_named)
    print(json.dumps(out, ensure_ascii=False))
    return 0 if out.get("ok", True) else 1


if __name__ == "__main__":
    sys.modules["rescuectl"] = sys.modules["__main__"]
    sys.exit(main(sys.argv[1:]))
