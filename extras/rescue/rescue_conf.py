#!/usr/bin/env python3
"""One place that reads the local configuration. Every other file here asks this one.

Where the file is looked for: $RESCUE_CONFIG, then rescue.json next to this file, then ~/.config/nanocode-rescue/rescue.json.
No file = built-in defaults (no seats). Paths may start with ~ ; relative paths are relative to the config file.

  rescue_conf.py --sh        shell assignments, for takeover.sh / revive.sh / standdown.sh / wake.sh
  rescue_conf.py --check     say what is missing or malformed; exit code 1 if anything is
"""
import json
import os
import re
import shlex
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = "~/.local/state/nanocode-rescue"
DEFAULTS = {
    # nanocode
    "nano_port": 9475,
    "nano_project": "",
    "nano_unit": "nanocode.service",
    "nano_store": "",               # data/nanocode.json of the running server: login token for the web page and for the API
    # who can be on duty (see README)
    "seats": {},
    "seats_file": "",               # optional second table, same shape, re-read on every use
    "seat_tabs": "",                # optional shell file with <SEAT>_TAB=… lines that override "tab"
    "auto_name": "自动席",           # how messages call a seat with "auto": true / "owner_only": true
    "owner_only_name": "点名席",
    "example_seat": "",             # the seat used in "say: take over X" hints; default = second auto seat
    # files
    "state_dir": STATE,
    "work_dir": "",                 # logs, audit trail, backups; default = state_dir
    "duty_env": "",                 # who is on duty (shell exports); default = state_dir/duty.env
    "duty_json": "",                # the same as JSON; default = state_dir/duty-status.json
    "handover_doc": "~/HANDOFF.md",
    "local_pools_dir": "",          # optional: local copies of Claude config dirs, preferred when judging liveness
    # what else follows the agent on duty
    "restart_units": [],            # user units that source duty_env and must restart after a switch
    "site": "",                     # optional shell file overriding the site_* functions
    # chat
    "lark": "lark-cli",
    "chat_id": "",
    "owner_id": "",
    "words": ["zh", "en"],
    "seat_patterns": [],
    "service_words": [],
    "restart_say": "重启 nanocode",
    "helper_hint": "找能登录这台机器的人",
    "open_hint": "手机打开",
    "seat_help": "",                # what the help text says about seats; default = their names
    "help_extra": "",
    "helpers": [],                  # names of other assistants that may log in to the web page and call rescuectl
    "quiet_hours": [22, 9],
    "listen_sec": 5,
    "listen_calm_sec": 30,
    # optional chat bridge (a unit that forwards chat to the agent)
    "bridge_unit": "",
    "bridge_log": "",
    "seen_file": "",
    # optional shared disk everything depends on
    "disk_probe": "",
    "disk_name": "共享盘",
    "disk_hint": "等五分钟再试；还不行就找人看那块盘。",
    # web page
    "web_host": "0.0.0.0",
    "web_port": 9480,
    "address": "",                  # name or IP the phone can reach this machine at, when it does not change
    "address_probe": "",            # or a script that prints "RESCUE_ADDR <ip> <http code> <0|1>"
    "address_file": "",
    "session_url": "http://{ip}:{nano_port}/",
    "rescue_url": "http://{ip}:{web_port}/rescue",
    "net_hint": "连不上这台机器。看看手机的网络或者 VPN。",
    "address_name": "这台机器",
    "address_every_sec": 60,
    "address_settle_sec": 120,
    # programs
    "takeover": "",
    "hot_restart": "",
    "liveness": [],
    "env_files": [],
    "systemctl": "systemctl",
    "systemd_run": "systemd-run",
    "home": "~",
    "path": "",
    "job_home": "",
    "job_path": "",
    "hot_restart_env": {},          # extra environment for your own hot_restart script
    "restart_steps": [["^\\S+ restart .*try 1", "重启会话服务（秘书在这上面）"], ["try 2", "第一次没起来，再来一次"], ["\"ensure\"", "正在把秘书的会话接回来"]],
    # patience
    "bridge_wait_sec": 540,
    "poll_sec": 2,
    "disk_retry_sec": 10,
    "spawn_grace_sec": 30,
    "recheck_sec": 5,
    "reply_wait_sec": 90,
}
PATHS = ("nano_store", "seats_file", "seat_tabs", "state_dir", "work_dir", "duty_env", "duty_json", "handover_doc", "local_pools_dir", "site",
         "bridge_log", "seen_file", "disk_probe", "address_file", "address_probe", "takeover", "hot_restart", "home", "job_home")
SEAT_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,15}")
TAB = re.compile(r"[A-Za-z0-9_-]{4,64}")


def config_path():
    for p in (os.environ.get("RESCUE_CONFIG"), os.path.join(HERE, "rescue.json"), os.path.expanduser("~/.config/nanocode-rescue/rescue.json")):
        if p and (os.path.isfile(p) or p == os.environ.get("RESCUE_CONFIG")):
            return p
    return ""


def load():
    p = config_path()
    cfg = dict(DEFAULTS)
    if p:
        with open(p, encoding="utf-8") as f:
            cfg.update({k: v for k, v in json.load(f).items() if not k.startswith("_")})
    base = os.path.dirname(os.path.abspath(p)) if p else os.getcwd()

    def full(v):
        return os.path.normpath(os.path.join(base, os.path.expanduser(v))) if v else ""
    for k in PATHS:
        cfg[k] = full(cfg[k])
    for k, name in (("work_dir", ""), ("duty_env", "duty.env"), ("duty_json", "duty-status.json"), ("address_file", "address.json")):
        cfg[k] = cfg[k] or (os.path.join(cfg["state_dir"], name) if name else cfg["state_dir"])
    cfg["seats_file"] = os.environ.get("RESCUE_SEATS_FILE") or cfg["seats_file"]
    cfg["local_pools_dir"] = os.environ.get("RESCUE_LOCAL_POOLS_DIR") or cfg["local_pools_dir"]
    cfg["takeover"] = cfg["takeover"] or os.path.join(HERE, "takeover.sh")
    cfg["hot_restart"] = cfg["hot_restart"] or os.path.join(HERE, "restart-nanocode.sh")
    cfg["liveness"] = [full(x) for x in cfg["liveness"]] or [os.path.join(HERE, "liveness.py")]
    cfg["env_files"] = [full(x) for x in cfg["env_files"]] or [cfg["duty_env"]]
    cfg["path"] = cfg["path"] or os.environ.get("PATH") or "/usr/local/bin:/usr/bin:/bin"
    cfg["job_home"] = cfg["job_home"] or cfg["home"]
    cfg["job_path"] = cfg["job_path"] or cfg["path"]
    cfg["config_file"] = os.path.abspath(p) if p else ""
    return cfg


def _tab_overrides(path):
    """The file may sit on a shared disk that hangs, so a child reads it and we never wait for a child that cannot be killed."""
    p = subprocess.Popen(["cat", path], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        text = p.communicate(timeout=4)[0].decode("utf-8", "replace")
    except subprocess.TimeoutExpired:
        p.kill()
        return {}
    return dict(re.findall(r'^\s*(?:export )?([A-Za-z0-9_]+)_TAB=["\']?([A-Za-z0-9_-]+)', text, re.M))


def seats(cfg=None, tabs=True):
    """{name: row}. tabs=False: the caller only needs names, so do not read seat_tabs. A row that is broken must not take the others down with it: it is skipped and reported on stderr."""
    cfg = cfg or load()
    rows = dict(cfg["seats"])
    if cfg["seats_file"]:
        try:
            with open(cfg["seats_file"], encoding="utf-8") as f:
                rows.update({k: dict(v, engine=v.get("engine") or "codex") for k, v in json.load(f).items()})
        except FileNotFoundError:
            pass
        except (OSError, ValueError, TypeError, AttributeError) as e:
            print("席位表读不了 %s：%s" % (cfg["seats_file"], e), file=sys.stderr)
    over = _tab_overrides(cfg["seat_tabs"]) if tabs and cfg["seat_tabs"] else {}
    out = {}
    for name, r in rows.items():
        if not SEAT_NAME.fullmatch(name) or not isinstance(r, dict):
            print("席位名不对，跳过：%r" % name, file=sys.stderr)
            continue
        r = dict(r, seat=name, engine=r.get("engine") or "claude")
        r["tab"] = os.environ.get(name + "_TAB") or over.get(name) or r.get("tab") or ""
        r["project"] = r.get("project") or cfg["nano_project"]
        for k in ("config_dir", "home"):
            if r.get(k):
                r[k] = os.path.expanduser(r[k])
        r["auto"] = bool(r.get("auto")) and r["engine"] == "claude"
        out[name] = r
    return out


def example_seat(cfg, rows=None):
    auto = [n for n, r in (rows or seats(cfg)).items() if r["auto"]]
    return cfg["example_seat"] or (auto[1:2] or auto or ["A2"])[0]


def shell(cfg):
    rows = seats(cfg)
    q = shlex.quote
    out = ["%s=%s" % (k, q(str(v))) for k, v in (
        ("RC_CONFIG", cfg["config_file"]), ("WORK", cfg["work_dir"]), ("ENVF", cfg["duty_env"]), ("DUTY_JSON", cfg["duty_json"]),
        ("PORT", cfg["nano_port"]), ("PROJ", cfg["nano_project"]), ("NANO_UNIT", cfg["nano_unit"]), ("NC_TOKEN_FILE", cfg["nano_store"]),
        ("HANDOVER_DOC", cfg["handover_doc"]), ("LARK_CLI", cfg["lark"]), ("FEISHU_CHAT", cfg["chat_id"]), ("HOT", cfg["hot_restart"]),
        ("RC_SITE", os.environ.get("RESCUE_SITE") or cfg["site"]), ("BRIDGE_UNIT", cfg["bridge_unit"]), ("EX", example_seat(cfg, rows)),
        ("RESTART_SAY", cfg["restart_say"]), ("AUTO_NAME", cfg["auto_name"]), ("OWNER_ONLY_NAME", cfg["owner_only_name"]))]
    out.append("RESTART_UNITS=(%s)" % " ".join(q(u) for u in cfg["restart_units"]))
    out.append("SEATS=(%s)" % " ".join(q(n) for n in rows))
    out.append("AUTO_SEATS=(%s)" % " ".join(q(n) for n, r in rows.items() if r["auto"]))
    for var, key in (("S_TAB", "tab"), ("S_CFG", "config_dir"), ("S_MODEL", "model"), ("S_EFFORT", "effort"), ("S_ENGINE", "engine"),
                     ("S_HOME", "home"), ("S_LABEL", "label"), ("S_GATED", "owner_only")):
        out.append("declare -A %s=(%s)" % (var, " ".join("[%s]=%s" % (q(n), q("1" if r.get(key) is True else str(r.get(key) or ""))) for n, r in rows.items())))
    return "\n".join(out)


def check(cfg):
    bad = []
    rows = seats(cfg)
    if not cfg["config_file"]:
        bad.append("no config file found")
    if not cfg["nano_project"]:
        bad.append("nano_project is empty")
    if not [1 for r in rows.values() if r["auto"]]:
        bad.append('no seat has "auto": true, so nothing can take over by itself')
    for n, r in rows.items():
        if r["engine"] not in ("claude", "codex"):
            continue
        if not TAB.fullmatch(r["tab"]):
            bad.append("seat %s: tab is missing or malformed" % n)
        if not r.get("model"):
            bad.append("seat %s: model is missing" % n)
        where = "config_dir" if r["engine"] == "claude" else "home"
        if not os.path.isdir(r.get(where) or ""):
            bad.append("seat %s: %s is not a directory" % (n, where))
        if r["engine"] == "codex" and not r.get("codexPath"):
            bad.append("seat %s: codexPath is missing" % n)
    if bool(cfg["chat_id"]) != bool(cfg["owner_id"]):
        bad.append("chat_id and owner_id go together")
    if cfg["chat_id"] and not shutil.which(cfg["lark"], path=cfg["path"]):
        bad.append("cannot find %s" % cfg["lark"])
    if cfg["nano_store"] and not os.path.isfile(cfg["nano_store"]):
        bad.append("nano_store does not exist")
    elif cfg["nano_store"]:
        with open(cfg["nano_store"], encoding="utf-8") as f:
            have = json.load(f).get("settings") or {}
        # with another Claude driver a session's process says nothing about whether a turn is running; with another Codex driver nothing can be sent to it
        for k, v in [("claude_driver", "cli")] + [("codex_driver", "sdk")] * any(r["engine"] == "codex" and cfg["seats"].get(n) for n, r in rows.items()):
            if have.get(k) != v:
                bad.append("nanocode's %s is %s, the kit needs %s (setup_seats.py sets it)" % (k, have.get(k) or "not set", v))
    return bad


if __name__ == "__main__":
    c = load()
    if sys.argv[1:] == ["--check"]:
        problems = check(c)
        print("\n".join(problems) or "config OK: %s" % c["config_file"])
        sys.exit(bool(problems))
    print(shell(c))
