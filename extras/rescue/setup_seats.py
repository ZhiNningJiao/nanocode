#!/usr/bin/env python3
"""setup_seats.py [--config rescue.json] — make a nanocode tab for every seat that has none, and write the ids into the config.

Asks the running nanocode on this machine. Also fills nano_project when it is empty: the project whose folder is "project_dir" (default: your home),
made if there is none. Seats that already have a tab are left alone, so it can be run again after adding a seat. When nobody is on duty yet, the first
"auto" seat (or --duty NAME) is written down as the one on duty; later only takeover.sh changes that.

It also sets nanocode's "claude_driver" to "cli" (one process per turn). That is what makes "busy but nothing is running" visible.
With a Codex seat in the config it also sets "codex_driver" to "sdk"; the other one is a plain terminal that nothing can be sent to.
"""
import argparse
import json
import os
import shlex
import sys
import time
import urllib.request

import rescue_conf


def call(port, path, body=None, method=None):
    req = urllib.request.Request("http://127.0.0.1:%d%s" % (port, path), None if body is None else json.dumps(body).encode(), {"Content-Type": "application/json"}, method=method)
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.load(r)


def first_duty(cfg, name):
    rows = rescue_conf.seats(cfg)
    if os.path.exists(cfg["duty_env"]):
        return
    name = name or next((n for n, r in rows.items() if r["auto"]), "")
    if name not in rows:
        sys.exit("no such seat: %r" % name)
    r = rows[name]
    os.makedirs(os.path.dirname(cfg["duty_env"]), mode=0o700, exist_ok=True)
    os.makedirs(os.path.dirname(cfg["duty_json"]), mode=0o700, exist_ok=True)
    pairs = (("SECRETARY_TEAM", name), ("SECRETARY_SESSION", ""), ("SECRETARY_CONFIG_DIR", r.get("config_dir", "")), ("SECRETARY_MODEL", r.get("model", "")),
             ("WAKE_TABTYPE", r["engine"]), ("WAKE_PORT", cfg["nano_port"]), ("WAKE_PROJECT", r["project"]), ("WAKE_TAB", r["tab"]))
    with open(cfg["duty_json"], "w", encoding="utf-8") as f:
        json.dump({"team": name, "tab": r["tab"], "port": cfg["nano_port"], "session": "", "config_dir": r.get("config_dir", ""), "since": time.strftime("%Y-%m-%dT%H:%M:%S")}, f)
    with open(cfg["duty_env"], "w", encoding="utf-8") as f:
        f.write("".join("export %s=%s\n" % (k, shlex.quote(str(v))) for k, v in pairs))
    print("on duty: %s (%s)" % (name, cfg["duty_env"]))


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--config", default=rescue_conf.config_path())
    ap.add_argument("--duty", default="", help="the seat that is on duty to begin with")
    a = ap.parse_args()
    path = a.config
    if not path:
        sys.exit("no config file: pass --config")
    with open(path, encoding="utf-8") as f:
        conf = json.load(f)
    port = conf.get("nano_port", rescue_conf.DEFAULTS["nano_port"])
    try:
        projects = call(port, "/api/projects")
    except OSError as e:
        sys.exit("nanocode does not answer on port %s: %s" % (port, e))
    drivers = {"claude_driver": "cli"}
    if any(r.get("engine") == "codex" for r in conf.get("seats", {}).values()):
        drivers["codex_driver"] = "sdk"
    now = call(port, "/api/settings")
    for k, v in drivers.items():
        if now.get(k) != v:
            call(port, "/api/settings", {"key": k, "value": v}, "PUT")
            print("nanocode setting %s = %s" % (k, v))
    if not conf.get("nano_project"):
        cwd = os.path.abspath(os.path.expanduser(conf.get("project_dir") or "~"))
        p = next((p for p in projects if p.get("cwd") == cwd), None) or call(port, "/api/projects", {"name": os.path.basename(cwd) or "home", "cwd": cwd})
        conf["nano_project"] = p["id"]
        print("project %s = %s" % (p["id"], cwd))
    for name, r in conf.get("seats", {}).items():
        engine = r.get("engine") or "claude"
        if r.get("tab") or engine not in ("claude", "codex"):
            continue
        body = {"label": "seat " + name, "type": engine, "renderMode": "block", "modelOverride": r.get("model"), "effortOverride": r.get("effort")}
        if engine == "claude":
            body.update(claudeConfigDir=os.path.expanduser(r["config_dir"]), fresh=True)
        r["tab"] = call(port, "/api/projects/%s/tabs" % (r.get("project") or conf["nano_project"]), {k: v for k, v in body.items() if v})["id"]
        print("seat %s = tab %s" % (name, r["tab"]))
        if engine == "claude":      # open its session, so that status has something to look at before its first message
            call(port, "/api/projects/%s/tabs/%s/claude-session" % (r.get("project") or conf["nano_project"], r["tab"]), {})
    tmp = path + ".new"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(conf, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.chmod(tmp, os.stat(path).st_mode & 0o777)
    os.replace(tmp, path)
    os.environ["RESCUE_CONFIG"] = path
    first_duty(rescue_conf.load(), a.duty)


if __name__ == "__main__":
    main()
