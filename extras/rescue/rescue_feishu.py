"""飞书里打字就能救：占位、动手、一步步回话。被 rescuectl.py（hear / feed）和 rescue_watch.py 用。

两只耳朵都走 hear()：飞书桥活着由桥第一时间调；桥没动静，rescue_watch 过 15 秒来调。
占位 = state/claims/<消息号>.json，所有改动都在 claims.lock 里做，所以同一条消息只会有一个人动手：
  claimed  占住了，正在起任务（起不来当场放掉；占着 CLAIM_STALE 秒还没跑起来算没起来，别人可以接）
  running  任务在自己的 systemd 单元里跑，全程拿着 <消息号>.lock
  done     说完最后一句了
要说的话先写进占位文件再发，发出去才划掉：任务中途死了、网断了，rescue_watch 会接着补发，不会没有下文。
"""
import contextlib
import fcntl
import json
import os
import re
import subprocess
import time

import rescuectl as rc
from rescue_words import HELP, normalize, parse

CLAIM_STALE = 45
MAX_AGE = 600              # 十分钟以前说的话不照做，只告诉他没做（那时候的情况和现在可能不一样了）
FORGET_AGE = 86400
CONFIRM_TTL = 600
QUIET_SEC = 90             # 一步走了这么久没新动静，也要说一句还在做
# 桥自己也会做的话（rescuectl 出错时它照旧自己做）。这几句谁先写进桥的已处理名单谁做
BRIDGE_DOES = ("takeover", "restart-ask", "restart-yes", "cancel", "help")
JOBS = {"takeover": "switch", "switch": "switch", "revive": "revive", "restart-bridge": "restart-bridge", "restart-yes": "restart-nanocode"}


def cpath(mid, ext=".json"):
    if not re.fullmatch(r"[A-Za-z0-9_-]{4,80}", mid):
        raise ValueError("消息号不对")
    return rc.sdir("claims", mid + ext)


@contextlib.contextmanager
def locked(name="claims.lock"):
    os.makedirs(rc.sdir("claims"), mode=0o700, exist_ok=True)
    with open(rc.sdir(name), "a") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        yield


def busy(mid):
    """动手的那个进程还在不在。"""
    p = cpath(mid, ".lock")
    return os.path.exists(p) and rc.lock_held(os.path.join("claims", mid + ".lock"))


def claim(mid, rec):
    """占位。占到 = True；别人占着（或做过了）= False。"""
    with locked():
        old = rc.read_json(cpath(mid))
        if old and not (old["stage"] == "claimed" and rc.now() - old["at"] > CLAIM_STALE and not busy(mid)):
            return False
        rc.write_json(cpath(mid), dict(rec, mid=mid, at=rc.now(), stage="claimed", out=[]))
        return True


def release(mid):
    with locked():
        old = rc.read_json(cpath(mid))
        if old and old["stage"] == "claimed":
            os.unlink(cpath(mid))


def bridge_seen(mid, add):
    """桥的已处理名单（锁和文件都是桥自己那一份）。add：写进去，桥就不会再做它、补收时也不会再回一遍；反之划掉。→ 原来在不在。"""
    path = rc.CFG["seen_file"]
    if not path:
        return False
    try:
        with open(path + ".lock", "a") as lk:
            fcntl.flock(lk, fcntl.LOCK_EX)
            try:
                with open(path) as f:
                    ids = f.read().splitlines()
            except FileNotFoundError:
                ids = []
            if add and mid not in ids:
                with open(path, "a") as f:
                    f.write(mid + "\n")
            elif not add and mid in ids:
                with open(path + ".rescue", "w") as f:
                    f.write("".join(i + "\n" for i in ids if i != mid))
                os.chmod(path + ".rescue", 0o600)
                os.replace(path + ".rescue", path)
            return mid in ids
    except OSError as e:
        rc.log_line("桥的已处理名单动不了：%r" % e)
        return False


def pending():
    p = rc.read_json(rc.sdir("restart_pending.json"))
    return p if p and p["exp"] > rc.now() else None


def hear(text, mid, ear, create_ms=0, drill=False):
    """→ 0 接了 / 3 不是说给我的 / 4 认不准（会回一句），照常交给秘书 / 1 没起来，占位已放掉。"""
    it = parse(text)
    age = rc.now() - create_ms // 1000 if create_ms else 0
    if not it or age > FORGET_AGE:
        return 3
    unsure = it["kind"] in ("near", "fuzzy")
    if not pending() and (it["kind"] == "cancel" or (it["kind"] == "restart-yes" and ear == "bridge")):
        return 3        # 没有等着确认的：「取消」是普通话；「确认重启」可能是桥的卡片按钮那一套在等
    if age > MAX_AGE and (unsure or it["kind"] in ("cancel", "restart-yes")):
        return 3
    if not claim(mid, dict(it, ear=ear, drill=drill, ok=True, late=age > MAX_AGE, said=" ".join(text.split())[:30])):
        return 4 if unsure else 0
    listed = ear == "watch" and not drill and not unsure     # 认不准的话桥回来还要交给秘书，不能替它记
    if listed and bridge_seen(mid, True) and it["kind"] in BRIDGE_DOES:
        release(mid)
        return 3        # 桥刚刚自己做掉了
    ok, err = rc.spawn_unit("rescue-say-" + mid[-40:], ["_handle", mid])
    if not ok:
        if listed:
            bridge_seen(mid, False)
        release(mid)
        rc.log_line("spawn failed for %s: %s" % (mid, err.strip()[:200]))
        return 1
    return 4 if unsure else 0


# ───────────────────────── 说话 ─────────────────────────

def send(text, key):
    """用机器人身份发一条。网络常被掐断，当场再试两次；同一个 key 重发，飞书那边不会出两条。"""
    end = time.time() + 20
    for _ in range(3):
        try:
            p = subprocess.run([rc.CFG["lark"], "im", "+messages-send", "--chat-id", rc.CFG["chat_id"], "--as", "bot", "--format", "json",
                                "--idempotency-key", key, "--text", text], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL, env=rc.base_env(), cwd=rc.CFG["state_dir"], timeout=max(1, end - time.time()))
        except (OSError, subprocess.TimeoutExpired):
            return False
        if re.search(rb'"ok"\s*:\s*true', p.stdout):
            return True
        time.sleep(1)
    return False


class Talk:
    """一条消息的回话。先记账再发；发不出去的留在账上。"""
    def __init__(self, mid):
        self.mid = mid
        self.rec = rc.read_json(cpath(mid))
        self.hold = 0       # 发不出去时先别老等它，救人要紧

    def save(self):
        rc.write_json(cpath(self.mid), self.rec)

    def say(self, text):
        self.rec["out"].append({"text": ("【演练】" if self.rec["drill"] else "") + text, "sent": False, "t": rc.now()})
        self.save()
        return time.time() >= self.hold and self.flush()

    def flush(self):
        """按顺序补发还没发出去的；前面的没发出去，后面的不抢先。→ 全发完了没有。"""
        for i, o in enumerate(self.rec["out"]):
            if not o["sent"]:
                if not send(o["text"], "r-%s-%d" % (self.mid[-36:], i)):
                    self.hold = time.time() + 30
                    return False
                o["sent"] = True
                self.save()
        return True

    def done(self):
        self.rec["stage"] = "done"
        self.save()


def spaced(name):
    """英文名字前后留空，中文的不留。"""
    return " %s " % name if name.isascii() else name


def ago(t):
    s = max(0, rc.now() - t)
    if s < 60:
        return "刚刚"
    return "%d 分钟前" % (s // 60) if s < 3600 else "%d 小时 %d 分钟前" % (s // 3600, s % 3600 // 60)


def status_text(on_slow=None):
    st = rc.status(on_slow)
    seats = rc.ready_seats() if (st["disk"] or {"state": "ok"})["state"] == "ok" else None
    s = st["secretary"]
    lines = ["秘书 %s：%s" % (s["seat"] or "？", s["text"])]
    if s["spoke"]:
        lines.append("最后一句（%s）：「%s」" % (ago(s["spoke"]), s["said"]))
    lines += ["%s：%s" % (name, row["text"]) for name, row in (("会话服务", st["service"]), ("飞书桥", st["bridge"]), (rc.CFG["disk_name"], st["disk"])) if row]
    if seats is not None:
        lines.append("能马上接班的：" + ("、".join(t for t in seats if t != s["seat"]) or "一个都没有（强制接管会先把他们解开）"))
    left = rc.agent_quota()
    if left:
        lines.append("ChatGPT 席（点名才上）：" + "；".join(left))
    return st, "\n".join(lines + ["", st["advice"].replace("点「重启会话服务」", "发「%s」" % rc.CFG["restart_say"]).replace("点「", "发「")])


def address_text():
    a = rc.address()
    if not a["ip"]:
        return "地址现在认不出来（没配，或者问不到）。救秘书直接在这里打字就行。"
    return rc.CFG["open_hint"] + "：\n会话页 %s\n%s（%s 核过）" % (a["session_url"], "救援页 %s\n" % a["rescue_url"] if a["rescue_url"] else "", ago(a["at"]))


def do_action(talk):
    rec = talk.rec
    kind, seat = rec["kind"], rec["seat"]
    action = JOBS[kind]
    named = kind == "takeover"
    talk.say("收到「%s」，在做了。" % rec["said"])
    rec["ok"] = False
    told, end = "", time.time() + 1500
    while True:
        # 主人在自己的私聊里点名 = 亲口点名，点名席才放行
        r = rc.start(action, "feishu", seat, owner_named=named)
        if r["ok"] or r["code"] != "busy":
            break
        cur = r["job"]
        if not named:       # 只有点名接管才顶掉正在跑的那次
            talk.say("没做：%s等它报完结果再发一次「%s」。" % (r["text"].replace("再点。", ""), rec["said"]))
            return
        if cur["id"] != told:
            told = cur["id"]
            if cur["action"] in ("revive", "switch"):
                rc.cancel(cur["id"])
                talk.say("前面那次「%s」还在跑，先让它停下、退回原样，再接管。" % cur["title"])
            else:
                talk.say("正在「%s」，等它做完马上接管。" % cur["title"])
        if time.time() > end:
            talk.say("没救成：前面那次「%s」一直停不下来。\n下一步：%s" % (cur["title"], rc.STOP_AND_CALL))
            return
        time.sleep(1)
    if not r["ok"]:
        talk.say("没救成：%s\n下一步：再发一次；还不行%s。" % (r["text"], rc.CFG["helper_hint"]))
        return
    jid, shown, last = r["job"]["id"], 1, time.time()
    if r["already"]:
        talk.say("这件事已经在做了，接着给你报。")
        shown = len(r["job"]["steps"]) - 1
    while True:
        job = rc.read_job(jid)
        steps = [s["text"] for s in job["steps"][shown:]]
        shown = len(job["steps"])
        if job["state"] != "running":
            rec["ok"] = job["state"] == "ok"
            talk.say("\n".join(steps + [job["final"], "下一步：" + job["next"]]))
            return
        if steps:
            talk.say("\n".join(steps))
            last = time.time()
        elif time.time() - last > QUIET_SEC:
            talk.say("还在做：%s（一共 %d 分钟了）" % (job["steps"][-1]["text"], (rc.now() - job["started"]) // 60))
            last = time.time()
        time.sleep(1)


def reply(talk):
    rec, kind = talk.rec, talk.rec["kind"]
    if rec["late"]:
        talk.say("你之前说的「%s」我那时候没听到，现在过去太久，没有照做。还要的话再发一次。" % rec["said"])
    elif kind == "help":
        talk.say(HELP)
    elif kind == "status":
        talk.say(status_text(lambda: talk.say(rc.CFG["disk_name"] + "这会儿没应，再探两次，半分钟内告诉你。"))[1])
    elif kind == "address":
        talk.say(address_text())
    elif kind == "near":
        talk.say("「%s」我没认准，什么都没做。\n\n%s" % (rec["said"], HELP))
    elif kind == "fuzzy":
        st, text = status_text()
        if st["secretary"]["state"] not in rc.ALIVE or (st["bridge"] or {}).get("state") == "bad":     # 都好着就是在跟秘书聊天，不插嘴
            talk.say(text + "\n\n" + HELP)
    elif kind == "restart-ask":
        rc.write_json(rc.sdir("restart_pending.json"), {"mid": rec["mid"], "exp": rc.now() + CONFIRM_TTL})
        talk.say("要重启" + spaced(rc.CFG["address_name"]) + "的会话服务：秘书正在做的这一步会断，重启完自动把它叫回来，三到五分钟。\n确定就回「确认重启」（10 分钟内），不要就回「取消」。")
    elif kind in ("restart-yes", "cancel"):
        with locked("restart_pending.lock"):       # 一次确认只算一次
            had = pending()
            if had:
                os.unlink(rc.sdir("restart_pending.json"))
        if kind == "cancel":
            talk.say("取消了，什么都没做。" if had else "没有等着确认的事。")
        elif had:
            do_action(talk)
        else:
            talk.say("没有等着确认的重启，什么都没做。要重启先发「%s」。" % rc.CFG["restart_say"])
    else:
        do_action(talk)


def handle(mid):
    """在自己的 systemd 单元里跑：动手 + 回话，直到说完最后一句。"""
    with open(cpath(mid, ".lock"), "a") as lk:
        try:
            fcntl.flock(lk, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 1
        with locked():
            rec = rc.read_json(cpath(mid))
            if not rec or rec["stage"] != "claimed":
                return 1
            rc.write_json(cpath(mid), dict(rec, stage="running"))
        talk = Talk(mid)
        try:
            reply(talk)
        except Exception as e:      # 自己出错也要有下文
            rc.log_line("handle %s failed: %r" % (mid, e))
            talk.say("没救成：救援程序自己出错了（%s）。\n下一步：再发一次；还这样就%s。" % (type(e).__name__, rc.CFG["helper_hint"]))
        end = time.time() + 300
        while not talk.flush() and time.time() < end:
            time.sleep(5)
        talk.done()
    return 0


def sweep():
    """rescue_watch 每拍调：任务半路死了的补一句下文，没发出去的话补发，旧占位清掉。"""
    try:
        names = os.listdir(rc.sdir("claims"))
    except OSError:
        return
    for n in names:
        if not n.endswith(".json"):
            continue
        mid = n[:-5]
        rec = rc.read_json(cpath(mid))
        if not rec or busy(mid):
            continue
        age = rc.now() - rec["at"]
        if rec["stage"] == "running" and age > 5:
            talk = Talk(mid)
            job = rc.read_job()
            tail = "刚才那件事断在半路，没有结果（可能机器重启过）。"
            if job and job["by"] == "feishu" and job["started"] >= rec["at"] and job["state"] != "running":
                tail = job["final"] + "\n下一步：" + job["next"]
            elif job and job["state"] == "running" and job["started"] >= rec["at"]:
                continue            # 救的那一半还活着，等它出结果再说
            else:
                tail += "\n下一步：发「状态」看一眼，还没好就再发一次「%s」。" % rec["said"]
            talk.rec["stage"] = "done"
            talk.say(tail)
        elif rec["stage"] == "done":
            if any(not o["sent"] for o in rec["out"]) and age < 6 * 3600:
                Talk(mid).flush()
            elif age > 7 * 86400:
                for ext in (".json", ".lock"):
                    with contextlib.suppress(OSError):
                        os.unlink(cpath(mid, ext))


def feed(text):
    """演练：和真消息一样从认词开始。打印每句回话，最后一件事成了 = 0。"""
    mid = "drill-%s-%d" % (time.strftime("%Y%m%d%H%M%S"), os.getpid())
    print("归一后：%s\n认成：%s" % (normalize(text), json.dumps(parse(text), ensure_ascii=False)))
    code = hear(text, mid, "watch", drill=True)
    if code not in (0, 4):
        print({3: "不是救援的话，不会有任何反应", 1: "任务没起来，占位已放掉"}[code])
        return code
    shown = 0
    while True:
        rec = rc.read_json(cpath(mid))
        for o in rec["out"][shown:]:
            print("%s 飞书%s：%s" % (rc.clock(o["t"]), "" if o["sent"] else "（还没发出去）", o["text"]), flush=True)
        shown = len(rec["out"])
        if rec["stage"] == "done":
            return 0 if rec["ok"] else 2
        time.sleep(1)
