#!/usr/bin/env bash
# takeover.sh — hand the on-duty role from one agent seat to another, and only call it done once the new one has really answered.
#
#   takeover.sh <SEAT> [--force]     switch to this seat. --force: free it if it is stuck, open a new session if that fails, and fall back
#                                    to another automatic seat if it still cannot speak
#   takeover.sh AUTO  [--force]      pick an automatic seat ("auto": true in the config)
#   takeover.sh REVIVE [--force]     rescue the seat on duty where it is; switch only if that fails
#   takeover.sh <SEAT> --try         make a seat say one sentence; nothing is switched
#   takeover.sh <SEAT> --unstick     free a stuck tab that is not on duty
#   takeover.sh --verify             do all pointers agree? exit 0 yes / 3 no
#   --dry-run                        print what would happen, change nothing
#
# Order: check the seat → tell the old agent to stop → write duty.env → restart whatever reads it → write duty-status.json → give the new agent
# its order and wait until the order shows up in its session file. Any failure before that last step puts everything back.
# Exit codes: 0 done / 1 not done, put back / 3 refused or drift / 4 AUTO found nobody / 5 could not put everything back.
#
# Everything local comes from the config file (rescue_conf.py). A "site" file named there may redefine the site_* functions below.
# Called with RESCUE_RELAY=1 it prints 【进度】… lines and one final 【结果】… line for the caller to pass on, and sends no chat message itself.
set -uo pipefail
HERE=$(cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")" && pwd)
conf=$(python3 "$HERE/rescue_conf.py" --sh) || { echo "[takeover] FATAL: 配置读不了" >&2; exit 1; }
eval "$conf"
SELF=$(realpath "$0")
LIVENESS="$HERE/liveness.py"; WAKE_SEC_SH="$HERE/wake.sh"; REVIVE_SH="$HERE/revive.sh"; STANDDOWN_SH="$HERE/standdown.sh"
AUDIT="$WORK/switch_audit.log"; HISTORY_LOG="$WORK/takeover_history.log"
CHAIN="takeover.sh revive.sh"      # scripts that count as "a rescue is already running"
VICTIM_RE=""                       # units this script must not live in; empty = nanocode + bridge + restart_units
LOCKFILE="$WORK/.takeover.lock"
umask 077

DRY_RUN=0; VERIFY=0; UNSTICK=0; TRY=0
FORCE="${TAKEOVER_FORCE_CHILD:-0}"
TEAM=""; TAB=""; CFG=""; TTYPE=""; SESSION=""; SEC_MODEL=""; SEC_EFFORT=""; SEAT_KIND=""
OWNER_NAMED=0; AUTO_REASON=""; NOTES_JSON="[]"; STAND_DOWN_SENT=false; HOST_WHY=""
OLD_TEAM=""; OLD_TAB=""; OLD_PORT=""; OLD_TABTYPE=""
declare -a DONE_STEPS=() bad=()
declare -A PROOF

log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*"; }
RELAY=0; [ "${RESCUE_RELAY:-0}" = 1 ] && RELAY=1
RESULT_SAY=""; OWNER_TOLD=0; SOFT_NOTES=""; SOFT_FOLLOW=0
prog() { [ "$RELAY" = 1 ] && [ "$DRY_RUN" = 0 ] && printf '【进度】%s\n' "$*"; return 0; }
quiet_owner() { [ "$RELAY" = 1 ] || [ -n "${TAKEOVER_SAY_FILE:-}" ]; }   # somebody above speaks for us
now_duty_words() { echo "现在当值的还是 $(src_var SECRETARY_TEAM)"; }
hint_words() { echo "可以回「强制接管 $EX」这样点一个席位，或回「$RESTART_SAY」。"; }
on_exit() {
  local rc=$?
  [ "$DRY_RUN" = 1 ] || [ "$VERIFY" = 1 ] && return
  [ -n "$RESULT_SAY" ] || { [ "$rc" = 0 ] && RESULT_SAY="做完了，$(now_duty_words)。" || RESULT_SAY="没换成（退出码 $rc），$(now_duty_words)。$(hint_words)"; }
  if [ -n "${TAKEOVER_SAY_FILE:-}" ]; then printf '%s\n' "$RESULT_SAY" > "$TAKEOVER_SAY_FILE"
  elif [ "$RELAY" = 1 ]; then printf '【结果】%s\n' "$(tr '\n' ' ' <<<"$RESULT_SAY")"
  elif [ "$OWNER_TOLD" = 0 ]; then send_alert "【秘书接管】$RESULT_SAY" "$WORK/FAILSIG_secretary_takeover_unsent"; fi
}
trap on_exit EXIT
ROLLBACK_ARMED=0; IN_ROLLBACK=0; ROLLBACK_NOTICE=""
die() {
  printf '[takeover] FATAL: %s\n' "$*" >&2
  if [ -z "$RESULT_SAY" ]; then
    RESULT_SAY="$(sed -E 's/^(预检|步骤)[①-⑨][a-z]?(失败|暂不能判|回验失败)?[:：]?//; s/（零改动）//g; s/——拒绝接管$//' <<<"$*" | tr '\n' ' ' | cut -c1-400)"
    [ -n "${TAKEOVER_SAY_FILE:-}" ] || RESULT_SAY="没换成：$RESULT_SAY。$(now_duty_words)。$(hint_words)"
  fi
  if [ "$ROLLBACK_ARMED" = 1 ] && [ "$IN_ROLLBACK" = 0 ]; then
    local rrc=0
    takeover_rollback "$*" || rrc=$?
    [ -n "$ROLLBACK_NOTICE" ] && rollback_notice "$rrc"
    print_done
    [ "$rrc" = 0 ] && exit 1
    exit 5
  fi
  print_done; exit 1
}
step_done() { DONE_STEPS+=("$1"); }
print_done() { [ "${#DONE_STEPS[@]}" = 0 ] || log "已完成步骤: ${DONE_STEPS[*]}"; log "未完成步骤被中断（见上方 FATAL）。"; }

src_var_file() { bash -c 'set +u; . "$1" 2>/dev/null; v="$2"; printf "%s" "${!v:-}"' bash "$1" "$2" 2>/dev/null; }
src_var() { src_var_file "$ENVF" "$@"; }
add_note() { NOTES_JSON=$(python3 -c 'import json,sys; a=json.loads(sys.argv[1]); a.append(sys.argv[2]); print(json.dumps(a,ensure_ascii=False))' "$NOTES_JSON" "$1"); }
nc_token() {
  [ -n "$NC_TOKEN_FILE" ] && python3 -c 'import json,sys
t=json.load(open(sys.argv[1])).get("settings",{}).get("nanocode_auth_token")
print(t if isinstance(t,str) and t and t.isprintable() and t.strip()==t else "",end="")' "$NC_TOKEN_FILE" 2>/dev/null
}
nc_curl() {   # the token goes through a file descriptor, never onto a command line
  if [ -n "${NC_TOKEN:-}" ]; then curl -H @<(printf 'X-Nanocode-Token: %s\n' "$NC_TOKEN") "$@"; else curl "$@"; fi
}

# ───────── what a site file may redefine ─────────
on_host() { bash -s; }                                 # run a script (stdin) on the machine where nanocode and the followers live
host_label() { hostname; }
liveness() { timeout "${HOST_TIMEOUT:-90}" python3 "$LIVENESS" --port "$PORT" "$@" </dev/null 2>/dev/null | tail -1; }
sessions_json() { nc_curl -s -m 6 "http://127.0.0.1:${PORT}/api/sessions"; }
tabs_json() { nc_curl -s -m 6 "http://127.0.0.1:${PORT}/api/projects/$PROJ/tabs" 2>/dev/null; }
model_words() { echo "${S_LABEL[$TEAM]:-$1}"; }
site_begin() { HOST_WHY="本机"; }                       # work out where things run; rc≠0 = refuse to touch anything
site_check() { :; }                                    # look at the followers before starting; may die
site_describe() { [ "${#RESTART_UNITS[@]}" = 0 ] || log "[跟着换的] ${RESTART_UNITS[*]}：$(systemctl --user is-active "${RESTART_UNITS[@]}" 2>/dev/null | tr '\n' ' ')"; }
site_plan() { [ "${#RESTART_UNITS[@]}" = 0 ] || log "  ③ 重启 ${RESTART_UNITS[*]}，等它们起来"; }
site_switch() {                                        # point everything else at the new seat (duty.env is already written); die on failure
  local u i
  UNITS_RESTARTED=0
  for u in ${RESTART_UNITS[@]+"${RESTART_UNITS[@]}"}; do
    log "步骤③: 重启 $u"; prog "重启 $u，让它跟着新秘书"
    UNITS_RESTARTED=1
    systemctl --user restart "$u" || die "步骤③失败：$u 重启不了"
    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do sleep 2; systemctl --user is-active --quiet "$u" && break; done
  done
}
site_proof() {                                         # fill PROOF[name]=OK | OK(warn:…) | BROKEN(…)
  local u
  for u in ${RESTART_UNITS[@]+"${RESTART_UNITS[@]}"}; do
    if systemctl --user is-active --quiet "$u"; then PROOF[$u]=OK
    elif [ "$FORCE" = 1 ]; then PROOF[$u]="OK(warn:没起来)"; SOFT_NOTES+="$u 没起来，要自己看一眼。"
    else PROOF[$u]="BROKEN(没起来)"; fi
  done
}
site_undo() {                                          # put the followers back (duty.env is already the old one); append problems to bad
  [ "${UNITS_RESTARTED:-0}" = 1 ] || return 0
  systemctl --user restart "${RESTART_UNITS[@]}" || bad+=("重启 ${RESTART_UNITS[*]} 没成")
}
site_skip_undo() { UNITS_RESTARTED=0; }                # another forced takeover is waiting and will restart them right away
site_refresh() { [ "${#RESTART_UNITS[@]}" = 0 ] || systemctl --user restart "${RESTART_UNITS[@]}"; }
site_verify_rows() { :; }                              # extra --verify rows; set drift=1 when something disagrees. $1=seat $2=tab
site_login_check() { SEAT_AUTH="OK(以它真回过话为准)"; }  # rc 0 fine / 1 login dead / 2 cannot tell; $1 = tabs JSON
site_usage() { :; }                                    # lines "SEAT <5h %> <7d %>", used to order fallbacks
site_auto_pick() {                                     # AUTO without --force: set TEAM (or NONE) and AUTO_REASON
  local t x ready; local -a a=()
  for t in ${AUTO_SEATS[@]+"${AUTO_SEATS[@]}"}; do x=$(seat_of "$t") && [ "$t" != "$(src_var SECRETARY_TEAM)" ] && a+=(--seat "$x"); done
  [ "${#a[@]}" -gt 0 ] || { TEAM=NONE; AUTO_REASON="没有登记别的$AUTO_NAME"; return 0; }
  ready=$(liveness --recheck-sec 3 "${a[@]}")
  TEAM=NONE; AUTO_REASON=""
  for t in $(force_order ""); do
    x=$(seat_of "$t") || continue
    [ "$t" != "$(src_var SECRETARY_TEAM)" ] || continue
    if python3 -c 'import json,sys; sys.exit(0 if json.loads(sys.argv[1])[sys.argv[2]]["ok"] else 1)' "$ready" "${x%%:*}" 2>/dev/null; then
      TEAM=$t; AUTO_REASON="能接班的里面排第一"; return 0
    fi
    AUTO_REASON+="$t：$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])[sys.argv[2]]["why"])' "$ready" "${x%%:*}" 2>/dev/null)；"
  done
}
site_seat_fix() { :; }                                 # last word on a seat after resolve_seat
site_duty_extra() { echo '{}'; }                       # extra fields for duty-status.json
site_followup() { :; }                                 # after a successful switch
throttle_alert() { AT_ACTION=SEND; AT_PREFIX=""; AT_NOTE="不限"; }  # $1 = kind; AT_ACTION=SUPPRESS keeps an automatic alert from repeating

standdown_text() {
  cat <<EOF
【交接·卸任令】（救援脚本自动发的，不是主人说的）你（${OLD_TEAM:-?}@${OLD_TAB}）已卸任，新任秘书为 ${TEAM}@${TAB}。立即且只执行一次：
1. 停止对外发消息，不再汇报；
2. 撤掉你在本会话里排的全部定时唤醒、监视任务和 cron；
3. 把在做的事、已经产出的文件和没做完的事写进 ${HANDOVER_DOC}，供新任接续；
4. 做完就安静，不要自己恢复当值。
EOF
}
takeon_text() {
  if [ "${TAKEOVER_DRILL:-0}" = back ]; then
    echo "【交接演练·结束】（交接单号 ${ORDER_ID}）演练完了，当值已经换回你（${TEAM}@${TAB}），说一句「在」，接着干手上的事。"
    return
  fi
  if [ "${TAKEOVER_DRILL:-0}" = 1 ]; then
    echo "【交接演练·只读】（交接单号 ${ORDER_ID}）这是演练，不是真上任：你（${TEAM}@${TAB}）现在算当值，一两分钟后就换走。只用一句大白话说你是谁、什么型号、收到了，说完就停。不读文档、不发消息、不改任何文件。"
    return
  fi
  cat <<EOF
【交接·上任令】（救援脚本自动发的，不是主人说的；交接单号 ${ORDER_ID}）你（${TEAM}@${TAB}）现在接任当值（前任 ${OLD_TEAM:-?}@${OLD_TAB}）。按顺序做：
0. 先核这道令还算不算数：${ENVF} 的 WAKE_TAB 和 ${DUTY_JSON} 的 tab 都是 ${TAB} 才算数；有一个不是 = 交接没成、已退回，这道令作废，什么都别做；
1. 读 ${HANDOVER_DOC}，那是前任留下的交接；
2. 用一两句大白话告诉主人你到岗了，眼下最要紧的是什么；
3. 接着干没做完的事，并把 ${HANDOVER_DOC} 更新到最新。
EOF
  [ -z "$OLD_STUCK_SINCE" ] || echo "4. 前任从 ${OLD_STUCK_SINCE} 起就卡住没动，主人这之后说的话没人回过：翻一遍聊天记录，按先后一条条回，别漏。"
}
probe_text() {   # $1 = id. What a seat is told when we only want to know whether it can speak
  if [ "${TAKEOVER_DRILL:-0}" = back ]; then
    echo "【演练结束·$1】刚才演练把当值换出去一两分钟，现在换回来，还是你（$TEAM）当值。先回一个「在」，再接着干你手上的事。"
  elif [ "$TRY" = 1 ] || [ "${TAKEOVER_DRILL:-0}" = 1 ]; then
    echo "【试话·$1】这是演练，只看你能不能说话。用一句大白话说你是谁（席位 $TEAM，什么型号），说完就停：不读文件、不动手、不发消息。前面要是排着别的消息，也都不要处理。"
  elif [ "$TAB" = "$OLD_TAB" ]; then
    echo "【叫醒·$1】你（$TEAM）刚才卡住了，现在解开了，还是你当值。先说一句话，让我知道你活着。然后：前面排着的消息是卡住期间主人发来的，一条条办、一条条回。"
  else
    echo "【接管前试话·$1】确认你（$TEAM）能不能说话。只回一个「在」字，别的都不要做：不发消息、不接着干以前的活。前面要是排着旧消息，都是你卡住期间积下的，已经过时，不要处理。"
  fi
}
last_resort_words() { local t; for t in ${SEATS[@]+"${SEATS[@]}"}; do [ -z "${S_GATED[$t]}" ] || { echo "回「强制接管 $t」用$OWNER_ONLY_NAME顶上。"; return; }; done; echo "上电脑看一眼。"; }
not_taken_text() { echo "【秘书接管没成】主人要换秘书，没换成，当值仍是你（${OLD_TEAM:-?}）。刚才要是把你叫停了，接着干手上的事，并回主人的话。"; }

send_alert() {   # $1 = text, $2 = file that keeps it when it could not be sent
  local msg="$1" keep="${2:-}" out
  if [ "$DRY_RUN" = 1 ]; then log "【演习】（dry-run，不发）全文如下："; printf '%s\n' "$msg"; return 0; fi
  if [ "${TAKEOVER_SKIP_NOTIFY:-0}" = 1 ]; then log "TAKEOVER_SKIP_NOTIFY=1，不发：$msg"; return 0; fi
  if quiet_owner; then log "这句由上家对主人说，自己不发：$msg"; return 0; fi
  if [ "$OWNER_NAMED" = 1 ]; then log "主人点名要的，结果一定发，不走频控"
  else
    throttle_alert "takeover:$(basename "${keep:-alert}")"; log "频控：$AT_NOTE"
    if [ "$AT_ACTION" = SUPPRESS ]; then
      log "（已压下·同一故障）本该发的文本：$msg"
      [ -n "$keep" ] && printf '%s (已压下·同一故障) %s\n' "$(date '+%F %T')" "$msg" >> "$keep"
      return 0
    fi
    msg="${AT_PREFIX}$msg"
  fi
  if [ -n "$FEISHU_CHAT" ] && command -v "$LARK_CLI" >/dev/null 2>&1; then
    out=$("$LARK_CLI" im +messages-send --chat-id "$FEISHU_CHAT" --as bot --format json --text "$msg" 2>&1) || true
    if grep -qE '"ok"[[:space:]]*:[[:space:]]*true' <<<"$out"; then log "消息已送达"; OWNER_TOLD=1; return 0; fi
    log "WARN: 消息没送达：$(tr '\n' ' ' <<<"$out" | cut -c1-200)"
  else log "没配聊天，或找不到 $LARK_CLI，只写日志：$msg"; fi
  [ -z "$keep" ] || printf '%s ALERT_TEXT_UNSENT: %s\n' "$(date '+%F %T')" "$msg" >> "$keep"
  return 1
}
# ───────── end of site functions ─────────
if [ -n "$RC_SITE" ]; then . "$RC_SITE" || { echo "[takeover] FATAL: 站点文件读不了 $RC_SITE" >&2; exit 1; }; fi
NC_TOKEN=$(nc_token) || NC_TOKEN=""
PREEMPT_MARK="$LOCKFILE.preempt"
mkdir -p "$WORK" "${LOCKFILE%/*}" "$(dirname "$ENVF")" "$(dirname "$DUTY_JSON")"
ORDER_WAIT="${TAKEOVER_ORDER_WAIT:-$([ "$FORCE" = 1 ] && echo 90 || echo 180)}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"

ARGS=()
for a in "$@"; do
  case "$a" in
    --dry-run) DRY_RUN=1 ;; --verify) VERIFY=1 ;; --force) FORCE=1 ;; --unstick) UNSTICK=1 ;; --try) TRY=1 ;;
    --help|-h) DRY_RUN=1; sed -n '2,20p' "$HERE/takeover.sh"; exit 0 ;;
    *) ARGS+=("$a") ;;
  esac
done
TEAM="${ARGS[0]:-}"
case "$TEAM" in ""|AUTO|REVIVE) [ "$FORCE" = 1 ] && OWNER_NAMED=1 ;; *) OWNER_NAMED=1 ;; esac

# Restarting the unit we live in would kill us half way, so move to a unit of our own first.
escape_victim_unit() {
  local victim unit out w rc n re="$VICTIM_RE"
  [ "${TAKEOVER_ESCAPED:-0}" = 1 ] && return 0
  [ -n "$re" ] || re=$(printf '%s\n' "$NANO_UNIT" "$BRIDGE_UNIT" ${RESTART_UNITS[@]+"${RESTART_UNITS[@]}"} | grep . | sed 's/[.]/\\./g' | paste -sd'|')
  victim=$(grep -oE "$re" "${TAKEOVER_CGROUP_FILE:-/proc/self/cgroup}" 2>/dev/null | head -1)
  [ -n "$victim" ] || return 0
  unit="nanocode-takeover-$(date +%H%M%S)-$$"; out="$WORK/takeover_unit_runs/$unit.log"
  mkdir -p "${out%/*}" && : > "$out" || die "建不了 $out，没法搬出 $victim，什么都没动"
  log "本进程在 $victim 里，它一重启我就跟着被杀 → 搬到独立单元 $unit（输出 $out）"
  local -a envs=()
  while IFS= read -r n; do envs+=("--setenv=$n"); done < <(compgen -e | grep -E "^(HOME|PATH|LANG|LC_ALL|TMPDIR)$|^(TAKEOVER|RESCUE|PROBE|REVIVE|SECRETARY)_|_TAB$|${SITE_ENV_RE:-^$}")
  TAKEOVER_ESCAPED=1 TAKEOVER_ESCAPED_FROM=$$ systemd-run --user --collect --quiet --wait -p KillMode=process --unit="$unit" --setenv=TAKEOVER_ESCAPED --setenv=TAKEOVER_ESCAPED_FROM \
    -p StandardOutput=append:"$out" -p StandardError=append:"$out" "${envs[@]}" /bin/bash "$SELF" "$@" </dev/null & w=$!
  tail -n +1 -f --pid="$w" "$out" 2>/dev/null
  rc=0; wait "$w" || rc=$?
  [ -s "$out" ] || die "搬到独立单元没成（systemd-run rc=$rc），什么都没动"
  trap - EXIT; exit "$rc"
}
if [ "$DRY_RUN" = 0 ] && [ "$VERIFY" = 0 ]; then escape_victim_unit "$@"; fi

cmd_verify() {
  local e_team e_tab e_port d_team d_tab drift=0 row='  %-14s | %-30s | %-36s | %s\n'
  e_team=$(src_var SECRETARY_TEAM); e_tab=$(src_var WAKE_TAB); e_port=$(src_var WAKE_PORT)
  printf '[takeover][verify] 指向一致性自检（以 %s 为准；只看不修，不一致 exit=3）\n' "$ENVF"
  if [ -z "$e_team" ] || [ -z "$e_tab" ] || [ -z "$e_port" ]; then
    printf "$row" env "TEAM/TAB/PORT 齐全" "TEAM=${e_team:-空} TAB=${e_tab:-空} PORT=${e_port:-空}" DRIFT; drift=1
  else printf "$row" env "（基准）" "TEAM=$e_team TAB=$e_tab PORT=$e_port" OK; fi
  site_verify_rows "$e_team" "$e_tab"
  { read -r d_team; read -r d_tab; } < <(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("team","")); print(d.get("tab",""))' "$DUTY_JSON" 2>/dev/null)
  if [ "${d_team:-}" = "$e_team" ] && [ "${d_tab:-}" = "$e_tab" ]; then printf "$row" duty "team=$e_team tab=$e_tab" "team=$d_team tab=$d_tab" OK
  else printf "$row" duty "team=$e_team tab=$e_tab" "team=${d_team:-读不到} tab=${d_tab:-读不到}" DRIFT; drift=1; fi
  if [ "$drift" = 0 ]; then echo "VERIFY_OK 处处一致 -> ${e_team}(${e_tab}:${e_port})"; exit 0; fi
  echo "VERIFY_DRIFT 有对不上的（见表）"; exit 3
}
[ "$VERIFY" = 1 ] && cmd_verify

if [ "$TEAM" = REVIVE ] && [ "$FORCE" = 0 ]; then
  [ -r "$REVIVE_SH" ] || die "没有 $REVIVE_SH"
  trap - EXIT
  exec bash "$REVIVE_SH" $([ "$DRY_RUN" = 1 ] && echo --dry-run)
fi

# ───────── seats ─────────
# auto = may be picked by itself; owner = only when the owner names it; agent = not Claude (codex …), also only when named
resolve_seat() {
  local e
  TAB=""; CFG=""; SEC_MODEL=""; SEC_EFFORT=""; SEAT_KIND=""
  [ -n "${S_ENGINE[$TEAM]:-}" ] || {
    [ "${TEAM_LOOKS_AGENT:-0}" = 1 ] && die "$TEAM 还没有登记（席位表里没有这一行）"
    die "没有这个席位：$TEAM（登记了的：${SEATS[*]-一个都没有}）"; }
  e="${S_ENGINE[$TEAM]}"; TAB="${S_TAB[$TEAM]}"; SEC_MODEL="${S_MODEL[$TEAM]}"; SEC_EFFORT="${S_EFFORT[$TEAM]}"
  case "$e" in
    claude) TTYPE=claude; CFG="${S_CFG[$TEAM]}"; SEAT_KIND=plain; [ -z "${S_GATED[$TEAM]}" ] || SEAT_KIND=owner
            case " ${AUTO_SEATS[*]-} " in *" $TEAM "*) SEAT_KIND=auto ;; esac ;;
    codex)  TTYPE=codex; SEAT_KIND=agent ;;
    *) die "$TEAM 的位置留好了，但 $e 现在只能读、不能写文件和发消息，还当不了值" ;;
  esac
  site_seat_fix
  [ -n "$TAB" ] || die "$TEAM 登记了，但没有标签"
}
owner_only_gate() {
  resolve_seat
  [ "$SEAT_KIND" = owner ] || return 0
  if [ "${SECRETARY_ALLOW_OWNER_ONLY:-0}" != 1 ]; then
    echo "[takeover] REFUSED: $TEAM 是 $OWNER_ONLY_NAME，要主人点名（SECRETARY_ALLOW_OWNER_ONLY=1）" >&2
    [ "$DRY_RUN" = 1 ] || echo "$(date '+%F %T') REFUSED OWNER_ONLY_SEAT team=$TEAM pid=$$ ppid=$PPID" >> "$AUDIT"
    RESULT_SAY="$TEAM 是 $OWNER_ONLY_NAME，要主人亲口点名才行，什么都没动。"
    exit 3
  fi
  [ "$DRY_RUN" = 1 ] || echo "$(date '+%F %T') ALLOW OWNER_ONLY_SEAT team=$TEAM pid=$$ ppid=$PPID" >> "$AUDIT"
}
seat_of() { ( TEAM=$1; RESULT_SAY=x; trap - EXIT; resolve_seat >/dev/null 2>&1; [ -n "$TAB" ] && echo "$TAB:$CFG" ); }   # seat → tab:config dir

SEAT_LIVE=""; SEAT_WHY=""; SEAT_SINCE=":0"
seat_live() {   # → SEAT_LIVE=ok|no|none(no session)|unknown, SEAT_WHY, SEAT_SINCE=session id:size of its file
  local out
  out=$(liveness "$@" --seat "$TAB:$CFG" | python3 -c 'import json,sys
s = json.load(sys.stdin)[sys.argv[1]]
v = s["verdict"]
print("unknown" if v == "API_DOWN" else "none" if v == "NO_SESSION" else "ok" if s["ok"] else "no")
print("%s:%d" % (s["sid"], s["size"]))
print(s["why"])' "$TAB" 2>/dev/null) || out=""
  { read -r SEAT_LIVE; read -r SEAT_SINCE; read -r SEAT_WHY; } <<<"$out"
  [ -n "$SEAT_LIVE" ] || { SEAT_LIVE=unknown; SEAT_SINCE=":0"; SEAT_WHY="判活程序没给出结果"; }
}
pin_model() {   # the tab must run the model this seat is registered with. $1 = tabs JSON, only for the log line
  local url="http://127.0.0.1:${PORT}/api/projects/$PROJ/tabs/$TAB/model" was resp
  was=$(python3 -c 'import json,sys
print(next(("%s/%s" % (t.get("modelOverride") or "没钉", t.get("effortOverride") or "没钉") for t in json.load(sys.stdin) if t.get("id")==sys.argv[1]),"?"))' "$TAB" <<<"$1" 2>/dev/null) || was="?"
  if [ "$DRY_RUN" = 1 ]; then log "【演习】本应把 $TAB 的模型钉成 $SEC_MODEL/$SEC_EFFORT（原来 $was）"; return 0; fi
  resp=$(nc_curl -s -m 6 -X PATCH "$url" -H 'Content-Type: application/json' -d "{\"modelOverride\":\"$SEC_MODEL\",\"effortOverride\":\"$SEC_EFFORT\"}" 2>/dev/null) || resp=""
  if grep -qF "\"$SEC_MODEL\"" <<<"$resp" && { [ -z "$SEC_EFFORT" ] || grep -qE "\"effortOverride\"[[:space:]]*:[[:space:]]*\"$SEC_EFFORT\"" <<<"$resp"; }; then
    log "$TEAM 的标签 $TAB 模型已钉成 $SEC_MODEL/$SEC_EFFORT（原来 $was）"; return 0
  fi
  [ "$FORCE" = 1 ] && { log "WARN: $TAB 钉模型没成（原来 $was，回包 ${resp:0:160}）——接着走，它真正用的模型等它说话时核"; return 0; }
  die "预检①失败：$TEAM 的标签 $TAB 模型没钉成 $SEC_MODEL/$SEC_EFFORT（原来 $was，回包: ${resp:0:200}），拒绝接管"
}

# ───────── freeing stuck tabs, looking at the old agent ─────────
unstick_seats() { local x; local -a a=(); for x in "$@"; do a+=(--unstick "$x"); done; liveness --stale --project "$PROJ" --recheck-sec 3 "${a[@]}"; }
unstick_auto_seats() {   # never the one on duty: what is queued there are the owner's words, not old ones
  local t x duty; local -a a=()
  duty=$(src_var WAKE_TAB)
  for t in ${AUTO_SEATS[@]+"${AUTO_SEATS[@]}"}; do x=$(seat_of "$t") || continue; [ "${x%%:*}" != "$duty" ] && a+=("$x"); done
  [ "${#a[@]}" = 0 ] || log "解开死标签：$(unstick_seats "${a[@]}")"
}
# A stand-down order from an earlier switch may still be waiting for its tab to go idle; it must name whoever is on duty now.
fix_pending_standdown() {
  local f t
  while IFS= read -r f; do
    t=${f##*.standdown_}; t=${t%.txt}
    if [ "$t" = "$TAB" ]; then mv -f -- "$f" "$f.void-on-duty-again-$(date +%H%M%S)" && log "上一场写给 $TEAM 的卸任令还没发，作废：它又当值了"
    elif [ "$f" != "${STANDDOWN_FILE:-}" ] && ! grep -qF "新任秘书为 ${TEAM}@${TAB}。" "$f"; then
      sed "s/新任秘书为 [A-Za-z0-9_]*@[A-Za-z0-9_-]*。/新任秘书为 ${TEAM}@${TAB}。/" "$f" > "$f.new" && mv -f -- "$f.new" "$f" && log "上一场给 $t 的卸任令还没发，里面的新任改成 $TEAM"
    fi
  done < <(find "$WORK" -maxdepth 1 -name '.standdown_*.txt' -mmin -120 2>/dev/null)
}
OLD_ALIVE=0; OLD_STUCK_SINCE=""
look_at_old() {   # OLD_STUCK_SINCE = when it last wrote anything, so that the new agent knows from where to answer
  local v="" age=""
  [ -n "$OLD_TAB" ] && [ "$OLD_TAB" != "$TAB" ] || return 0
  OLD_STUCK_SINCE="${TAKEOVER_OLD_STUCK_SINCE:-}"
  { read -r v; read -r age; } < <(liveness --tab "$OLD_TAB" --cfg "$(src_var SECRETARY_CONFIG_DIR)" --recheck-sec 2 --said \
    | python3 -c 'import json,sys; r=json.load(sys.stdin); v=r["verdict"]; a=r["jsonl_age"]
if v == "UNKNOWN" and r["busy"] and not r["procs"]: v, a = "FAKE_BUSY", r["said_age"]
print(v); print(-1 if a is None else a)' 2>/dev/null)
  case "$v" in
    ALIVE) OLD_ALIVE=1 ;;
    HUNG) OLD_ALIVE=1; OLD_STUCK_SINCE=$(date -d "-${age:-0} seconds" '+%m-%d %H:%M') ;;
    # busy, no process, yet the file was just touched: the file time proves nothing, count from its last sentence
    FAKE_BUSY) OLD_ALIVE=1; [ "${age:--1}" -lt 0 ] || OLD_STUCK_SINCE=$(date -d "-$age seconds" '+%m-%d %H:%M') ;;
    ZOMBIE) OLD_STUCK_SINCE=$(date -d "-${age:-0} seconds" '+%m-%d %H:%M') ;;
    NO_SESSION) OLD_STUCK_SINCE=$(date -r "$DUTY_JSON" '+%m-%d %H:%M' 2>/dev/null) ;;
  esac
  log "原秘书 ${OLD_TEAM:-?}($OLD_TAB)：${v:-查不清}${OLD_STUCK_SINCE:+，$OLD_STUCK_SINCE 起没动过}"
}

# ───────── forced takeover ─────────
rescue_chain_pids() {   # rescue scripts of this account that started before us; our own ancestors and children do not count. → "pid name" lines
  CHAIN="$CHAIN" python3 - "$$" "${TAKEOVER_ESCAPED_FROM:-0}" "${CHAIN_ENV:-}" "$RC_CONFIG" "$HERE" <<'PY'
import os, sys
me, src = int(sys.argv[1]), int(sys.argv[2])
want = [kv.split("=", 1) for kv in sys.argv[3].split() if "=" in kv]
def same_install(p, argv, env):   # another installation of this kit under the same account is none of our business
    if want: return all(env.get(k, "") == v for k, v in want)
    if env.get("RESCUE_CONFIG"): return os.path.realpath(env["RESCUE_CONFIG"]) == os.path.realpath(sys.argv[4])
    try: return os.path.dirname(os.path.realpath(os.path.join(os.readlink("/proc/%d/cwd" % p), argv[1]))) == sys.argv[5]
    except OSError: return False
def rd(p, f):
    try: return open("/proc/%d/%s" % (p, f), "rb").read()
    except OSError: return b""
info = {}
for d in os.listdir("/proc"):
    if d.isdigit():
        st = rd(int(d), "stat").decode("utf-8", "replace").rsplit(")", 1)
        if len(st) == 2:
            f = st[1].split(); info[int(d)] = (int(f[1]), int(f[19]), f[0])
def up(p):
    out = set()
    while p in info and p > 1 and p not in out:
        out.add(p); p = info[p][0]
    return out
mine = up(me) | (up(src) if src else set())
born = info.get(me, (0, 0, ""))[1]
RESCUE = os.environ["CHAIN"].split()
def script(p):
    argv = rd(p, "cmdline").decode("utf-8", "replace").split("\0")
    return os.path.basename(argv[1]) if len(argv) > 1 and os.path.basename(argv[0]).endswith("bash") else ""
home = {p for p in mine if script(p) in RESCUE}
for p, (pp, t, st) in sorted(info.items()):
    if p in mine or up(p) & (home | {me}) or st == "Z" or (t, p) > (born, me): continue
    try:
        if os.stat("/proc/%d" % p).st_uid != os.getuid(): continue
    except OSError: continue
    name = script(p)
    if name not in RESCUE: continue
    argv = rd(p, "cmdline").decode("utf-8", "replace").split("\0")
    if "--dry-run" in argv or "--verify" in argv: continue
    env = dict(kv.split("=", 1) for kv in rd(p, "environ").decode("utf-8", "replace").split("\0") if "=" in kv)
    if not same_install(p, argv, env): continue
    print(p, name)
PY
}
PREEMPTED=0
preempt_others() {
  local list t0 p n
  list=$(rescue_chain_pids); [ -n "$list" ] || return 0
  PREEMPTED=1; t0=$SECONDS
  prog "上一次接管还在跑，先让它停下来、退回原样"
  log "在跑的救援：$(tr '\n' ';' <<<"$list") → 让它们停"
  echo "$$" > "$PREEMPT_MARK"
  # callers first, otherwise they start another takeover as soon as this one backs out
  while read -r p n; do case "$n" in *takeover.sh) ;; *) kill -TERM "$p" 2>/dev/null ;; esac; done <<<"$list"
  while read -r p n; do case "$n" in *takeover.sh) kill -TERM "$p" 2>/dev/null ;; esac; done <<<"$list"
  while list=$(rescue_chain_pids); [ -n "$list" ] && [ $((SECONDS - t0)) -lt 100 ]; do sleep 1; done
  if [ -n "$list" ]; then
    log "WARN: 100 秒还没停：$(tr '\n' ';' <<<"$list") → 硬停（它没退回完的指针，我接下来会全部重写）"
    while read -r p n; do kill -KILL "$p" 2>/dev/null; done <<<"$list"
    sleep 1
  fi
  rm -f "${PREEMPT_MARK:?}"
  echo "$(date '+%F %T') PREEMPTED older rescue run(s) by force pid=$$ took=$((SECONDS - t0))s" >> "$AUDIT"
  log "在跑的都停了（用了 $((SECONDS - t0)) 秒）"
}
force_lock() {
  : >> "$LOCKFILE" || die "打不开锁文件 $LOCKFILE"
  exec 9>"$LOCKFILE"
  flock -w 10 9 && return 0
  # no rescue is running, so the lock leaked into some unrelated process: use a new one
  log "WARN: 没有接管在跑，锁却还占着 → 换一把新锁"
  rm -f "${LOCKFILE:?}"; exec 9>"$LOCKFILE"; flock -w 5 9 || die "锁拿不到 $LOCKFILE"
}
force_order() {   # who to try: $1 first, then the ones that look alive, with quota left; the one on duty last
  local t x live; local -a a=() m=()
  for t in ${AUTO_SEATS[@]+"${AUTO_SEATS[@]}"}; do
    x=$(seat_of "$t") || continue
    a+=(--seat "$x"); m+=("$t=${x%%:*}")
  done
  live="{}"; [ "${#a[@]}" = 0 ] || live=$(liveness --recheck-sec 1 "${a[@]}")
  LIVE="$live" USAGE="$(site_usage)" OWNER_ONLY="$(for t in ${SEATS[@]+"${SEATS[@]}"}; do [ -z "${S_GATED[$t]}" ] || echo "$t"; done)" \
    python3 - "$1" "$OLD_TEAM" ${m[@]+"${m[@]}"} <<'PY'
import json, os, sys
want, duty, seats = sys.argv[1], sys.argv[2], dict(x.split("=") for x in sys.argv[3:])
try: live = json.loads(os.environ["LIVE"])
except ValueError: live = {}
use, nan, rank = {}, float("nan"), {t: i for i, t in enumerate(seats)}
for l in os.environ["USAGE"].splitlines():
    f = l.split()
    if len(f) == 3: use[f[0]] = tuple(float(x) if x.replace(".", "", 1).isdigit() else nan for x in f[1:])
def key(t):
    p5, p7 = use.get(t, (nan, nan))
    known = p5 == p5 and p7 == p7
    return (t == duty, p5 >= 99 or p7 >= 99, not (live.get(seats[t]) or {}).get("ok"), not known, p7 if known else 0, p5 if known else 0, rank[t])
out = [want] if want else []
out += [t for t in sorted(seats, key=key) if t not in out]
if duty not in out and duty in os.environ["OWNER_ONLY"].split(): out.append(duty)
print(" ".join(out))
PY
}

say_res() { printf '%s\n%s\n' "$1" "$2" > "$FD/$TEAM.tmp"; mv -f "$FD/$TEAM.tmp" "$FD/$TEAM.res"; log "试 $TEAM（$TAB）：$1 — $2"; }
# Can this seat speak? Touches no pointer; runs in a subshell. $1 = seat, $2 = old | fresh (open a new session) → $FD/<seat>.res: ok|no, reason
probe_seat() {
  local mode="$2" id out ok why try waits="${PROBE_WAIT:-90}"
  TEAM="$1"; TAB=""
  seat_of "$TEAM" >/dev/null || { say_res no "这个席位没登记标签"; return; }
  resolve_seat >/dev/null
  prog "试 $TEAM 能不能说话"
  if [ "$TTYPE" = codex ]; then   # asking for the quota is free; do not wait for a seat that is used up or logged out
    why=$(liveness --agent-quota "$TEAM" | python3 -c 'import json,sys
q = json.load(sys.stdin); print({"near": "额度快用完了（%s）" % q["words"], "spent": q["words"], "login": q["words"]}.get(q["state"], ""))' 2>/dev/null)
    [ -z "$why" ] || { say_res no "$why"; return; }
  fi
  seat_live --recheck-sec 1
  if [ "$SEAT_LIVE" = none ]; then
    log "$TEAM 没有活会话 → 拉起：$(HOST_TIMEOUT=60 liveness --tab "$TAB" --cfg "$CFG" --ensure --project "$PROJ" --ensure-wait 30 --recheck-sec 0)"
    seat_live --recheck-sec 1
    [ "$SEAT_LIVE" != none ] || { say_res no "会话打不开"; return; }
  fi
  [ "$SEAT_LIVE" != unknown ] || { say_res no "会话服务没回应"; return; }
  pin_model "$(tabs_json)"
  for try in 1 2; do
    if [ "$mode" = fresh ]; then
      prog "$TEAM 原来的会话救不动，给它开个新会话"
      log "$TEAM 开新会话：$(liveness --reset-session "$TAB" --project "$PROJ")"
      seat_live --recheck-sec 1
    fi
    id="PR$(date +%s)-$$-$TEAM-$try"
    # this is a rescue: if it is busy, interrupt it so that it answers this first
    out=$(NANO_PORT="$PORT" NANO_MATCH="$TAB" SEND_NOW=1 bash "$WAKE_SEC_SH" "$(probe_text "$id")" </dev/null 2>&1 9>&-) || { log "$TEAM 注入报错（$(tail -1 <<<"$out" | cut -c1-160)），再看 20 秒它的会话文件"; waits=20; }
    out=$(HOST_TIMEOUT=$((waits + 60)) liveness --watch-order "$id" --tab "$TAB" --cfg "$CFG" --since "$SEAT_SINCE" --wait "$waits" --need-reply --want-model "$SEC_MODEL" --auto-unstick --project "$PROJ")
    ok=""; why=""
    { read -r ok; read -r why; } < <(python3 -c 'import json,sys
r = json.load(sys.stdin); print("ok" if r["ok"] else "no"); print(" ".join(r["why"].split()))' <<<"$out" 2>/dev/null)
    [ "$ok" = ok ] && { say_res ok "$why"; return; }
    # the words never got in → once more in a new session; they got in and nothing came back → do not wait again
    case "$why" in *整理记忆*) ;; *解不开*|*一个字没长*|*里面没有上任令*|*找不到会话文件*) [ "$mode" = old ] && { mode=fresh; [ "$waits" -le 60 ] || waits=60; continue; } ;; esac
    break
  done
  say_res no "${why:-会话服务没给出结果}"
}
force_reason() {
  case "$1" in
    *整理记忆*) echo "正在整理记忆，要两三分钟，这会儿腾不出嘴" ;;
    *额度快用完*) echo "$1" ;; *额度用光*) echo "额度用光了" ;; *登录失效*) echo "登录失效了" ;;
    *没开口*|*一个字没说*) echo "90 秒没开口" ;; *模型*) echo "模型不对" ;;
    *会话服务没*) echo "会话服务没回应" ;; *没登记*|*打不开*) echo "$1" ;; *) echo "叫不醒" ;;
  esac
}
res_why() { sed -n 2p "$FD/$1.why" 2>/dev/null || true; }
force_descendants() { python3 -c 'import os,sys
kids={}
for d in os.listdir("/proc"):
    if d.isdigit():
        try: kids.setdefault(int(open("/proc/%s/stat"%d).read().rsplit(")",1)[1].split()[1]),[]).append(int(d))
        except OSError: pass
todo=[int(sys.argv[1])]; out=[]
while todo:
    for c in kids.get(todo.pop(),[]): out.append(c); todo.append(c)
print(*[p for p in out if p != os.getpid()])' "$1"; }
FCHILD=""; FPROBES=""
stop_probes() {   # only children we started ourselves
  local p; for p in $FPROBES; do kill $(force_descendants "$p") "$p" 2>/dev/null; done
  for p in $FPROBES; do wait "$p" 2>/dev/null; done; FPROBES=""
}
force_stopped() {
  trap '' INT TERM HUP
  if [ -n "$FCHILD" ]; then
    kill -TERM "$FCHILD" 2>/dev/null
    while kill -0 "$FCHILD" 2>/dev/null; do wait "$FCHILD" 2>/dev/null || sleep 0.2; done
  fi
  stop_probes
  if [ -e "$PREEMPT_MARK" ]; then RESULT_SAY="这一次停了，换成你后来点的那次。"; OWNER_TOLD=1
  else RESULT_SAY="接管被叫停了，$(now_duty_words)。"; fi
  [ -n "${FD:-}" ] && rm -rf "${FD:?}"
  exit 1
}
probe_batch() {   # try several seats at once, the first to speak wins. $1 = old|auto, rest = seats → PICK
  local mode="$1" t n m; shift; PICK=""; FPROBES=""
  for t in "$@"; do
    m=old; [ "$mode" = auto ] && grep -qE '没开口|一个字没说' "$FD/$t.why" 2>/dev/null && m=fresh
    rm -f "${FD:?}/${t:?}.res"; probe_seat "$t" "$m" & FPROBES+=" $!"
  done
  while :; do
    n=0
    for t in "$@"; do
      [ -e "$FD/$t.res" ] || continue
      n=$((n + 1)); cp -f "$FD/$t.res" "$FD/$t.why"
      [ "$(head -1 "$FD/$t.res")" = ok ] && { PICK=$t; break 2; }
    done
    [ "$n" = "$#" ] && break
    sleep 0.5 & wait $!
  done
  stop_probes
}
force_switch() {   # really hand duty to $1
  local t="$1" rc=0 say="$FD/say" allow="${SECRETARY_ALLOW_OWNER_ONLY:-0}"
  if [ "$t" = "$OLD_TEAM" ] && bash "$SELF" --verify > "$FD/verify.log" 2>&1 9>&-; then
    log "$t 本来就当值、指针也都对 → 叫醒就行，不用换"
    RESULT_SAY="救回来了：$t 本来就当值，现在已经开口了，卡住期间排着的消息它会接着处理。"
    return 0
  fi
  rm -f "${say:?}"
  [ "$t" = "$OLD_TEAM" ] && allow=1
  TAKEOVER_FORCE_CHILD=1 TAKEOVER_LOCK_INHERITED=1 TAKEOVER_ESCAPED=1 TAKEOVER_SAY_FILE="$say" SECRETARY_ALLOW_OWNER_ONLY="$allow" bash "$SELF" "$t" --force </dev/null & FCHILD=$!
  wait "$FCHILD" || rc=$?; FCHILD=""
  RESULT_SAY=$(cat "$say" 2>/dev/null)
  [ "$rc" = 0 ]
}
may_restart() { [ ! -e "$1" ] || [ $(( $(date +%s) - $(stat -c %Y "$1") )) -ge 1800 ]; }   # by itself at most every half hour
hot_restart() { { printf 'export RESCUE_RELAY=0 RESCUE_QUIET=1\n'; printf 'bash %q --no-fallback --tab-wait=60 </dev/null\n' "$HOT"; } | HOST_TIMEOUT=300 on_host 2>&1 | sed 's/^/  [热重启] /'; return "${PIPESTATUS[1]}"; }
force_main() {
  local want="$TEAM" t0=$SECONDS order rest t rc round fails=0 whys="" restarted="" revive=0 alone mark="$WORK/.rescue_hot_restart" agent=0
  OLD_TEAM=$(src_var SECRETARY_TEAM); OLD_TAB=$(src_var WAKE_TAB)
  case "$want" in
    ""|AUTO) want="" ;;
    REVIVE) want="$OLD_TEAM"; revive=1; PROBE_WAIT=45; case "${S_ENGINE[${want:-_}]:-claude}" in claude) ;; *) PROBE_WAIT=75; agent=1 ;; esac ;;
    *) owner_only_gate ;;   # not registered, or cannot be on duty: say so now, before anything is stopped
  esac
  if [ "$DRY_RUN" = 1 ]; then
    site_begin || true
    log "[dry-run] 强制接管 ${want:-AUTO}：会先停掉在跑的救援（现在：$(rescue_chain_pids | tr '\n' ';')），再按这个顺序试谁能说话：$(force_order "$want")；谁先开口就换给谁；都不行就重启会话服务再试一轮。什么都没做。"
    log "TAKEOVER_DRYRUN_OK"; exit 0
  fi
  FD=$(mktemp -d "${TMPDIR:-/tmp}/takeover_force.XXXXXX") || die "建不了临时目录"
  trap force_stopped INT TERM HUP
  echo "$(date '+%F %T') FORCE want=${want:-AUTO} from=${OLD_TEAM:-?}($OLD_TAB) pid=$$ ppid=$PPID" >> "$AUDIT"
  prog "收到，强制接管 ${want:-（自动挑一个）}"
  log "===== 强制接管 ${want:-AUTO}（当值 ${OLD_TEAM:-?}($OLD_TAB)）====="
  preempt_others
  force_lock
  OLD_TEAM=$(src_var SECRETARY_TEAM); OLD_TAB=$(src_var WAKE_TAB)
  site_begin || die "$HOST_WHY，这时候动会弄出两个秘书"
  TAB=""; OLD_TABTYPE=$(src_var WAKE_TABTYPE); look_at_old; export TAKEOVER_OLD_STUCK_SINCE="$OLD_STUCK_SINCE"
  order=$(force_order "$want"); log "试的顺序：$order"
  [ -n "$order" ] || die "一个登记的席位都没有"
  for round in 1 2; do
    rest="$order"; PICK=""; alone=0
    if [ -n "$want" ] && { [ "$round" = 1 ] || [ "$revive" = 1 ]; }; then
      if [ "$round" = 1 ]; then probe_batch old "$want"; else probe_batch auto "$want"; fi
      rest="${order#"$want"}"
      # The owner wants somebody who answers within minutes, so switch first and restart last. An unattended rescue restarts the server
      # before it replaces a Claude seat, unless the reason is quota or login.
      if [ -z "$PICK" ] && [ "$revive" = 1 ] && [ "${RESCUE_OWNER:-0}" != 1 ] && [ "$round" = 1 ] && may_restart "$mark"; then
        case "$agent:$(res_why "$want")" in *额度用光*|*登录失效*|1:*) ;; *) alone=1 ;; esac
      fi
      [ -n "$PICK" ] || [ "$alone" = 1 ] || prog "$want 现在不行（$(force_reason "$(res_why "$want")")），换下一个"
    fi
    if [ -z "$PICK" ] && [ "$alone" = 0 ] && [ -n "${rest// /}" ]; then
      if [ "$round" = 1 ]; then probe_batch old $rest; else probe_batch auto $rest; fi
    fi
    while [ -n "$PICK" ]; do
      t=$PICK; prog "$t 开口了，把当值换给它"
      if force_switch "$t"; then
        [ -n "$want" ] && [ "$t" != "$want" ] && RESULT_SAY="$( [ "$revive" = 1 ] && echo "$want 没救回来" || echo "你点的 $want 说不了话" )（$(force_reason "$(res_why "$want")")），自动接到了 $t。$RESULT_SAY"
        RESULT_SAY+="（用了 $((SECONDS - t0)) 秒）"
        echo "$(date '+%F %T') FORCE_OK want=${want:-AUTO} got=$t took=$((SECONDS - t0))s round=$round pid=$$" >> "$AUDIT"
        log "强制接管成了：$t，$((SECONDS - t0)) 秒"
        rm -rf "${FD:?}"; trap - INT TERM HUP
        exit 0
      fi
      fails=$((fails + 1)); log "$t 能说话，但没换成：$RESULT_SAY"
      printf 'no\n能说话但没换成\n' > "$FD/$t.why"; whys+="${whys:+；}$t 能说话但没换成（${RESULT_SAY:0:120}）"; RESULT_SAY=""; PICK=""
      [ "$fails" -ge 2 ] && break 2   # two that can speak and still cannot be switched to: the seats are not the problem
      rest=" $rest "; rest="${rest/ $t / }"
      [ -n "${rest// /}" ] && probe_batch old $rest
    done
    [ "$round" = 2 ] && break
    if [ "${RESCUE_OWNER:-0}" != 1 ] && { [ "$revive" = 1 ] || [ "${RESCUE_AUTO:-0}" = 1 ]; }; then may_restart "$mark" || { log "半小时内自动重启过会话服务，不连着重启"; break; }; fi
    if [ "$alone" = 1 ]; then prog "$want 还是叫不醒，自动重启会话服务（大约两分钟）"; else prog "所有席位都说不了话，自动重启会话服务再试一轮（大约两分钟）"; fi
    date '+%F %T' > "$mark"; rc=0
    hot_restart 9>&- & FPROBES=" $!"
    wait $! || rc=$?; FPROBES=""
    log "重启会话服务 rc=$rc（0=好了 2=服务好了但秘书标签没接回 1/3=没重启成）"
    case "$rc" in 0|2) restarted="会话服务也自动重启过了。" ;; *) restarted="会话服务想自动重启但没成。" ;; esac
  done
  # nobody. If we stopped an earlier run half way, the followers may point at the wrong seat
  if [ "$PREEMPTED" = 1 ]; then bash "$SELF" --verify >/dev/null 2>&1 9>&- || site_refresh >/dev/null; fi
  NANO_PORT="$PORT" NANO_MATCH="$OLD_TAB" SEND_NOW=0 bash "$WAKE_SEC_SH" "$(not_taken_text)" </dev/null >/dev/null 2>&1 9>&- || true
  for t in $order; do case "$whys" in *"$t 能说话"*) ;; *) [ -e "$FD/$t.why" ] && whys+="${whys:+；}$t $(force_reason "$(res_why "$t")")" ;; esac; done
  echo "$(date '+%F %T') FORCE_FAILED want=${want:-AUTO} took=$((SECONDS - t0))s why=${whys:0:300} pid=$$" >> "$AUDIT"
  RESULT_SAY="没救成。${whys}。${restarted}现在当值还是 ${OLD_TEAM:-?}，它$(case "$whys" in *"${OLD_TEAM:-?} 能说话"*) echo 能说话 ;; *) echo 说不了话 ;; esac)。你现在可以：$( [[ "$restarted" = *重启过了* ]] && echo "过五分钟回「救秘书」，我再从头试一遍；还不行" || echo "回「$RESTART_SAY」，两分钟后再回「救秘书」；还不行" )就$(last_resort_words)$( [[ "$whys" != *登录失效* ]] || echo "登录失效的，要有人重新登录才会好。" )"
  rm -rf "${FD:?}"; trap - INT TERM HUP
  exit 1
}
unstick_main() {   # for a watchdog that checks spare seats
  OWNER_TOLD=1
  resolve_seat; site_begin || die "$HOST_WHY"
  [ "$TAB" != "$(src_var WAKE_TAB)" ] || die "$TEAM 正当值，它排着的是主人的话，不能当旧话丢"
  [ -z "$(rescue_chain_pids)" ] || die "有接管或救援正在跑，这次不动"
  local out; out=$(unstick_seats "$TAB:$CFG"); log "解开 $TEAM：$out"
  RESULT_SAY="解开 $TEAM"
  grep -q '"ok": true' <<<"$out" && { log "UNSTICK_OK $TEAM"; exit 0; }
  exit 1
}
try_main() {
  local t0=$SECONDS ok why
  OWNER_TOLD=1
  resolve_seat; site_begin || die "$HOST_WHY"
  OLD_TAB=$(src_var WAKE_TAB)
  [ "$TAB" != "$OLD_TAB" ] || die "$TEAM 正当值，直接跟它说话就行"
  FD=$(mktemp -d "${TMPDIR:-/tmp}/takeover_try.XXXXXX") || die "建不了临时目录"
  probe_seat "$TEAM" old
  { read -r ok; read -r why; } < "$FD/$TEAM.res"; rm -rf "${FD:?}"
  if [ "$ok" = ok ]; then
    sleep 4   # it writes its answer piece by piece
    RESULT_SAY="$TEAM 说话了，用了 $((SECONDS - t0)) 秒，用的是 $(model_words "$SEC_MODEL")。它的原话：「$(liveness --owner-look --tab "$TAB" --cfg "$CFG" | python3 -c 'import json,sys; print(json.load(sys.stdin)["said"])' 2>/dev/null)」。当值没换，还是 $(src_var SECRETARY_TEAM)。"
  else RESULT_SAY="$TEAM 说不了话：$why。当值没换，还是 $(src_var SECRETARY_TEAM)。"; fi
  echo "$RESULT_SAY"; [ "$ok" = ok ]; exit
}
[ "$UNSTICK" = 1 ] && unstick_main
[ "$TRY" = 1 ] && try_main
[ "$FORCE" = 1 ] && [ "${TAKEOVER_FORCE_CHILD:-0}" = 0 ] && force_main

if [ -z "$TEAM" ] || [ "$TEAM" = AUTO ]; then
  log "AUTO：只在$AUTO_NAME之间挑，挑不出就停手"
  site_begin || true
  OLD_TEAM=$(src_var SECRETARY_TEAM); OLD_TAB=$(src_var WAKE_TAB)
  site_auto_pick || die "自动选席位失败"
  if [ "$TEAM" = NONE ] && [ "$DRY_RUN" = 0 ] && grep -q '死标签' <<<"$AUTO_REASON"; then
    log "AUTO：没有能直接用的，但有死标签 → 解开它们再选一次"
    prog "备用席位都是假忙，正在解开"
    unstick_auto_seats
    site_auto_pick || die "解开死标签之后再选时出错"
  fi
  if [ "$TEAM" = NONE ]; then
    RESULT_SAY="没换成：$AUTO_NAME一个能接班的都没有（额度不够或登录失效），$(now_duty_words)。$(hint_words)"
    printf '[takeover] AUTO_NO_SEAT: %s\n' "$AUTO_REASON" >&2
    [ "$DRY_RUN" = 1 ] && exit 4
    echo "$(date '+%F %T') AUTO_NO_SEAT pid=$$ ppid=$PPID why=$AUTO_REASON" >> "$AUDIT"
    send_alert "【秘书自动换人】$RESULT_SAY" "$WORK/FAILSIG_secretary_auto_no_seat" && OWNER_TOLD=1
    exit 4
  fi
  log "AUTO 选了 $TEAM：$AUTO_REASON"
fi
owner_only_gate
[ "$FORCE" = 1 ] || prog "准备把秘书换到 $TEAM，先看它能不能接"

OLD_TEAM=$(src_var SECRETARY_TEAM); OLD_TAB=$(src_var WAKE_TAB); OLD_PORT=$(src_var WAKE_PORT); OLD_TABTYPE=$(src_var WAKE_TABTYPE)
[ -n "$OLD_TAB" ] || die "$ENVF 里没有 WAKE_TAB（头一次用？先跑一次 setup_seats.py）"
[ -n "$OLD_PORT" ] || die "$ENVF 里没有 WAKE_PORT"
log "===== 秘书交接: ${OLD_TEAM:-?}(${OLD_TAB}:${OLD_PORT}) -> $TEAM($TAB:$PORT) type=$TTYPE dry=$DRY_RUN ====="
site_begin || die "预检①失败：$HOST_WHY——拒绝接管（零改动）"
site_check

precheck() {
  local sess tabs="" found=0 arc=0 stop="什么都没动，当值仍是 ${OLD_TEAM:-?}(${OLD_TAB:-?})"
  sess=$(nc_curl -s -m 6 "http://127.0.0.1:${PORT}/api/sessions" 2>/dev/null) || die "预检①失败：端口 $PORT 的会话服务没回应——拒绝接管（零改动）"
  case "$sess" in *'"unauthorized"'*|*'"token_not_configured"'*) die "预检①失败：会话服务要令牌，$([ -n "$NC_TOKEN" ] && echo 带的令牌不对 || echo 没读到令牌)（配置里的 nano_store）——拒绝接管（零改动）" ;; esac
  tabs=$(tabs_json) || tabs=""
  grep -qE "\"id\"[[:space:]]*:[[:space:]]*\"$TAB\"" <<<"$tabs" && found=1
  [ "$found" = 1 ] || { grep -qE "\"tabId\"[[:space:]]*:[[:space:]]*\"$TAB\"" <<<"$(sessions_json 2>/dev/null)" && found=1; }
  [ "$found" = 1 ] || die "预检①失败：标签 $TAB 在项目 $PROJ 里不存在——拒绝接管（零改动）"

  seat_live
  [ "$SEAT_LIVE" = ok ] || [ "$DRY_RUN" = 1 ] || printf '%s SEAT_TAB live=%s team=%s tab=%s pid=%s ppid=%s why=%s\n' "$(date '+%F %T')" "$SEAT_LIVE" "$TEAM" "$TAB" "$$" "$PPID" "$SEAT_WHY" >> "$AUDIT"
  case "$SEAT_LIVE" in
    ok) log "预检① 标签死活：$TAB 能接班（$SEAT_WHY）" ;;
    none) log "预检① 标签死活：$TAB $SEAT_WHY" ;;
    no)
      if [ "$DRY_RUN" = 0 ] && grep -q '死标签' <<<"$SEAT_WHY"; then
        prog "$TEAM 显示在忙、其实没在跑，正在解开"
        log "预检① $TAB 是死标签 → 先解开再看：$(unstick_seats "$TAB:$CFG")"
        seat_live --recheck-sec 3
      fi
      if [ "$SEAT_LIVE" = ok ]; then log "预检① 标签死活：$TAB 解开后能接班（$SEAT_WHY）"
      elif [ "$FORCE" = 1 ]; then log "预检① WARN：判据说 $TAB 不能接班（$SEAT_WHY），但它刚说过话，照样接"
      else die "预检①失败：不能把秘书交给 $TEAM（标签 $TAB）：$SEAT_WHY。$stop"; fi ;;
    *) [ "$FORCE" = 1 ] && log "预检① WARN：死活查不清（$SEAT_WHY），它刚说过话，照样接" || die "预检①暂不能判：$TEAM 的标签 $TAB 是死是活查不清（$SEAT_WHY），查不清不交。$stop" ;;
  esac

  if [ "$TTYPE" = claude ]; then
    site_login_check "$tabs" || arc=$?
    if [ "$arc" = 0 ]; then log "预检① PROOF[auth]：$SEAT_AUTH"
    elif [ "$FORCE" = 1 ]; then log "预检① WARN PROOF[auth]：$SEAT_AUTH —— 它刚真回过一句话，登录是好的，照样接"
    elif [ "$arc" = 2 ]; then
      [ "$DRY_RUN" = 1 ] || printf '%s REFUSED SEAT_AUTH_UNKNOWN team=%s tab=%s pid=%s ppid=%s why=%s\n' "$(date '+%F %T')" "$TEAM" "$TAB" "$$" "$PPID" "$SEAT_AUTH" >> "$AUDIT"
      die "预检①暂不能判：$TEAM 的登录是好是坏查不清（$SEAT_AUTH），查不清不放行，稍后重跑（零改动）"
    else refuse_dead_seat "$SEAT_AUTH"; fi
  fi
  if [ "$SEAT_KIND" = auto ] && ! grep -qE "\"tabId\"[[:space:]]*:[[:space:]]*\"$TAB\"" <<<"$(sessions_json 2>/dev/null)"; then
    # a tab without a session accepts no order: that would be a switch that only looks done
    send_alert "【秘书换席预检失败】$TEAM 的标签 $TAB 已经存在但没有活会话，要有人在会话页里打开它一次。" "$WORK/FAILSIG_secretary_tab_no_live_session" || true
    die "预检①失败：$TEAM 的标签 $TAB 没有活会话，收不到上任令——要有人在会话页里打开它一次，拒绝接管（零改动）"
  fi
  pin_model "$tabs"
  SESSION=$(python3 -c 'import json,sys
print(next((str(t.get("claudeSessionId") or t.get("codexThreadId") or "") for t in json.load(sys.stdin) if t.get("id")==sys.argv[1]),""),end="")' "$TAB" <<<"$tabs" 2>/dev/null || true)
  log "预检①通过：标签 $TAB 存在；会话号 ${SESSION:-<还没有>}"
}
refuse_dead_seat() {
  local why="$1" sig="$WORK/FAILSIG_secretary_seat_auth_dead" msg
  msg="【秘书告警】交接被拦下：$TEAM（标签 $TAB）的登录已经死了（$why），不能把秘书交过去。当值仍是 ${OLD_TEAM:-?}，没换。要给它重新登录，或换一个席位。"
  if [ "$DRY_RUN" = 0 ]; then
    printf '%s REFUSED SEAT_AUTH_DEAD team=%s tab=%s pid=%s ppid=%s why=%s\n' "$(date '+%F %T')" "$TEAM" "$TAB" "$$" "$PPID" "$why" >> "$AUDIT"
    printf '%s %s\n' "$(date '+%F %T')" "$msg" >> "$sig"
    [ "$OLD_TAB" = "$TAB" ] || NANO_PORT="${OLD_PORT:-$PORT}" NANO_MATCH="$OLD_TAB" SEND_NOW=0 bash "$WAKE_SEC_SH" "$msg" >/dev/null 2>&1 || true
  fi
  send_alert "$msg" "$sig" || true
  die "预检①失败：$TEAM 的登录已经失效（$why），拒绝接管（零改动）"
}
dump_state() {
  log "---- 当前指针现状 ----"
  log "[env]  TEAM=$(src_var SECRETARY_TEAM) TAB=$(src_var WAKE_TAB) PORT=$(src_var WAKE_PORT) SESSION=$(src_var SECRETARY_SESSION) CFG=$(src_var SECRETARY_CONFIG_DIR)"
  site_describe
  log "[duty] $(tr '\n' ' ' < "$DUTY_JSON" 2>/dev/null | cut -c1-160)"
  log "---- 将切换为 ----"
  log "TEAM=$TEAM TAB=$TAB PORT=$PORT CFG=${CFG:-<没有>} TTYPE=$TTYPE SESSION=${SESSION:-<empty>}"
}
render_env_file() {
  cat <<EOF
export SECRETARY_TEAM="$TEAM"
export SECRETARY_SESSION="$SESSION"
export SECRETARY_CONFIG_DIR="$CFG"
export SECRETARY_MODEL="$SEC_MODEL"
export WAKE_TABTYPE="$TTYPE"
export WAKE_PORT="$PORT"
export WAKE_PROJECT="$PROJ"
export WAKE_TAB="$TAB"
EOF
}
build_duty_record() {   # $1 = "-" prints only
  DUTY_STAND_DOWN="$STAND_DOWN_SENT" DUTY_NOTES_JSON="$NOTES_JSON" DUTY_EXTRA="$(site_duty_extra)" \
  python3 - "$1" "$DUTY_JSON" "$TEAM" "$TAB" "$SESSION" "$CFG" "$SEC_MODEL" "$PORT" "$PROJ" "$OLD_TEAM" "$$" "$(hostname)" <<'PY'
import json, os, sys, time
out, duty, team, tab, session, cfg, model, port, proj, prev, pid, host = sys.argv[1:13]
since = now = time.strftime("%Y-%m-%dT%H:%M:%S")
try:
    old = json.load(open(duty))
    if old.get("team") == team and old.get("since"): since = old["since"]
except (OSError, ValueError, AttributeError): pass
sent = os.environ["DUTY_STAND_DOWN"]
rec = {"team": team, "tab": tab, "session": session, "config_dir": cfg, "model": model, "port": int(port), "project": proj, "since": since,
       "last_verify": now, "prev_team": prev, "switched_by": {"pid": int(pid), "host": host},
       "stand_down_sent": sent if sent == "deferred" else sent == "true",   # deferred: standdown.sh fills it in later
       "notes": json.loads(os.environ["DUTY_NOTES_JSON"]), **json.loads(os.environ["DUTY_EXTRA"] or "{}")}
text = json.dumps(rec, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
if out == "-": print(text, end="")
else:
    with open(duty + ".tmp", "w") as f: f.write(text)
    os.replace(duty + ".tmp", duty)
PY
}
ORDER_ID="TK$(date +%s)-$$"
OLD_STUCK_SINCE=""
precheck

LOCK_WAIT="${TAKEOVER_LOCK_WAIT:-120}"
if [ "${TAKEOVER_LOCK_INHERITED:-0}" = 1 ] && [ "$(readlink /proc/$$/fd/9 2>/dev/null)" = "$LOCKFILE" ]; then log "[lock] 沿用强制接管那一层拿着的独占锁"
else
  exec 9>"$LOCKFILE" || die "打不开锁文件 $LOCKFILE"
  flock $([ "$DRY_RUN" = 1 ] && echo -s) -w "$LOCK_WAIT" 9 || die "另一次接管正在跑，等了 ${LOCK_WAIT} 秒还没完（零改动）"
fi
[ "$DRY_RUN" = 1 ] || rm -f "$DUTY_JSON.tmp"

if [ "$DRY_RUN" = 1 ]; then
  dump_state
  log "[dry-run] 会做的事："
  if [ "$OLD_TAB" = "$TAB" ]; then log "  ② 同一个标签，不发卸任令"; else log "  ② 给旧标签 $OLD_TAB 排一张卸任令（先等它空下来、压缩完再发）："; standdown_text | sed 's/^/      /'; fi
  log "  ③ 重写 $ENVF："; render_env_file | sed 's/^/      /'
  site_plan
  log "  ⑤ 写 $DUTY_JSON："; build_duty_record - | sed 's/^/      /'
  log "  ⑧ 上任令注入 $TAB，最多等 ${ORDER_WAIT}s 看到它进了会话文件，否则全部退回："; takeon_text | sed 's/^/      /'
  log "TAKEOVER_DRYRUN_OK"
  exit 0
fi
dump_state

SCHEDULE_COMPACT=false
if [ "${TAKEOVER_DRILL:-0}" != 0 ]; then log "步骤②: 演练，不压缩原秘书"
elif [ "$OLD_TAB" != "$TAB" ]; then SCHEDULE_COMPACT=true; step_done "2-compact-scheduled"; fi

# ───────── undo: every step registers what it touched before touching it ─────────
ENV_BAK=""; ENV_MODE=""; STANDDOWN_FILE=""; STANDDOWN_DIRECT_SENT=0; DUTY_BAK=""; DUTY_TOUCHED=0
takeover_rollback() {
  local why="$1" void b
  IN_ROLLBACK=1; ROLLBACK_ARMED=0; bad=()
  trap '' INT TERM HUP
  prog "没接成，正在退回原样"
  if [ -e "$PREEMPT_MARK" ]; then log "  后面有一个强制接管在等：只把文件退回，别的由它马上重启"; site_skip_undo; fi
  log "===== 自动退回开始（原因：$why）====="
  if [ -n "$STANDDOWN_FILE" ] && [ -e "$STANDDOWN_FILE" ]; then
    void="${STANDDOWN_FILE}.void-takeover-failed-$(date +%H%M%S)"
    if mv "$STANDDOWN_FILE" "$void"; then
      log "  退回 卸任令 → $void（旧秘书收不到）"
      echo "$(date '+%F %T') stand_down->$OLD_TAB($OLD_TEAM) VOIDED by takeover rollback (switch->$TEAM failed) pid=$$" >> "$AUDIT"
    else bad+=("卸任令文件 $STANDDOWN_FILE 改名失败——人工删掉它，免得以后被发给旧秘书"); fi
  fi
  [ "$STANDDOWN_DIRECT_SENT" = 1 ] && bad+=("旧标签 $OLD_TAB 已经收到卸任令，撤不回——人工告诉它还是它当值")
  if [ -n "$ENV_BAK" ]; then
    chmod u+w "$ENVF" 2>/dev/null
    if cat "$ENV_BAK" > "$ENVF" && chmod "$ENV_MODE" "$ENVF" && cmp -s "$ENV_BAK" "$ENVF"; then log "  退回 env OK（与交接前逐字节一致；备份 $ENV_BAK）"
    else bad+=("env 没恢复：cp $ENV_BAK $ENVF"); fi
  fi
  if [ "$DUTY_TOUCHED" = 1 ]; then
    if [ -n "$DUTY_BAK" ]; then cp -p "$DUTY_BAK" "$DUTY_JSON.rollback" && mv -f "$DUTY_JSON.rollback" "$DUTY_JSON" && cmp -s "$DUTY_BAK" "$DUTY_JSON"
    else rm -f "$DUTY_JSON" && [ ! -e "$DUTY_JSON" ]; fi && log "  退回 $DUTY_JSON OK" || bad+=("$DUTY_JSON 没恢复（备份 ${DUTY_BAK:-交接前没有这个文件}）")
  fi
  site_undo
  if [ "${#bad[@]}" = 0 ]; then
    log "ROLLBACK_OK：已退回交接前，指回 ${OLD_TEAM:-?}@$OLD_TAB"
    echo "$(date '+%F %T') takeover->$TEAM ROLLBACK_OK why=${why:0:160} pid=$$" >> "$AUDIT"
    echo "[$(date '+%F %T')] TAKEOVER ${OLD_TEAM:-?}(${OLD_TAB}:${OLD_PORT}) -> $TEAM($TAB:$PORT) result=ROLLED_BACK" >> "$HISTORY_LOG"
    return 0
  fi
  log "ROLLBACK_INCOMPLETE：下面 ${#bad[@]} 项要人工处理"
  for b in "${bad[@]}"; do log "  ✗ $b"; done
  echo "$(date '+%F %T') takeover->$TEAM ROLLBACK_INCOMPLETE n=${#bad[@]} why=${why:0:160} pid=$$" >> "$AUDIT"
  echo "[$(date '+%F %T')] TAKEOVER ${OLD_TEAM:-?}(${OLD_TAB}:${OLD_PORT}) -> $TEAM($TAB:$PORT) result=ROLLBACK_INCOMPLETE" >> "$HISTORY_LOG"
  return 1
}
rollback_notice() {
  local msg="【秘书告警】$ROLLBACK_NOTICE" sig="$WORK/FAILSIG_secretary_takeon_not_received"
  if [ "$1" = 0 ]; then msg+="已全部退回，当值秘书仍是 ${OLD_TEAM:-?}（标签 $OLD_TAB），没有收到过卸任令，照常值守。"
  else msg+="当值秘书仍算 ${OLD_TEAM:-?}（标签 $OLD_TAB），但退回没退干净，要人工处理（清单在输出的 ROLLBACK_INCOMPLETE 下面）。"; fi
  printf '%s %s\n' "$(date '+%F %T')" "$msg" >> "$sig"
  [ "$FORCE" = 1 ] && return 0   # other seats are still to be tried; telling the old one "still you" now would make two of them
  NANO_PORT="$OLD_PORT" NANO_MATCH="$OLD_TAB" SEND_NOW=0 bash "$WAKE_SEC_SH" "$msg" </dev/null >/dev/null 2>&1 || log "WARN: 告诉原秘书 $OLD_TAB 失败"
  send_alert "$msg" "$sig" || true
}

look_at_old
if [ "$FORCE" = 1 ] && [ "$OLD_ALIVE" = 1 ] && [ "$OLD_TAB" != "$TAB" ] && [ "${TAKEOVER_DRILL:-0}" = 0 ]; then
  prog "先让原来的秘书 ${OLD_TEAM:-?} 停笔"
  log "原秘书 $OLD_TAB 停笔：$(liveness --stop-turn "$OLD_TAB" --project "$PROJ")"
fi
ROLLBACK_ARMED=1
trap 'die "收到中断信号"' INT TERM HUP
prog "$TEAM 能用，正在把当值换过去"

# ② the stand-down order goes out after the switch, once the old session is idle and compacted; sending it now would interrupt the compaction
if [ "$SCHEDULE_COMPACT" = true ]; then
  STANDDOWN_FILE="$WORK/.standdown_${OLD_TAB}.txt"
  if standdown_text > "$STANDDOWN_FILE" 2>/dev/null && [ -s "$STANDDOWN_FILE" ]; then
    STAND_DOWN_SENT=deferred
    log "步骤②: 卸任令写在 $STANDDOWN_FILE，等旧会话空下来再发"
    add_note "stand-down 由 standdown.sh 在压缩之后发给 ${OLD_TEAM:-?}($OLD_TAB:$OLD_PORT)"
    echo "$(date '+%F %T') stand_down->$OLD_TAB($OLD_TEAM) DEFERRED for switch->$TEAM pid=$$ ppid=$PPID" >> "$AUDIT"
    step_done "2s-standdown-deferred"
  else
    log "步骤② WARN: 卸任令写不了文件 → 现在就发"
    rm -f "$STANDDOWN_FILE"; STANDDOWN_FILE=""
    if NANO_PORT="$OLD_PORT" NANO_MATCH="$OLD_TAB" SEND_NOW=1 bash "$WAKE_SEC_SH" "$(standdown_text)" </dev/null >/dev/null 2>&1; then STAND_DOWN_SENT=true; STANDDOWN_DIRECT_SENT=1
    else add_note "卸任令没发出去：${OLD_TEAM:-?}($OLD_TAB:$OLD_PORT)"; fi
    echo "$(date '+%F %T') stand_down->$OLD_TAB($OLD_TEAM) sent=$STAND_DOWN_SENT for switch->$TEAM pid=$$ ppid=$PPID" >> "$AUDIT"
    step_done "2s-standdown"
  fi
fi

# ③ duty.env, then everything that reads it
[ -f "$ENVF" ] || die "步骤③失败：没有 $ENVF"
ENV_MODE=$(stat -c %a "$ENVF")
ENV_BAK="$WORK/.takeover_env.bak.$(date +%s)"
cp -p "$ENVF" "$ENV_BAK" && cmp -s "$ENVF" "$ENV_BAK" || { ENV_BAK=""; die "步骤③失败：备份 $ENVF 失败（还没动它）"; }
chmod 644 "$ENVF" || die "步骤③失败：$ENVF 改不了权限"
render_env_file > "$ENVF"
chmod 444 "$ENVF" || die "步骤③失败：$ENVF 改不了权限"
[ "$(cat "$ENVF")" = "$(render_env_file)" ] || die "步骤③回验失败：$ENVF 写进去的和要写的不一样"
log "步骤③a OK: $ENVF 已写并回验（备份 $ENV_BAK）"
step_done "3a-env"
site_switch
step_done "3-followers"

# ④ does everything agree?
[ "$(src_var WAKE_TAB)" = "$TAB" ] && [ "$(src_var WAKE_PORT)" = "$PORT" ] && PROOF[env]=OK || PROOF[env]="BROKEN(env TAB=$(src_var WAKE_TAB) PORT=$(src_var WAKE_PORT))"
site_proof
PROOF[auth]=OK
if [ "$TTYPE" = claude ] && ! site_login_check ""; then
  if [ "$FORCE" = 1 ]; then log "PROOF[auth] WARN：$SEAT_AUTH —— 以它真回过话为准"; else PROOF[auth]="$SEAT_AUTH"; fi
fi
all_ok=yes
for k in "${!PROOF[@]}"; do
  log "步骤④: $k -> ${PROOF[$k]}"
  case "${PROOF[$k]}" in OK|"OK(warn:"*) ;; *) all_ok=no ;; esac
done
if [ "$all_ok" = no ]; then
  echo "$(date '+%F %T') takeover->$TEAM by pid=$$ ppid=$PPID host=$(hostname) result=TAKEOVER_BROKEN auth=${PROOF[auth]}" >> "$AUDIT"
  [ "${PROOF[auth]}" = OK ] || send_alert "【秘书告警】交接在终验被拦下：$TEAM（标签 $TAB）登录有问题 ${PROOF[auth]}，已自动退回原当值 ${OLD_TEAM:-?}。" "$WORK/FAILSIG_secretary_seat_auth_dead" || true
  die "步骤④ 有对不上的（见上表）"
fi

# ⑤ duty-status.json
if [ -f "$DUTY_JSON" ]; then
  DUTY_BAK="$WORK/.takeover_duty.bak.$(date +%s)"
  cp -p "$DUTY_JSON" "$DUTY_BAK" && cmp -s "$DUTY_JSON" "$DUTY_BAK" || { DUTY_BAK=""; die "步骤⑤失败：备份 $DUTY_JSON 失败（还没动它）"; }
fi
DUTY_TOUCHED=1
build_duty_record "$DUTY_JSON" && python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$DUTY_JSON" 2>/dev/null || die "步骤⑤失败：$DUTY_JSON 没写成"
log "步骤⑤ OK: $DUTY_JSON 已写"
step_done "5-duty"

# ⑧ the order. Queued is not received: it has to show up in the session file
if [ "$OLD_TAB" != "$TAB" ]; then
  takeon_fail() {
    echo "$(date '+%F %T') take_on->$TAB($TEAM) NOT_RECEIVED from=$OLD_TAB order=$ORDER_ID why=${1:0:300} pid=$$ ppid=$PPID" >> "$AUDIT"
    ROLLBACK_NOTICE="秘书交接没成：$TEAM（标签 $TAB）没接上（$1）。"
    die "步骤⑧失败：新标签 $TAB 没接上：$1"
  }
  seat_live --recheck-sec 3
  [ "$SEAT_LIVE" = ok ] || [ "$FORCE" = 1 ] || takeon_fail "注入前再查，不能接班：$SEAT_WHY"
  prog "把活交给 $TEAM，等它开口"
  log "步骤⑧: 上任令注入新标签 $TAB（单号 $ORDER_ID；会话文件起点 $SEAT_SINCE）"
  takeon_rc=0
  NANO_PORT="$PORT" NANO_MATCH="$TAB" SEND_NOW=1 bash "$WAKE_SEC_SH" "$(takeon_text)" </dev/null >/dev/null 2>&1 || takeon_rc=$?
  [ "$takeon_rc" = 0 ] || { log "步骤⑧ WARN: 注入报错（rc=$takeon_rc），再看 20 秒会话文件"; [ "$ORDER_WAIT" -gt 20 ] && ORDER_WAIT=20; }
  takeon_ok=""; takeon_why=""
  for w in "$ORDER_WAIT" 5; do   # the second look only when the first returned nothing
    { read -r takeon_ok; read -r takeon_why; } < <(HOST_TIMEOUT=$((w + 60)) liveness --watch-order "$ORDER_ID" --tab "$TAB" --cfg "$CFG" --since "$SEAT_SINCE" --wait "$w" \
      --want-model "$SEC_MODEL" --auto-unstick --project "$PROJ" $([ "$FORCE" = 1 ] && echo --need-reply) \
      | python3 -c 'import json,sys
r = json.load(sys.stdin); print("yes" if r["ok"] else "no"); print(" ".join(r["why"].split()))' 2>/dev/null)
    [ -n "$takeon_ok" ] && break
  done
  [ "$takeon_ok" = yes ] || takeon_fail "${takeon_why:-查不到它的会话文件有没有长}$( [ "$takeon_rc" = 0 ] || echo "；上任令注入报错 rc=$takeon_rc")"
  log "步骤⑧ OK: 新标签 $TAB 收到上任令：$takeon_why"
  step_done "8-takeon"
  echo "$(date '+%F %T') take_on->$TAB($TEAM) from=$OLD_TAB order=$ORDER_ID pid=$$ ppid=$PPID" >> "$AUDIT"
fi
ROLLBACK_ARMED=0
trap - INT TERM HUP
log "TAKEOVER_OK $TEAM $TAB"
RESULT_SAY="换好了，现在当值的是 $TEAM（$(model_words "$SEC_MODEL")），$( [ "$OLD_TAB" = "$TAB" ] && echo 本来就是它 || echo 它已经收到活儿了 )。${SOFT_NOTES}$( [ "$SOFT_FOLLOW" = 1 ] || echo 直接跟它说话就行。 )"
fix_pending_standdown
[ "$OLD_TAB" = "$TAB" ] && OWNER_TOLD=1

if [ "$SCHEDULE_COMPACT" = true ]; then
  if [ -r "$STANDDOWN_SH" ]; then
    # 9>&- : a detached child that keeps the lock open would block the next takeover for as long as it waits
    STANDDOWN_NEW_TEAM="$TEAM" STANDDOWN_NEW_TAB="$TAB" STANDDOWN_OLD_TEAM="${OLD_TEAM:-?}" \
      setsid nohup bash "$STANDDOWN_SH" "$OLD_PORT" "$OLD_TAB" "$STANDDOWN_FILE" >> "$WORK/takeover_compact_verify.log" 2>&1 < /dev/null 9>&- &
    echo "$(date '+%F %T') compact-verify SPAWNED for old tab $OLD_TAB helper_pid=$! standdown=${STANDDOWN_FILE:-none} pid=$$" >> "$AUDIT"
  elif [ -n "$STANDDOWN_FILE" ]; then
    rc=true; NANO_PORT="$OLD_PORT" NANO_MATCH="$OLD_TAB" SEND_NOW=1 bash "$WAKE_SEC_SH" "$(cat "$STANDDOWN_FILE")" </dev/null >/dev/null 2>&1 || rc=false
    echo "$(date '+%F %T') stand_down->$OLD_TAB($OLD_TEAM) sent=$rc (no standdown.sh) pid=$$" >> "$AUDIT"
    [ "$rc" = false ] || rm -f "$STANDDOWN_FILE"
  fi
fi
echo "[$(date '+%F %T')] TAKEOVER ${OLD_TEAM:-?}(${OLD_TAB}:${OLD_PORT}) -> $TEAM($TAB:$PORT) dry=$DRY_RUN result=TAKEOVER_OK" >> "$HISTORY_LOG"
echo "$(date '+%F %T') takeover->$TEAM by pid=$$ ppid=$PPID host=$(hostname) result=TAKEOVER_OK" >> "$AUDIT"
if [ "$OLD_TAB" != "$TAB" ]; then
  if [ "${TAKEOVER_SKIP_NOTIFY:-0}" = 1 ]; then OWNER_TOLD=1; log "TAKEOVER_SKIP_NOTIFY=1，不发消息"
  elif ! quiet_owner; then OWNER_NAMED=1; send_alert "【秘书交接·自动】$RESULT_SAY" || true; OWNER_TOLD=1; fi
  site_followup
fi
echo "TAKEOVER_OK $TEAM $TAB"
