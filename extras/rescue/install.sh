#!/usr/bin/env bash
# install.sh — copy the rescue kit out of the repository into a directory of its own, and optionally run it as two user services.
#   install.sh [--dest DIR] [--config FILE] [--no-services]     install, or update an earlier installation
#   install.sh [--dest DIR] [--no-services] --check             change nothing; say what differs, what the config lacks, what is not running
#   install.sh [--dest DIR] --undo                              put back exactly what was there before the last install
# DIR defaults to ~/.local/share/nanocode-rescue. Your rescue.json lives in DIR and is only replaced when you pass --config.
# Nothing is restarted except the kit's own two services; nanocode and your agents are not touched.
set -euo pipefail
SRC=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
DEST="$HOME/.local/share/nanocode-rescue"; CONF=""; SERVICES=1; DO=install
die() { echo "install.sh: $*" >&2; exit 1; }
while [ $# -gt 0 ]; do
  case "$1" in
    --dest) DEST="${2:?--dest needs a directory}"; shift ;;
    --config) CONF="${2:?--config needs a file}"; shift ;;
    --no-services) SERVICES=0 ;;
    --check) DO=check ;;
    --undo) DO=undo ;;
    -h|--help) sed -n '2,7p' "$0"; exit 0 ;;
    *) die "unknown argument $1" ;;
  esac
  shift
done
case "$DEST" in /*) ;; *) DEST="$PWD/$DEST" ;; esac
DEST=$(realpath -m "$DEST")
[ "$DEST" != "$SRC" ] || die "--dest must not be the repository directory"
BAK="$DEST/.before"
UNITS="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
WATCH=nanocode-rescue-watch.service; WEB=nanocode-rescue-web.service
FILES="takeover.sh revive.sh standdown.sh wake.sh restart-nanocode.sh liveness.py rescue_conf.py rescuectl.py rescue_feishu.py rescue_watch.py rescue_words.py setup_seats.py
  words/zh.json words/en.json web/rescue_web.mjs web/page.html web/serve.mjs web/token-auth.mjs"
from() { case "$1" in web/token-auth.mjs) echo "$SRC/../../server/token-auth.js" ;; *) echo "$SRC/$1" ;; esac; }
ctl() { systemctl --user "$@"; }
wanted() { # which services this configuration can run
  python3 -B - "$DEST" <<'P'
import sys
sys.path.insert(0, sys.argv[1])
import rescue_conf
c = rescue_conf.load()
if c["chat_id"]: print("nanocode-rescue-watch.service")
if c["nano_store"]: print("nanocode-rescue-web.service")
P
}
unit() { # $1 = name, $2 = description, $3 = command
  printf '[Unit]\nDescription=%s\nAfter=network-online.target\n\n[Service]\nExecStart=%s\nEnvironment="PATH=%s"\nEnvironment="RESCUE_CONFIG=%s/rescue.json"\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n' \
    "$2" "$3" "$PATH" "$DEST" > "$UNITS/$1"
}
export RESCUE_CONFIG="$DEST/rescue.json"

if [ "$DO" = check ]; then
  bad=0
  for f in $FILES; do cmp -s "$(from "$f")" "$DEST/$f" || { echo "differs or missing: $DEST/$f"; bad=1; }; done
  [ "$bad" = 1 ] || echo "files: same as the repository"
  if [ -r "$DEST/rescue_conf.py" ] && [ -r "$RESCUE_CONFIG" ]; then
    python3 -B "$DEST/rescue_conf.py" --check || bad=1
    if [ "$SERVICES" = 1 ]; then
      for u in $(wanted); do s=$(ctl is-active "$u" 2>/dev/null || true); echo "$u: ${s:-unknown}"; [ "$s" = active ] || bad=1; done
    fi
  else
    echo "missing: $RESCUE_CONFIG"; bad=1
  fi
  exit "$bad"
fi

if pgrep -u "$(id -u)" -f "bash $DEST/(takeover|revive)\.sh" >/dev/null 2>&1; then die "a rescue is running right now, try again when it is done"; fi

if [ "$DO" = undo ]; then
  [ -f "$BAK/list" ] || die "nothing to undo: $BAK/list does not exist"
  while read -r had u; do
    if [ "$had" = 1 ]; then cp -p "$BAK/files/$u" "$UNITS/$u"
    else ctl disable --now "$u" 2>/dev/null || true; rm -f -- "${UNITS:?}/${u:?}"; fi
  done < "$BAK/units"
  cp -p "$RESCUE_CONFIG" "$BAK/rescue.json.last" 2>/dev/null || true
  while read -r had f; do
    if [ "$had" = 1 ]; then cp -p "$BAK/files/$f" "$DEST/$f.new" && mv -f "$DEST/$f.new" "$DEST/$f"
    else rm -f -- "${DEST:?}/${f:?}"; fi
  done < "$BAK/list"
  if [ -s "$BAK/units" ]; then
    ctl daemon-reload
    while read -r had u; do [ "$had" = 0 ] || ctl restart "$u"; done < "$BAK/units"
  fi
  t="$DEST/.undone.$(date +%s)"; mv -T -- "$BAK" "$t"
  echo "undone. State and logs are kept; the config you had until now is $t/rescue.json.last"
  exit 0
fi

for c in python3 curl flock pgrep; do command -v "$c" >/dev/null || die "$c is not installed"; done
for f in $FILES; do [ -r "$(from "$f")" ] || die "the repository is incomplete: $(from "$f")"; done
[ -z "$CONF" ] || python3 -c 'import json,sys; json.load(open(sys.argv[1], encoding="utf-8"))' "$CONF" || die "$CONF is not valid JSON"
[ -n "$CONF" ] || [ -r "$RESCUE_CONFIG" ] || die "no configuration yet: copy rescue.example.json, fill it in, then pass --config FILE"
same=1; for f in $FILES; do cmp -s "$(from "$f")" "$DEST/$f" || same=0; done
[ -z "$CONF" ] || cmp -s "$CONF" "$RESCUE_CONFIG" || same=0
mkdir -p "$DEST/words" "$DEST/web"
put() { cp "$1" "$2.new" && chmod "$3" "$2.new" && mv -f "$2.new" "$2"; }   # in one step, so that a running script never sees half a file
if [ "$same" = 1 ]; then echo "files are already up to date"
else
  [ ! -e "$BAK" ] || mv -T -- "$BAK" "$DEST/.older.$(date +%s)"
  mkdir -p "$BAK/files/words" "$BAK/files/web"; : > "$BAK/units"
  keep() { if [ -e "$2" ]; then cp -p "$2" "$BAK/files/$1"; echo "1 $1"; else echo "0 $1"; fi; }
  { for f in $FILES; do keep "$f" "$DEST/$f"; done; [ -z "$CONF" ] || keep rescue.json "$RESCUE_CONFIG"; } > "$BAK/list"
  for f in $FILES; do case "$f" in *.sh|rescuectl.py|setup_seats.py) m=755 ;; *) m=644 ;; esac; put "$(from "$f")" "$DEST/$f" "$m"; done
  [ -z "$CONF" ] || put "$CONF" "$RESCUE_CONFIG" 600
  echo "installed into $DEST"
fi
if [ "$SERVICES" = 1 ]; then
  mkdir -p "$UNITS"
  for u in $(wanted); do
    if ! grep -q " $u\$" "$BAK/units"; then
      if [ -e "$UNITS/$u" ]; then cp -p "$UNITS/$u" "$BAK/files/$u"; echo "1 $u"; else echo "0 $u"; fi >> "$BAK/units"
    fi
    case "$u" in
      "$WATCH") unit "$u" "nanocode rescue: listens for the fixed words in chat" "$(command -v python3) -B $DEST/rescue_watch.py" ;;
      "$WEB") node=$(command -v node) || die "node is not on PATH, the web page needs it"
              unit "$u" "nanocode rescue: web page" "$node $DEST/web/serve.mjs" ;;
    esac
    ctl daemon-reload; ctl enable "$u" 2>/dev/null || true; ctl restart "$u"; echo "started $u"
  done
fi
python3 -B "$DEST/rescue_conf.py" --check || echo "→ fix the lines above in $RESCUE_CONFIG; it is read again on every use"
