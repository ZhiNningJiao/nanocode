#!/usr/bin/env bash
# restart-nanocode.sh [--no-fallback] [--tab-wait=SEC] — restart the nanocode service and bring the on-duty session back.
# --no-fallback: the caller talks to the agent itself afterwards. Without it the agent is told to carry on, because the restart cut off its turn.
# Exit codes: 0 healthy and the session is back / 2 healthy, session not back / 1 the service does not come up / 3 nothing done.
# To use your own script instead, set "hot_restart" in the config; it must keep these exit codes.
set -uo pipefail
TAB_WAIT=60; WAKE=1
for a in "$@"; do case "$a" in --no-fallback) WAKE=0 ;; --tab-wait=*) TAB_WAIT=${a#*=} ;; *) echo "unknown argument: $a" >&2; exit 3 ;; esac; done
HERE=$(cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")" && pwd)
conf=$(python3 "$HERE/rescue_conf.py" --sh) || exit 3
eval "$conf"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
[ -n "$NANO_UNIT" ] || { echo "nano_unit is not set" >&2; exit 3; }
grep -qF "/$NANO_UNIT" /proc/self/cgroup && { echo "I run inside $NANO_UNIT and would be killed by its restart" >&2; exit 3; }
mkdir -p "$WORK"; exec 8>"$WORK/.restart.lock"; flock -n 8 || { echo "another restart is running" >&2; exit 3; }
up() { curl -fsS -m 3 -o /dev/null "http://127.0.0.1:$PORT/api/sessions" 2>/dev/null; }
ok=0
for try in 1 2; do
  echo "$(date '+%T') restart $NANO_UNIT (try $try)"
  systemctl --user restart "$NANO_UNIT" || continue
  for i in $(seq 1 45); do up && { sleep 5; up && systemctl --user is-active --quiet "$NANO_UNIT" && ok=1; break; }; sleep 2; done
  [ "$ok" = 1 ] && break
done
[ "$ok" = 1 ] || { echo "$NANO_UNIT does not come up" >&2; exit 1; }
tab=$(bash -c '. "$1" 2>/dev/null; printf %s "${WAKE_TAB:-}"' _ "$ENVF"); cfg=$(bash -c '. "$1" 2>/dev/null; printf %s "${SECRETARY_CONFIG_DIR:-}"' _ "$ENVF")
[ -n "$tab" ] || { echo "nobody is on duty yet"; exit 0; }
out=$(timeout $((TAB_WAIT + 60)) python3 "$HERE/liveness.py" --port "$PORT" --tab "$tab" --cfg "${cfg:-/nonexistent}" --ensure --project "$PROJ" --ensure-wait "$TAB_WAIT" --recheck-sec 0)
echo "$out"
python3 -c 'import json,sys; sys.exit(0 if json.loads(sys.argv[1])["sid"] else 2)' "$out" || exit 2
[ "$WAKE" = 0 ] || NANO_MATCH="$tab" bash "$HERE/wake.sh" "【会话服务重启过】你手上的那一轮被打断了。先回一个「在」，再接着干没做完的事。" || echo "the wake-up message was not delivered"
