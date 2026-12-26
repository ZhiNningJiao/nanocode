#!/usr/bin/env bash
# revive.sh [--dry-run] — rescue the agent on duty where it is. Same as "takeover.sh REVIVE".
#
# It moves no pointer itself. When the agent cannot be woken it hands over to "takeover.sh … --force", which frees it, gives it a new session,
# or as a last resort switches to an automatic seat, and which only counts a spoken answer as success.
#   asked by the owner (RESCUE_RELAY=1 or RESCUE_OWNER=1): the agent must really say something, a fresh session file is not enough
#   run by a timer: careful — an agent that is working is left alone, and the same fault is reported once every two hours
# Exit codes: 0 fine or woken / 10 switched to another seat / 1 failed (the owner has been told).
set -uo pipefail
HERE=$(cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")" && pwd)
conf=$(python3 "$HERE/rescue_conf.py" --sh) || { echo "[revive] FATAL: 配置读不了" >&2; exit 1; }
eval "$conf"
LIVENESS="$HERE/liveness.py"; WAKE_SEC_SH="$HERE/wake.sh"; STANDDOWN_SH="$HERE/standdown.sh"; TAKEOVER_SH="$HERE/takeover.sh"
AUDIT="$WORK/switch_audit.log"; LOCKFILE="$WORK/.takeover.lock"
FAILSIG="$WORK/FAILSIG_secretary_revive_inplace"
REVIVE_BACKOFF="${REVIVE_BACKOFF:-0,15,30,60,120}"           # looks at the port, seconds apart: a stall often passes
REVIVE_FRESH_SEC="${REVIVE_FRESH_SEC:-300}"                  # session file younger than this = working
REVIVE_CTX_TOKENS="${REVIVE_CTX_TOKENS:-200000}"             # compact first when the context is larger
REVIVE_VERIFY_WAIT="${REVIVE_VERIFY_WAIT:-300}"; REVIVE_VERIFY_POLL="${REVIVE_VERIFY_POLL:-15}"
REVIVE_COMPACT_TIMEOUT="${REVIVE_COMPACT_TIMEOUT:-900}"
SAID="$WORK/.secretary_rescue_said"                          # tab the last delivered failure message was about
ESC_LOG="$WORK/.revive_escalate_last.log"; HOT_MARK="$WORK/.rescue_hot_restart"
umask 077

DRY_RUN=0
for a in "$@"; do case "$a" in --dry-run) DRY_RUN=1 ;; --help|-h) sed -n '2,10p' "$HERE/revive.sh"; exit 0 ;; *) echo "[revive] unknown argument: $a" >&2; exit 64 ;; esac; done
[ "$DRY_RUN" = 1 ] && REVIVE_SKIP_NOTIFY=1
REVIVE_SKIP_NOTIFY="${REVIVE_SKIP_NOTIFY:-0}"
THROTTLE_DRY=0; { [ "$DRY_RUN" = 1 ] || [ "$REVIVE_SKIP_NOTIFY" = 1 ]; } && THROTTLE_DRY=1   # a drill must not count as "already reported"

ts() { date '+%F %T'; }
log() { printf '[%s] [revive] %s\n' "$(ts)" "$*"; }
RELAY=0; [ "${RESCUE_RELAY:-0}" = 1 ] && [ "$DRY_RUN" = 0 ] && RELAY=1
OWNER=$RELAY; [ "${RESCUE_OWNER:-0}" = 1 ] && [ "$DRY_RUN" = 0 ] && OWNER=1
[ "$OWNER" = 1 ] && REVIVE_BACKOFF="0,5,10"
SAY=""; SAYF=""; LOOK_STATE=""
prog() { [ "$RELAY" = 1 ] && printf '【进度】%s\n' "$*"; return 0; }
audit() { [ "$DRY_RUN" = 1 ] && { log "（演习）审计行（不落盘）: $*"; return 0; }; printf '%s %s pid=%s\n' "$(ts)" "$*" "$$" >> "$AUDIT"; }
src_var_file() { bash -c 'set +u; . "$1" 2>/dev/null; v="$2"; printf "%s" "${!v:-}"' bash "$1" "$2" 2>/dev/null; }
field() { python3 -c 'import json,sys; v = json.load(sys.stdin).get(sys.argv[1]); print("" if v is None else v)' "$1" 2>/dev/null; }

# ───────── what a site file may redefine ─────────
what_now() { echo "你现在可以：回「强制接管 $EX」点一个席位（换哪个都行），或回「$RESTART_SAY」。"; }
port_ok() { curl -fsS -m 5 -o /dev/null "http://127.0.0.1:$1/api/sessions" 2>/dev/null; }
port_heal() { return 2; }          # the port does not answer: repair what is below the service. 0 = it is back; die_loud when that is hopeless; else 2
io_stall_words() { echo "当值 $TEAM($TAB) 的会话进程全部卡在网络盘上，换席也会一样卡，所以不换席。先把那个盘修好。"; }
wake_text() { echo "【原地救·叫醒】你（$TEAM@$TAB）停了约 $1 分钟没动。席位没换，还是你当值。先读 $HANDOVER_DOC 看做到哪了，然后接着干，别重开新的事。"; }
revive_throttle() {                # $1 = fault. AT_ACTION=FIRST|SUPPRESS, AT_PREFIX, AT_NOTE
  local f="$WORK/.rescue_incident"; AT_ACTION=FIRST; AT_PREFIX=""; AT_NOTE="同一件事两小时一条"
  if [ -e "$f" ] && [ $(( $(date +%s) - $(stat -c %Y "$f") )) -lt 7200 ]; then AT_ACTION=SUPPRESS; elif [ "$THROTTLE_DRY" = 0 ]; then echo "$1" > "$f"; fi
}
revive_resolved() {                # rc 0 = there was an open fault, now closed; AT_SUMMARY says which
  AT_SUMMARY=$(cat "$WORK/.rescue_incident" 2>/dev/null) || return 1
  [ "$THROTTLE_DRY" = 1 ] || rm -f -- "$WORK/.rescue_incident"
}
auth_dead() {                      # rc 0 = the session file $1 ends in nothing but login errors. --since-offset N | --since-last-user: only look there
  python3 - "$@" <<'PY'
import json, re, sys
path, how = sys.argv[1], sys.argv[2:]
BAD = re.compile(r"401|403|authenticat|OAuth|log ?in|token.{0,40}(?:expired|revoked)", re.I)
got = []
with open(path, "rb") as f:
    if how[:1] == ["--since-offset"]: f.seek(int(how[1]))
    for ln in f:
        try: o = json.loads(ln)
        except ValueError: continue
        if not isinstance(o, dict): continue
        if how == ["--since-last-user"] and o.get("type") == "user": got = []
        if o.get("type") == "assistant": got.append(o.get("isApiErrorMessage") is True and bool(BAD.search(json.dumps(o))))
if not how: got = got[-3:] if len(got) >= 3 else []
sys.exit(0 if got and all(got) else 1)
PY
}
# ───────── end of site functions ─────────
if [ -n "$RC_SITE" ]; then . "$RC_SITE" || { echo "[revive] FATAL: 站点文件读不了 $RC_SITE" >&2; exit 1; }; fi
[ "$DRY_RUN" = 1 ] || mkdir -p "$WORK"

on_exit() {
  local rc=$?
  [ -n "$SAYF" ] && rm -f -- "$SAYF"
  [ "$RELAY" = 1 ] || return 0
  [ -n "$SAY" ] || { [ "$rc" = 0 ] && SAY="看过了，秘书 ${TEAM:-?} 不用救。" || SAY="没救成（退出码 $rc）。$(what_now)"; }
  printf '【结果】%s\n' "$(tr '\n' ' ' <<<"$SAY")"
}
trap on_exit EXIT
send_feishu() {
  local out
  if [ "$DRY_RUN" = 1 ]; then log "（演习）消息文本（不真发）："; printf '%s\n' "$1"; return 0; fi
  if [ "$REVIVE_SKIP_NOTIFY" = 1 ]; then log "REVIVE_SKIP_NOTIFY=1：不发。文本：$1"; return 0; fi
  if [ "$RELAY" = 1 ]; then log "这句由上家对主人说，自己不发：$1"; return 0; fi
  if [ -z "$FEISHU_CHAT" ] || ! command -v "$LARK_CLI" >/dev/null 2>&1; then log "WARN: 没配聊天，或找不到 $LARK_CLI，没发：$1"; return 1; fi
  out=$("$LARK_CLI" im +messages-send --chat-id "$FEISHU_CHAT" --as bot --format json --text "$1" 2>&1) || true
  if grep -qE '"ok"[[:space:]]*:[[:space:]]*true' <<<"$out"; then log "消息已送达"; else log "WARN: 消息没送达：$(tr '\n' ' ' <<<"$out" | cut -c1-200)"; return 1; fi
}
report() {   # $1 = fault (throttle key), $2 = text. Always kept in $FAILSIG
  revive_throttle "revive:$1"; log "频控：$AT_NOTE"
  if [ "$AT_ACTION" = SUPPRESS ] && [ "$THROTTLE_DRY" = 0 ] && [ -n "${TAB:-}" ] && [ "$(cat "$SAID" 2>/dev/null)" != "$TAB" ]; then
    log "频控要压，但主人还没听说过 $TAB 这一场 → 照发"; AT_ACTION=FIRST; AT_PREFIX=""
  fi
  if [ "$AT_ACTION" = SUPPRESS ]; then
    [ "$DRY_RUN" = 1 ] || printf '%s (飞书已压下·同一故障) %s\n' "$(ts)" "$2" >> "$FAILSIG"
    log "（飞书已压下·同一故障）本该发的文本：$2"; return 0
  fi
  [ "$DRY_RUN" = 1 ] || printf '%s %s\n' "$(ts)" "$AT_PREFIX$2" >> "$FAILSIG"
  if send_feishu "$AT_PREFIX$2"; then [ "$THROTTLE_DRY" = 1 ] || printf '%s\n' "${TAB:-?}" > "$SAID"
  else rm -f -- "$SAID"; printf '%s ALERT_TEXT_UNSENT: %s\n' "$(ts)" "$2" >> "$FAILSIG"; fi
}
recovered() {   # $1 = text: sent when a fault was open
  revive_resolved || return 1
  log "频控：在飞故障已恢复（$AT_SUMMARY）"
  send_feishu "【秘书救援】$1（此前的故障：$AT_SUMMARY）" || true
}
die_loud() {   # $1 = short cause, $2 = what happened, $3 = the same for the owner, complete
  audit "revive FAILED $1 tab=${TAB:-?} dry=$DRY_RUN"
  SAY="${3:-$2 $(what_now)}"
  report "$1" "【秘书原地救·失败】$SAY"
  log "FATAL: $2"; exit 1
}
fail_streak() {   # how often in a row rescuing this tab has failed, counted from the audit log
  tail -n 2000 "$AUDIT" 2>/dev/null | python3 -c '
import sys
pat, tab, n = "from=%s(%s)" % tuple(sys.argv[1:3]), "tab=" + sys.argv[2], 0
for ln in reversed(sys.stdin.read().splitlines()):
    if "revive ESCALATE_FAILED" in ln and pat in ln: n += 1
    elif ("revive ESCALATE_OK" in ln and pat in ln) or (("revive OK " in ln or "revive NOOP" in ln) and (tab + " " in ln or ln.endswith(tab))): break
print(n)' "$TEAM" "$TAB"
}
escalate() {   # $1 = cause; $2 = AUTO (this one is lost, switch) | REVIVE (free this one first, switch only if that fails)
  local why="$1" to="${2:-AUTO}" rc now_tab n text
  log "⑧ 原地救不回（$why）→ 交给 takeover $to --force（等它真回一句话才算成）"
  audit "revive ESCALATE reason=$why from=$TEAM($TAB) dry=$DRY_RUN"
  if [ "$DRY_RUN" = 1 ]; then TAKEOVER_SKIP_NOTIFY=1 bash "$TAKEOVER_SH" "$to" --force --dry-run; log "⑧ （演习）takeover rc=$?"; exit 10; fi
  SAYF=$(mktemp "${TMPDIR:-/tmp}/revive_say.XXXXXX")
  RESCUE_OWNER=$OWNER RESCUE_AUTO=$((1 - OWNER)) TAKEOVER_SAY_FILE="$SAYF" ALERT_INCIDENT_CHAIN=1 bash "$TAKEOVER_SH" "$to" --force 2>&1 | tee "$ESC_LOG"; rc=${PIPESTATUS[0]}
  SAY=$(cat "$SAYF" 2>/dev/null)
  if [ "$rc" = 0 ]; then
    rm -f -- "$SAID"
    now_tab=$(field tab < "$DUTY_JSON")
    if [ "$to" = REVIVE ] && [ "$now_tab" = "$TAB" ]; then
      audit "revive OK team=$TEAM tab=$TAB reason=$why (解开了，没换席)"
      rm -f -- "${FAILSIG:?}"
      [ "$LOOK_STATE" = idle ] && SAY="$TEAM 没卡住，刚才闲着。叫它说了一句，它马上就回了，直接跟它说话就行。"
      SAY="${SAY:-$TEAM 刚才卡住，已经救回来了，没换人。}"
      recovered "$SAY" || send_feishu "【秘书救援】$SAY"
      exit 0
    fi
    audit "revive ESCALATE_OK reason=$why from=$TEAM($TAB)"
    [ "$OWNER" = 1 ] || SAY="原来的秘书 $TEAM 卡住了，${SAY:-已经自动换好新秘书。}"
    recovered "$SAY" || send_feishu "【秘书救援】$SAY"
    exit 10
  fi
  audit "revive ESCALATE_FAILED reason=$why rc=$rc from=$TEAM($TAB)"
  n=$(fail_streak)
  if [ "${n:-0}" -ge 2 ]; then
    text="【秘书告警】秘书 $TEAM 卡住了，自动救了 ${n} 次都没成，现在没人当班。${SAY:-原因：$(grep -E 'AUTO_NO_|FATAL|REFUSED' "$ESC_LOG" 2>/dev/null | tail -1 | cut -c1-600)。$(what_now)}"
    audit "revive ESCALATE_STREAK_ALARM n=$n rc=$rc from=$TEAM($TAB)"
    log "⑧ 同一个标签连败 ${n} 次 → 告诉主人"
    SEND_NOW=0 bash "$WAKE_SEC_SH" "$text" </dev/null >/dev/null 2>&1 || log "WARN: 叫醒当值的也没成"
    report escalate_streak "$text"
  fi
  die_loud "escalate_rc$rc" "秘书 $TEAM 卡住了，叫不醒，自动换人也没换成。" "$( [ -z "$SAY" ] || { [ "$OWNER" = 1 ] || printf '秘书 %s 卡住了。' "$TEAM"; printf '%s' "$SAY"; } )"
}
owner_anyway() {   # asked by the owner: broken records do not stop us; the forced takeover goes by duty.env and rewrites them all
  [ "$OWNER" = 1 ] || return 0
  TEAM=$(src_var_file "$ENVF" SECRETARY_TEAM); TAB=$(src_var_file "$ENVF" WAKE_TAB); log "当值记录有毛病（$1），主人亲口叫的 → 接着救"
  escalate "$1" REVIVE
}
live() { timeout 170 python3 "$LIVENESS" --port "$DPORT" --tab "$TAB" --cfg "$CFG" "$@" 2>/dev/null; }

log "===== 原地救当值秘书 dry=$DRY_RUN ====="
# ① who is on duty; duty.env and duty-status.json must agree
[ -r "$DUTY_JSON" ] || { owner_anyway duty_unreadable; die_loud duty_unreadable "读不到 $DUTY_JSON，不知道该救谁。先人工确认当值席位。"; }
{ read -r TEAM; read -r TAB; read -r DPORT; read -r CFG; } < <(python3 -c 'import json,sys
d = json.load(open(sys.argv[1]))
for k in ("team", "tab", "port", "config_dir"): print(d.get(k) or "-")' "$DUTY_JSON" 2>/dev/null)
[ -n "${CFG:-}" ] || { owner_anyway duty_bad_json; TEAM="" TAB=""; die_loud duty_bad_json "$DUTY_JSON 不是合法 JSON，不知道该救谁。"; }
IS_AGENT=0
case "${S_ENGINE[$TEAM]:-claude}" in claude) ;; *) IS_AGENT=1; CFG="${S_HOME[$TEAM]:--}" ;; esac
for v in "$TEAM" "$TAB" "$DPORT" "$CFG"; do
  [ "$v" != - ] || { owner_anyway duty_field_missing; die_loud duty_field_missing "$DUTY_JSON 缺 team/tab/port/config_dir 之一（读到 team=$TEAM tab=$TAB port=$DPORT cfg=$CFG）。"; }
done
E_TEAM=$(src_var_file "$ENVF" SECRETARY_TEAM); E_TAB=$(src_var_file "$ENVF" WAKE_TAB)
if [ "$E_TAB" != "$TAB" ] || [ "$E_TEAM" != "$TEAM" ]; then
  owner_anyway pointer_drift
  die_loud pointer_drift "两份当值记录对不上（$DUTY_JSON 说 $TEAM/$TAB，$ENVF 说 $E_TEAM/$E_TAB），不猜该救哪个。先跑 takeover --verify 看哪处不对。"
fi
log "① 当值：$TEAM tab=$TAB port=$DPORT cfg=$CFG"
audit "revive START team=$TEAM tab=$TAB port=$DPORT dry=$DRY_RUN"
if [ "$OWNER" = 0 ] && [ -e "$LOCKFILE" ] && ! flock -n "$LOCKFILE" true 2>/dev/null; then
  log "exit: 接管的锁被占着（交接在飞），不抢"; audit "revive SKIP (takeover lock held) tab=$TAB"; exit 0
fi

# ② the port. Every seat lives behind it, so switching does not help when it is down
up=0; waited=0; healed=0
for s in ${REVIVE_BACKOFF//,/ }; do
  if [ "$DRY_RUN" = 1 ]; then [ "$s" = 0 ] || log "② （演习）本应等 ${s}s 再试"; else sleep "$s"; fi
  waited=$((waited + s))
  if port_ok "$DPORT"; then up=1; log "② 端口 $DPORT 通（累计等待 ${waited}s）"; break; fi
  log "② 端口 $DPORT 不通，累计等待 ${waited}s"
  [ "$healed" = 0 ] || continue
  healed=1; port_heal "$DPORT" && { up=1; break; }
done
if [ "$up" = 0 ] && [ "$DRY_RUN" = 0 ] && [ -r "$HOT" ] && { [ "$OWNER" = 1 ] || [ ! -e "$HOT_MARK" ] || [ $(( $(date +%s) - $(stat -c %Y "$HOT_MARK") )) -ge 1800 ]; }; then
  prog "会话服务没反应，自动重启它（大约两分钟）"; ts > "$HOT_MARK"
  RESCUE_QUIET=1 timeout 300 bash "$HOT" --no-fallback --tab-wait=60 </dev/null 2>&1 | sed 's/^/  [热重启] /'
  audit "revive HOT_RESTART rc=${PIPESTATUS[0]} port=$DPORT tab=$TAB"
  port_ok "$DPORT" && up=1 && log "② 热重启后端口 $DPORT 通了"
fi
[ "$up" = 1 ] || die_loud port_down "会话服务（端口 $DPORT）等了 ${waited}s 仍不通，当值 $TEAM($TAB) 叫不醒。席位都在这个端口后面，换谁都一样，所以没换。" \
  "会话服务起不来，自动重启过也没好。现在当值还是 $TEAM，它说不了话，换谁都一样。你现在可以：回「$RESTART_SAY」，两分钟后再回「救秘书」。"

# ③ asked by the owner: if it is really working say so, otherwise do not stop before somebody has spoken
prog "看看秘书 $TEAM 是真忙还是卡住了"
if [ "$OWNER" = 1 ]; then
  LOOK_WHY=""; LOOK_SAID=""
  { IFS= read -r LOOK_STATE; IFS= read -r LOOK_WHY; IFS= read -r LOOK_SAID; } < <(live --owner-look | python3 -c 'import json,sys
r = json.load(sys.stdin); a = r["said_age"]
ago = "" if a is None else "%d 秒前" % a if a < 120 else "%d 分钟前" % (a // 60) if a < 7200 else "%d 小时前" % (a // 3600)
print(r["state"]); print(r["why"]); print("最后一句是「%s」（%s）" % (r["said"], ago) if r["said"] else "这一轮还没说过话")' 2>/dev/null)
  log "③ 主人亲口叫救 → ${LOOK_STATE:-没看出来}：$LOOK_WHY；$LOOK_SAID"
  if [ "$LOOK_STATE" = working ]; then
    audit "revive NOOP (owner asked, working: $LOOK_WHY) team=$TEAM tab=$TAB"
    SAY="$TEAM 活着，$LOOK_SAID。它$LOOK_WHY，没打断它，你的话它忙完这一段就回。等不及就回「强制接管 $EX」换一个。"
    recovered "$SAY"; exit 0
  fi
  escalate "owner_${LOOK_STATE:-unseen}" REVIVE
fi

# ④ run by a timer: is it alive?
fast=20; case "${FAILSAFE_EVIDENCE:-}" in B-z) fast=5 ;; esac
LV=$(live --recheck-sec "$fast" $([ "$DRY_RUN" = 1 ] || echo --ensure --project "$PROJ" --ensure-wait 120))
VERDICT=$(field verdict <<<"$LV"); SID=$(field sid <<<"$LV"); JSONL=$(field jsonl <<<"$LV")
log "④ 判活: ${LV:-（无输出）}"
if grep -q '"ensure"' <<<"$LV" && [ -n "$SID" ]; then audit "revive HEADLESS_REATTACH tab=$TAB sid=$SID"; fi
[ -n "$SID" ] || escalate no_live_session
noop() { audit "revive NOOP ($1) team=$TEAM tab=$TAB"; SAY="$2"; recovered "$SAY"; exit 0; }
case "$VERDICT" in
  ZOMBIE) escalate zombie_busy_no_proc REVIVE ;;
  IO_STALL) die_loud io_stall "$(io_stall_words)" ;;
  ALIVE) [ "$IS_AGENT" = 1 ] && [ "${FAILSAFE_EVIDENCE:-}" != A-silent ] && noop "agent seat alive" "秘书 $TEAM 好好的，正在干活，不用救。直接跟它说话就行。" ;;
esac
[ "$IS_AGENT" = 0 ] || escalate "agent_${VERDICT:-unseen}" REVIVE   # it compacts by itself; the steps below are for Claude sessions
[ -n "$JSONL" ] || escalate jsonl_missing
j_mtime=$(stat -c %Y "$JSONL"); j_size=$(stat -c %s "$JSONL"); j_age=$(( $(date +%s) - j_mtime ))
log "④ jsonl=$JSONL age=${j_age}s size=${j_size}B"
if [ "$j_age" -lt "$REVIVE_FRESH_SEC" ]; then
  dead=""   # a logged-out session writes an error for every message, so its file is always fresh
  case "${FAILSAFE_EVIDENCE:-}" in B-a|"B-a′") dead=$(auth_dead "$JSONL" --since-last-user 2>&1) && dead="登录失效 $dead" || dead="" ;; esac
  [ -n "$dead" ] || { dead=$(auth_dead "$JSONL" 2>&1) && dead="登录失效 $dead" || dead=""; }
  [ -n "$dead" ] || { log "④ 会话文件 ${j_age} 秒前刚写过 → 秘书其实在干活，什么都不做"; noop "secretary alive, jsonl age=${j_age}s" "秘书 $TEAM 好好的，${j_age} 秒前还在干活，不用救。直接跟它说话就行。"; }
  log "④ 会话文件是新的，但最近回复全是认证失败（$dead）→ 接着救"
fi

# ⑤ a full context first gets compacted
CTX=$(python3 - "$JSONL" <<'PY'
import json, sys
last = -1
for ln in open(sys.argv[1], errors="replace"):
    if '"usage"' in ln:
        try: d = json.loads(ln); u = (d.get("message") or {}).get("usage") or d.get("usage")
        except (ValueError, AttributeError): continue
        if isinstance(u, dict) and u.get("input_tokens") is not None:
            last = sum(int(u.get(k) or 0) for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
print(last)
PY
)
squeezed="SKIPPED(ctx=$CTX<$REVIVE_CTX_TOKENS)"
if [ "$CTX" -ge "$REVIVE_CTX_TOKENS" ] 2>/dev/null; then
  if [ "$DRY_RUN" = 1 ]; then squeezed="DRYRUN(would compact ctx=$CTX)"
  elif [ -r "$STANDDOWN_SH" ]; then
    IDLE_WAIT_MAX=300 BOUNDARY_WAIT=480 timeout "$REVIVE_COMPACT_TIMEOUT" bash "$STANDDOWN_SH" "$DPORT" "$TAB"; squeezed="ran rc=$?"
  else squeezed="SKIPPED(compact script missing)"; fi
fi
log "⑤ 上下文约 ${CTX} token：$squeezed"
audit "revive COMPACT $squeezed team=$TEAM tab=$TAB"

# ⑥ wake it, ⑦ wait for a real reply
stall=$((j_age / 60)); text=$(wake_text "$stall")
if [ "$DRY_RUN" = 1 ]; then
  log "⑥ （演习）本应注入：$text"; log "⑦ （演习）${REVIVE_VERIFY_WAIT}s 内没真回话就交给 takeover AUTO --force"; log "===== 演习结束：零改动 ====="
  audit "revive DRYRUN_DONE team=$TEAM tab=$TAB"; exit 0
fi
prog "叫醒 $TEAM，等它动起来"
rc=0; NANO_PORT="$DPORT" NANO_MATCH="$TAB" SEND_NOW=1 bash "$WAKE_SEC_SH" "$text" </dev/null || rc=$?
audit "revive WAKE rc=$rc team=$TEAM tab=$TAB stall=${stall}min"
[ "$rc" = 0 ] || escalate "wake_rc$rc"
reply_since() {   # → ok it said something / err only API errors / none
  python3 - "$1" "$2" <<'PY'
import json, sys
r = "none"
with open(sys.argv[1], "rb") as f:
    f.seek(int(sys.argv[2]))
    for l in f:
        try: o = json.loads(l)
        except ValueError: continue
        if not isinstance(o, dict) or o.get("type") != "assistant": continue
        if o.get("isApiErrorMessage") is True: r = "err"
        elif (o.get("message") or {}).get("model") != "<synthetic>": r = "ok"; break
print(r)
PY
}
waited=0
while [ "$waited" -lt "$REVIVE_VERIFY_WAIT" ]; do
  sleep "$REVIVE_VERIFY_POLL"; waited=$((waited + REVIVE_VERIFY_POLL))
  size=$(stat -c %s "$JSONL" 2>/dev/null || echo 0)
  [ "$size" -gt "$j_size" ] || continue
  auth_dead "$JSONL" --since-offset "$j_size" >/dev/null 2>&1 && { log "⑦ 新增回复全是认证失败"; escalate auth_dead; }
  case "$(reply_since "$JSONL" "$j_size")" in
    ok) ;; err) log "⑦ 它回的只有接口报错 → 不算救活"; escalate api_error ;; *) continue ;;
  esac
  audit "revive OK team=$TEAM tab=$TAB stall=${stall}min t=${waited}s bytes=$j_size->$size compact=$squeezed"
  rm -f -- "${FAILSIG:?}" "${SAID:?}"
  SAY="秘书 $TEAM 停了约 ${stall} 分钟，已经叫醒了，还是它当值。直接跟它说话就行。"
  log "⑦ REVIVED：${waited}s 内会话文件 $j_size->$size 字节"
  recovered "$SAY" || send_feishu "【秘书救援】$SAY"
  exit 0
done
log "⑦ ${REVIVE_VERIFY_WAIT}s 内它没回话"
escalate "verify_timeout_${REVIVE_VERIFY_WAIT}s"
