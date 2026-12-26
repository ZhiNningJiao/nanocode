#!/usr/bin/env -S python3 -s
"""飞书的耳朵，常驻小程序。另有一座桥把聊天转给秘书的话，它是第二只耳朵；没有桥，它就是唯一的一只。

用接口列主人私聊的最近消息（桥好着 30 秒一次，桥坏了 5 秒一次；不开长连接，不跟飞书桥抢连接）：
  1. 是救援的话、15 秒还没人占位（没配桥就不等） → 自己调 rescue_feishu.hear 接手。占位只有一份，桥先占了就轮不到它
  2. 把断在半路的那次说完、没发出去的话补发（rescue_feishu.sweep）
  3. 配了 address_probe 才有：每分钟看一眼这台机器的地址；变了并且稳定两分钟、真能打开，就发一条（quiet_hours 里攒着）
只用本机盘和飞书接口；会话服务、飞书桥、共享盘都死了也照跑。
"""
import datetime
import json
import os
import re
import subprocess
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import rescue_feishu as fs  # noqa: E402
import rescuectl as rc  # noqa: E402
from rescue_words import parse  # noqa: E402

GRACE = 15 if rc.CFG["bridge_unit"] else 0

def list_messages(since):
    """→ 主人发的 [(消息号, 正文, 发送时间)]，旧的在前。列不出来 = None。"""
    start = datetime.datetime.fromtimestamp(since).astimezone().isoformat(timespec="seconds")
    code, out = rc.run([rc.CFG["lark"], "im", "+chat-messages-list", "--chat-id", rc.CFG["chat_id"], "--as", "bot", "--start", start,
                        "--order", "desc", "--page-size", "50", "--no-reactions", "--format", "json"], 20)
    try:
        d = json.loads(out)
        if code != 0 or not d["ok"]:
            return None
        got = []
        for m in reversed(d["data"]["messages"] or []):
            s = m["sender"]
            if s["id"] == rc.CFG["owner_id"] and s["sender_type"] == "user" and not m.get("deleted") and m.get("content"):
                # 接口给的时间只到分钟
                got.append((m["message_id"], str(m["content"]), int(datetime.datetime.strptime(m["create_time"][:16], "%Y-%m-%d %H:%M").timestamp())))
        return got
    except (ValueError, KeyError, TypeError):
        return None


def quiet_now():
    """夜里不主动发，攒到早上。"""
    a, b = rc.CFG["quiet_hours"]
    h = time.localtime().tm_hour
    return a <= h < b if a <= b else h >= a or h < b


class Watch:
    def __init__(self):
        self.path = rc.sdir("watch.json")
        self.st = rc.read_json(self.path) or {"since": rc.now() // 60 * 60}     # 头一回起来：以前的话一概不管
        self.first = {}         # 消息号 → 头一次看见的时间
        self.skip = set()       # 看过、不归我管的
        self.fails = 0
        self.save()

    def save(self):
        rc.write_json(self.path, self.st)

    def listen(self):
        t0 = rc.now()
        msgs = list_messages(self.st["since"])
        if msgs is None:
            self.fails += 1
            if self.fails in (1, 10) or self.fails % 100 == 0:
                rc.log_line("watch: 列消息失败，连着第 %d 次" % self.fails)
            return
        if self.fails:
            rc.log_line("watch: 列消息恢复")
        self.fails = 0
        waiting = False
        for mid, text, created in msgs:
            if mid in self.skip or created < self.st["since"]:
                continue
            it = parse(text)
            if not it:
                self.skip.add(mid)
                continue
            if os.path.exists(fs.cpath(mid)) and not self.stale(mid):
                continue
            seen_at = self.first.setdefault(mid, rc.now())
            if rc.now() - seen_at < GRACE and rc.now() - created < 60 + GRACE:
                waiting = True
                continue
            code = fs.hear(text, mid, "watch", created * 1000)
            rc.log_line("watch: 接手 %s kind=%s rc=%d" % (mid, it["kind"], code))
            if code == 3:
                self.skip.add(mid)
            elif code == 1:
                waiting = True
        # 窗口往前挪：留十分钟重叠；还有没落定的就不挪
        if not waiting:
            self.st["since"] = max(self.st["since"], t0 - 600)
            self.save()

    def stale(self, mid):
        rec = rc.read_json(fs.cpath(mid))
        return rec is not None and rec["stage"] == "claimed" and rc.now() - rec["at"] > fs.CLAIM_STALE


class Address:
    """单开一条线程跑：探地址的脚本可能卡住，不能让耳朵跟着等。"""
    def __init__(self):
        self.path = rc.sdir("watch_addr.json")
        self.st = rc.read_json(self.path) or {}

    def tick(self):
        _, out = rc.run(["/bin/bash", rc.CFG["address_probe"]], 60)
        m = re.search(r"RESCUE_ADDR (\d+\.\d+\.\d+\.\d+) (\d+) ([01])", out)
        if not m:
            return
        ip, page = m.group(1), m.group(3) == "1"
        opens = page or m.group(2) == "200"
        if self.st.get("ip") != ip:
            self.st.update(ip=ip, ip_since=rc.now())
        if opens:
            rc.write_json(rc.CFG["address_file"], {"ip": ip, "at": rc.now(), "rescue": page})
            if self.st.get("told") != ip and rc.now() - self.st["ip_since"] >= rc.CFG["address_settle_sec"] and not quiet_now():
                old = self.st.get("told")
                name, urls = fs.spaced(rc.CFG["address_name"]).lstrip(), rc.urls_for(ip)
                text = name + ("换地址了，旧的打不开了。" if old else "现在的地址，以后换了我会自动发。") + rc.CFG["open_hint"] + "：\n会话页 " + urls[0] + ("\n救援页 " + urls[1] if page else "")
                if fs.send(text, "addr-%s-%d" % (ip, self.st["ip_since"])):
                    self.st["told"] = ip
        rc.write_json(self.path, self.st)

    def loop(self):
        while True:
            try:
                self.tick()
            except Exception as e:
                rc.log_line("watch: address 出错 %r" % e)
            time.sleep(rc.CFG["address_every_sec"])


def main():
    os.makedirs(rc.CFG["state_dir"], mode=0o700, exist_ok=True)
    w = Watch()
    rc.log_line("watch: 起来了 pid=%d since=%d" % (os.getpid(), w.st["since"]))
    if rc.CFG["address_probe"]:
        threading.Thread(target=Address().loop, daemon=True).start()
    next_list = 0
    while True:
        # 桥好着就少问几次飞书；桥坏了、或者手上有等着满 15 秒的，问勤一点。桥好不好是本机看的，每拍都看
        hurry = w.first or (rc.bridge_state() or {}).get("state") != "ok"
        steps = [fs.sweep]
        if hurry or time.time() >= next_list:
            steps.insert(0, w.listen)
            next_list = time.time() + rc.CFG["listen_calm_sec"]
        for step in steps:
            try:
                step()
            except Exception as e:      # 一条怪消息不能让整只耳朵聋掉
                rc.log_line("watch: %s 出错 %r" % (step.__name__, e))
        w.first = {k: t for k, t in w.first.items() if rc.now() - t < 60}
        time.sleep(rc.CFG["listen_sec"])


if __name__ == "__main__":
    main()
