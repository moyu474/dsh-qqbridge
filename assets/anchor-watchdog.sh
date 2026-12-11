#!/bin/bash
# 锚（Anchor）看门狗 —— 锚卡死时自动重启容器
#
# 为什么需要它：锚与 QQ 之间的长连接会「假活」——进程还在、端口还开着，
# 但 MSF 通道断了以后不再收发，日志也停了。docker daemon 重启时，没写
# restart policy 的容器还会直接不起来。这两种都不会自己恢复，群里表现为静默。
#
# 每 10 分钟跑一次（cron），两个条件任一成立就重启容器：
#   ① /get_login_info 不通，或返回 retcode 非 0
#   ② anchor.log 超过 30 分钟没有新行（锚正常时每 30 秒都有 [watch] 或 [msf] 日志）
#
# 防抖：20 分钟内重启过就不再重启，避免崩溃时反复重启。
# 只重启容器，不动 bridge —— bridge 自己会重连。
#
# 2026-12-11 加固，起因是 12-09 那次彻底失效：
#   锚 10:21 断了 MSF，看门狗 10:22 连发三次 docker restart 之后
#   整整两天没有任何日志 —— 三个实例一起卡在 docker restart 上，
#   后面每次 cron 又堆一个新实例，全部卡死。所以补了三样：
#     · flock 互斥：上一次没跑完，这次直接退出
#     · docker restart 加超时，超时就 kill + start
#     · 每次运行都写一行，日志断档一眼能看出来
#
# 可配置（环境变量）：
#   ANCHOR_HOME       锚的家目录，默认 $HOME/anchor-home（放 anchor.log 与看门狗日志）
#   ANCHOR_CONTAINER  容器名，默认 anchor-test
#   ANCHOR_HTTP       锚的 OneBot HTTP 端点，默认 http://127.0.0.1:3000
#   ANCHOR_STALE_SEC  日志新鲜度阈值，默认 1800
#   ANCHOR_COOLDOWN_SEC 重启冷却，默认 1200
#   ANCHOR_RESTART_TIMEOUT docker restart 超时，默认 60 秒
#
# 注意：本脚本只管「容器卡死」。如果登录态本身被作废（重启后停在二维码等扫码），
# 它会每 20 分钟重启一次，日志里连续出现「重启已发出」却一直没有「正常」——那时该去扫码。
set -u

BASE=${ANCHOR_HOME:-$HOME/anchor-home}
LOG=${ANCHOR_LOG:-$BASE/anchor-watchdog.log}
STAMP=$BASE/anchor-watchdog-stamp
CONTAINER=${ANCHOR_CONTAINER:-anchor-test}
STALE_SEC=${ANCHOR_STALE_SEC:-1800}
COOLDOWN_SEC=${ANCHOR_COOLDOWN_SEC:-1200}
HTTP=${ANCHOR_HTTP:-http://127.0.0.1:3000}
RESTART_TIMEOUT=${ANCHOR_RESTART_TIMEOUT:-60}

mkdir -p "$BASE" 2>/dev/null || true
log() { echo "$(date '+%F %T')  $*" >> "$LOG"; }

# 互斥：上一次还在跑就别再起一个。12-09 那次就是多个实例一起卡住，
# 把后面的 cron 全堵死了。
exec 9>"$BASE/anchor-watchdog.lock"
if ! flock -n 9; then
  exit 0
fi

# 日志别无限长
if [ -f "$LOG" ] && [ "$(stat -c %s "$LOG")" -gt 524288 ]; then
  tail -n 500 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
fi

PROBLEM=""

# ① 接口
BODY=$(curl -s -m 8 -X POST "$HTTP/get_login_info" \
  -H "content-type: application/json" -d "{}" 2>/dev/null)
if [ -z "$BODY" ]; then
  PROBLEM="接口无响应"
elif ! printf '%s' "$BODY" | grep -q '"retcode"[[:space:]]*:[[:space:]]*0'; then
  PROBLEM="接口返回异常：$(printf '%s' "$BODY" | head -c 120)"
fi

# ② 日志新鲜度（只在接口正常时才看，接口都不通就不用比了）
if [ -z "$PROBLEM" ] && [ -f "$BASE/anchor.log" ]; then
  MTIME=$(stat -c %Y "$BASE/anchor.log" 2>/dev/null || echo 0)
  AGE=$(( $(date +%s) - MTIME ))
  if [ "$AGE" -gt "$STALE_SEC" ]; then
    PROBLEM="锚日志 $((AGE / 60)) 分钟没更新（>$(($STALE_SEC / 60)) 分钟）"
  fi
fi

if [ -z "$PROBLEM" ]; then
  log "正常"
  exit 0
fi

NOW=$(date +%s)
LAST=0
[ -f "$STAMP" ] && LAST=$(cat "$STAMP" 2>/dev/null || echo 0)
if [ $((NOW - LAST)) -lt "$COOLDOWN_SEC" ]; then
  log "异常：$PROBLEM；但 $(( (NOW - LAST) / 60 )) 分钟前才重启过，先不动"
  exit 0
fi

log "异常：$PROBLEM → 重启 $CONTAINER"
if timeout "$RESTART_TIMEOUT" docker restart "$CONTAINER" >> "$LOG" 2>&1; then
  echo "$NOW" > "$STAMP"
  log "重启已发出（容器需要约 40 秒重新登录）"
else
  # docker restart 卡住（容器不响应 SIGTERM / daemon 忙）时的兜底：
  # 直接 kill 再 start，别让这个脚本跟着一起卡死。
  log "docker restart 超时或失败，改走 kill + start"
  timeout 30 docker kill "$CONTAINER" >> "$LOG" 2>&1
  timeout 30 docker start "$CONTAINER" >> "$LOG" 2>&1
  echo "$NOW" > "$STAMP"
  log "kill + start 已发出"
fi
