#!/usr/bin/env bash
# standdown.sh PORT TAB [FILE] — after a switch: wait until the old session is idle, compact it, check that it really compacted, then send it the
# stand-down order in FILE. Without FILE it only compacts. takeover.sh starts it detached; revive.sh uses the two-argument form.
# The order is sent even when compacting fails: an old agent that keeps working next to the new one is worse than a long context.
set -u
OLD_PORT="${1:?usage: standdown.sh PORT TAB [FILE]}"; OLD_TAB="${2:?usage: standdown.sh PORT TAB [FILE]}"; STANDDOWN_FILE="${3:-}"
HERE=$(cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")" && pwd)
conf=$(python3 "$HERE/rescue_conf.py" --sh) || exit 1
eval "$conf"
LIVENESS="$HERE/liveness.py"; WAKE_SEC_SH="$HERE/wake.sh"; AUDIT="$WORK/switch_audit.log"
LOG="$WORK/takeover_compact_verify.log"
FAILSIG="$WORK/FAILSIG_takeover_compact_$OLD_TAB"
IDLE_WAIT_MAX="${IDLE_WAIT_MAX:-1800}"   # its last turn may take long
IDLE_STABLE="${IDLE_STABLE:-2}"          # idle this many looks in a row, so that we do not land between two queued turns
IDLE_POLL="${IDLE_POLL:-20}"
BOUNDARY_WAIT="${BOUNDARY_WAIT:-480}"    # compacting takes three to four minutes
BOUNDARY_POLL="${BOUNDARY_POLL:-15}"
ATTEMPTS="${ATTEMPTS:-2}"
POST_COMPACT_IDLE_WAIT="${POST_COMPACT_IDLE_WAIT:-120}"
standdown_skip() { :; }   # a site file may print a reason why compacting cannot work for tab $1
if [ -n "$RC_SITE" ]; then . "$RC_SITE" || exit 1; fi

ts() { date '+%F %T'; }
log() { echo "[$(ts)] [$OLD_TAB] $*" >> "$LOG"; }
audit() { echo "$(ts) $* pid=$$" >> "$AUDIT"; }
look() {   # → verdict fields of the old tab: $1 = busy | sid | jsonl. No answer = empty
  timeout 60 python3 "$LIVENESS" --port "$OLD_PORT" --tab "$OLD_TAB" --cfg "$OLD_CFG" --recheck-sec 0 2>/dev/null | python3 -c 'import json,sys
v = json.load(sys.stdin).get(sys.argv[1]); print("" if v is None else v)' "$1" 2>/dev/null
}
OLD_CFG=/nonexistent; IS_AGENT=0
for t in ${SEATS[@]+"${SEATS[@]}"}; do
  [ "${S_TAB[$t]}" = "$OLD_TAB" ] || continue
  OLD_CFG="${S_CFG[$t]:-/nonexistent}"; [ "${S_ENGINE[$t]}" = claude ] || IS_AGENT=1
done

patch_duty() {   # $1 = true|false. Only while duty-status.json still names the agent we were started for
  [ -n "${STANDDOWN_NEW_TAB:-}" ] || return 0
  python3 - "$DUTY_JSON" "${STANDDOWN_NEW_TEAM:-}" "$STANDDOWN_NEW_TAB" "$OLD_TAB" "$1" <<'PY' >> "$LOG" 2>&1
import json, os, sys, time
path, team, tab, oldtab, sent = sys.argv[1:6]
try: d = json.load(open(path))
except (OSError, ValueError) as e: sys.exit("  duty 回填跳过：读不出 %s (%s)" % (path, e))
if d.get("tab") != tab or (team and d.get("team") != team): sys.exit("  duty 回填跳过：现在当值的是 %s(%s)" % (d.get("team"), d.get("tab")))
d["stand_down_sent"] = sent == "true"
d["notes"] = (d.get("notes") or []) + ["stand-down %s old=%s @%s" % ("已注入" if sent == "true" else "注入失败", oldtab, time.strftime("%F %T"))]
with open(path + ".sdtmp", "w") as f: f.write(json.dumps(d, ensure_ascii=False, indent=2, sort_keys=True) + "\n")
os.replace(path + ".sdtmp", path)
print("  duty 回填 OK: stand_down_sent=%s" % sent)
PY
}
finish() {   # $1 = exit code, $2 = how compacting went. The only way out: always send the order first
  local waited=0 sent=false busy mine
  if [ -n "$STANDDOWN_FILE" ] && [ ! -r "$STANDDOWN_FILE" ]; then
    log "stand-down WARN: 卸任令文件不可读（$STANDDOWN_FILE）"; audit "stand_down->$OLD_TAB(${STANDDOWN_OLD_TEAM:-?}) sent=false (standdown file unreadable) compact=$2"; patch_duty false
  elif [ -n "$STANDDOWN_FILE" ]; then
    while [ "$waited" -lt "$POST_COMPACT_IDLE_WAIT" ]; do
      busy=$(look busy); [ "$busy" = True ] || break
      sleep 10; waited=$((waited + 10))
    done
    # Two switches in a row leave two of us with the same file: whoever takes it sends it. A new takeover may also have withdrawn it.
    mine="$STANDDOWN_FILE.$$"
    if ! mv -- "$STANDDOWN_FILE" "$mine" 2>/dev/null || [ ! -s "$mine" ]; then log "stand-down: 卸任令已经有人发了，或者作废了，不再发"; rm -f -- "$mine"; exit "$1"; fi
    log "stand-down: compact=$2 → 注入卸任令（SEND_NOW=1；等空闲 ${waited}s）"
    NANO_PORT="$OLD_PORT" NANO_MATCH="$OLD_TAB" SEND_NOW=1 bash "$WAKE_SEC_SH" "$(cat "$mine")" </dev/null >> "$LOG" 2>&1 && sent=true
    audit "stand_down->$OLD_TAB(${STANDDOWN_OLD_TEAM:-?}) sent=$sent by compact-verify compact=$2"
    patch_duty "$sent"
    if [ "$sent" = true ]; then log "stand-down OK: 卸任令已注入旧标签"; rm -f -- "$mine"
    else mv -- "$mine" "$STANDDOWN_FILE"; log "stand-down WARN: 没注入成，文件留着：$STANDDOWN_FILE"; fi
  fi
  exit "$1"
}
[ "$IS_AGENT" = 0 ] || { log "SKIP: 不是 Claude 席，自己会压缩"; finish 0 "SKIP(自己会压)"; }
why=$(standdown_skip "$OLD_TAB")
[ -z "$why" ] || { log "SKIP: $why"; audit "compact SKIP old=$OLD_TAB ($why)"; finish 0 "SKIP($why)"; }
SID=$(look sid)
[ -n "$SID" ] || { log "SKIP: 没有活会话"; audit "compact SKIP old=$OLD_TAB (session not found)"; finish 0 "SKIP(session not found)"; }
JSONL=$(look jsonl)
[ -n "$JSONL" ] || { log "FAILED: 找不到 $SID 的会话文件"; audit "compact FAILED old=$OLD_TAB (jsonl missing sid=$SID)"; echo "$(ts) 压缩 $OLD_TAB 失败：找不到会话文件 $SID" > "$FAILSIG"; finish 1 "FAILED(jsonl missing)"; }
log "start: sid=$SID jsonl=$JSONL standdown=${STANDDOWN_FILE:-<none>}"

wait_idle() {
  local waited=0 stable=0
  while [ "$waited" -lt "$IDLE_WAIT_MAX" ]; do
    if [ "$(look busy)" = False ]; then stable=$((stable + 1)); [ "$stable" -ge "$IDLE_STABLE" ] && return 0; else stable=0; fi
    sleep "$IDLE_POLL"; waited=$((waited + IDLE_POLL))
  done
  return 1
}
boundaries() { local n; n=$(grep -c '"compact_boundary"' "$JSONL" 2>/dev/null); echo "${n:-0}"; }
for attempt in $(seq 1 "$ATTEMPTS"); do
  wait_idle || { log "attempt $attempt: 等空闲超时"; continue; }
  before=$(boundaries)
  log "attempt $attempt: 空闲了，注入 /compact（已有 $before 次压缩）"
  NANO_PORT="$OLD_PORT" NANO_MATCH="$OLD_TAB" SEND_NOW=0 bash "$WAKE_SEC_SH" "/compact" </dev/null >> "$LOG" 2>&1 || { log "attempt $attempt: 注入失败"; continue; }
  waited=0
  while [ "$waited" -lt "$BOUNDARY_WAIT" ]; do
    sleep "$BOUNDARY_POLL"; waited=$((waited + BOUNDARY_POLL)); after=$(boundaries)
    [ "$after" -gt "$before" ] || continue
    log "VERIFIED: $before -> $after（${waited}s）"
    audit "compact VERIFIED old=$OLD_TAB sid=$SID boundaries=$before->$after t=${waited}s attempt=$attempt"
    rm -f -- "${FAILSIG:?}"
    finish 0 "VERIFIED(boundaries=$before->$after)"
  done
  log "attempt $attempt: ${BOUNDARY_WAIT}s 内没压成"
done
audit "compact FAILED old=$OLD_TAB sid=$SID"
echo "$(ts) 压缩 $OLD_TAB 失败：$ATTEMPTS 次都没压成（见 $LOG）。等它空下来再跑：standdown.sh $OLD_PORT $OLD_TAB" > "$FAILSIG"
finish 1 "FAILED(no boundary after $ATTEMPTS attempts)"
