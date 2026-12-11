#!/usr/bin/env bash
# 独立后台管理脚本：关闭终端或关闭 AI 工具后，小熊咖啡服务仍会持续运行。
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_DIR="$REPO_ROOT/runtime/var"
PID_FILE="$LOG_DIR/server.pid"
LOG_FILE="$LOG_DIR/server.log"
PORT=18875
URL="http://127.0.0.1:${PORT}/stage"

mkdir -p "$LOG_DIR"

port_pids() {
  lsof -ti "tcp:${PORT}" -sTCP:LISTEN 2>/dev/null || true
}

is_running() {
  local pids
  pids="$(port_pids)"
  [[ -n "$pids" ]]
}

wait_ready() {
  local i code
  for i in $(seq 1 30); do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 1 "$URL" 2>/dev/null || true)"
    if [[ "$code" == "200" || "$code" == "302" || "$code" == "303" || "$code" == "401" ]]; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}

cmd_start() {
  if is_running; then
    echo "小熊咖啡服务已在运行中 (PID: $(port_pids | tr '\n' ' '))"
    echo "访问地址: $URL"
    return 0
  fi

  echo "正在后台启动小熊咖啡服务..."
  cd "$REPO_ROOT"
  nohup "$REPO_ROOT/scripts/run_new_coffee.sh" </dev/null >>"$LOG_FILE" 2>&1 &
  local bg_pid=$!
  echo "$bg_pid" >"$PID_FILE"

  if wait_ready; then
    echo "启动成功！(PID: $(port_pids | tr '\n' ' '))"
    echo "访问地址: $URL"
    echo "日志文件: $LOG_FILE"
  else
    echo "启动超时，请查看最近日志:" >&2
    tail -n 30 "$LOG_FILE" >&2 || true
    return 1
  fi
}

cmd_stop() {
  local pids
  pids="$(port_pids)"
  if [[ -f "$PID_FILE" ]]; then
    local saved_pid
    saved_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "$saved_pid" ]] && kill -0 "$saved_pid" 2>/dev/null; then
      kill "$saved_pid" 2>/dev/null || true
    fi
    rm -f "$PID_FILE"
  fi
  if [[ -n "$pids" ]]; then
    echo "$pids" | xargs kill 2>/dev/null || true
    sleep 1
    pids="$(port_pids)"
    if [[ -n "$pids" ]]; then
      echo "$pids" | xargs kill -9 2>/dev/null || true
    fi
    echo "小熊咖啡服务已停止。"
  else
    echo "小熊咖啡服务当前未运行。"
  fi
}

cmd_status() {
  if is_running; then
    echo "状态: 运行中 (PID: $(port_pids | tr '\n' ' '))"
    echo "地址: $URL"
    echo "日志: $LOG_FILE"
  else
    echo "状态: 未运行"
  fi
}

cmd_logs() {
  touch "$LOG_FILE"
  tail -n 60 -f "$LOG_FILE"
}

cmd_open() {
  cmd_start
  open "$URL"
}

usage() {
  cat <<EOF
用法: ./scripts/coffee-ctl.sh <命令>

命令:
  start    后台独立启动服务（关闭终端不会断开）
  stop     停止服务
  restart  重启服务
  status   查看运行状态
  logs     实时查看服务日志
  open     启动服务并打开浏览器页面
EOF
}

case "${1:-start}" in
  start)   cmd_start ;;
  stop)    cmd_stop ;;
  restart) cmd_stop; cmd_start ;;
  status)  cmd_status ;;
  logs)    cmd_logs ;;
  open)    cmd_open ;;
  -h|--help|help) usage ;;
  *) echo "未知命令: $1" >&2; usage >&2; exit 2 ;;
esac
