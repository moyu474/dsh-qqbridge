#!/bin/bash
# 独立的在线看门狗（2026-10-24 加）
# 和 bridge 进程里的自检分开：bridge 自己挂了也能报警。
# 每 30 分钟由 cron 跑一次：查 OneBot 端口 -> 查 bridge 进程 -> 查 health.json。
# 有任何异常就发邮件（每小时最多一封，靠 state/watchdog-alert-stamp 节流）。
set -u
BASE="$(cd "$(dirname "$0")" && pwd)"
STAMP=$BASE/state/watchdog-alert-stamp
LOG=$BASE/state/watchdog.log

log() { echo "$(date "+%Y-%m-%d %H:%M:%S")  $*" >> "$LOG"; }

problems=()

# 进程活着时读同一快照；不在线时仍用同一判定函数独立探测 HTTP 和账号。
report=$("${NODE_BIN:-node}" "$BASE/scripts/watchdog-health.mjs" "$BASE")
rc=$?
while IFS= read -r line; do
  case "$line" in
    "NOTE "*) log "${line#NOTE }" ;;
    "FAIL "*) problems+=("${line#FAIL }") ;;
  esac
done <<< "$report"
if (( rc != 0 && ${#problems[@]} == 0 )); then problems+=("健康检查程序未能完成"); fi
systemctl is-active --quiet qqbridge || problems+=("qqbridge 服务没在运行")

if [ ${#problems[@]} -eq 0 ]; then
  log "未发现已确认的异常；未确认项见单独日志"
  rm -f "$STAMP"
  exit 0
fi

MSG=$(printf "%s\n" "${problems[@]}")
log "异常：$MSG"

# 2026-11-22：静默开关。换协议端/调研期间不想每小时收信时，touch state/alert-mute 即可，
# 只记日志不发邮件；删掉该文件立刻恢复。
if [ -f "$BASE/state/alert-mute" ]; then
  log "告警已静默（state/alert-mute 存在），只记日志不发邮件"
  exit 0
fi

now=$(date +%s)
last=0
[ -f "$STAMP" ] && last=$(cat "$STAMP" 2>/dev/null || echo 0)
if [ $((now - last)) -lt 3600 ]; then
  log "邮件已节流（距上次 $(( (now - last) / 60 )) 分钟）"
  exit 0
fi

BODY=$(printf "桥接健康告警\n\n%s\n\n检查时间：%s\n" "$MSG" "$(date "+%Y-%m-%d %H:%M:%S")")
printf "%s" "$BODY" | python3 "$BASE/notify-mail.py" "桥接健康异常（看门狗）" >> "$LOG" 2>&1
echo "$now" > "$STAMP"
