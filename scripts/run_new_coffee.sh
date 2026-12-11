#!/usr/bin/env bash
# One-command launcher for the new_coffee FastAPI relay.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  cat <<EOF
用法: ./scripts/run_new_coffee.sh [--restart] [--help]

启动 new_coffee。本地舞台固定使用 18875。其余配置优先使用已导出的环境变量，再读取 .env。

  --restart  重启已由本脚本启动的服务，等待 18875 恢复
  --help     显示本说明

默认:
  COFFEE_HOST=127.0.0.1
  COFFEE_PORT=18875
  COFFEE_ROOT=<仓库>/runtime
  COFFEE_RTC_PROVIDER=omni
  COFFEE_OMNI_API_KEY=<平台 API Key，仅保存在本机后端>
  COFFEE_OMNI_STAGE=1
  COFFEE_OMNI_VIDEO=1
  COFFEE_OMNI_LIP_SYNC=1

舞台页面: http://\$COFFEE_HOST:\$COFFEE_PORT/stage
EOF
}

# Read KEY=VALUE lines. Skip comments and refuse to override variables already in the environment.
load_dotenv() {
  local file="$1" line key value last
  [[ -f "$file" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "$line" || "${line:0:1}" == "#" ]] && continue
    if [[ "$line" == export[[:space:]]* ]]; then
      line="${line#export}"
      line="${line#"${line%%[![:space:]]*}"}"
    fi
    [[ "$line" == *=* ]] || continue
    key="${line%%=*}"
    key="${key%"${key##*[![:space:]]}"}"
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    if [[ -n "${!key+x}" ]]; then
      continue
    fi
    value="${line#*=}"
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"
    if [[ ${#value} -ge 2 ]]; then
      last="${value:$((${#value} - 1)):1}"
      if [[ "${value:0:1}" == '"' && "$last" == '"' ]]; then
        value="${value:1:$((${#value} - 2))}"
      elif [[ "${value:0:1}" == "'" && "$last" == "'" ]]; then
        value="${value:1:$((${#value} - 2))}"
      fi
    fi
    printf -v "$key" '%s' "$value"
    export "$key"
  done < "$file"
}

RESTART=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --restart) RESTART=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *)
      echo "未知参数: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

load_dotenv "$REPO_ROOT/.env"

export COFFEE_HOST="${COFFEE_HOST:-127.0.0.1}"
export COFFEE_PORT=18875
export COFFEE_ROOT="${COFFEE_ROOT:-$REPO_ROOT/runtime}"
export COFFEE_RTC_PROVIDER="${COFFEE_RTC_PROVIDER:-omni}"
export COFFEE_OMNI_STAGE="${COFFEE_OMNI_STAGE:-1}"
export COFFEE_OMNI_VIDEO="${COFFEE_OMNI_VIDEO:-1}"
export COFFEE_OMNI_LIP_SYNC="${COFFEE_OMNI_LIP_SYNC:-1}"
export COFFEE_OMNI_SKIP_WARMUP="${COFFEE_OMNI_SKIP_WARMUP:-1}"

# Ensure Lizi Omni traffic bypasses local HTTP/HTTPS proxy env vars.
_LIZI_NO_PROXY="api.lizilizi.com,lizilizi.com,.lizilizi.com,127.0.0.1,localhost"
if [[ -n "${COFFEE_OMNI_URL:-}" ]]; then
  _DIRECT_HOST="${COFFEE_OMNI_URL#*://}"
  _DIRECT_HOST="${_DIRECT_HOST%%/*}"
  _DIRECT_HOST="${_DIRECT_HOST%%:*}"
  if [[ -n "$_DIRECT_HOST" ]]; then
    _LIZI_NO_PROXY="${_LIZI_NO_PROXY},${_DIRECT_HOST}"
  fi
fi
export NO_PROXY="${NO_PROXY:+$NO_PROXY,}$_LIZI_NO_PROXY"
export no_proxy="${no_proxy:+$no_proxy,}$_LIZI_NO_PROXY"

if [[ -z "${COFFEE_OMNI_URL:-}" && -z "${COFFEE_OMNI_API_KEY:-}" ]]; then
  echo "警告: 未配置 COFFEE_OMNI_API_KEY。页面仍会启动，但无法获取 Lizi Omni 临时凭证。" >&2
  echo "      请在 $REPO_ROOT/.env 中配置平台 API Key。" >&2
fi

if [[ "$COFFEE_ROOT" == /* ]]; then
  COFFEE_ROOT_ABS="$COFFEE_ROOT"
else
  COFFEE_ROOT_ABS="$REPO_ROOT/${COFFEE_ROOT#./}"
fi

PYTHON="$REPO_ROOT/.venv/bin/python"
if [[ ! -x "$PYTHON" ]]; then
  echo "未找到虚拟环境解释器: $PYTHON" >&2
  echo "先创建并安装依赖:" >&2
  echo "  python3.12 -m venv .venv && .venv/bin/python -m pip install -e '.[test]'" >&2
  exit 1
fi

if [[ "$RESTART" -eq 1 ]]; then
  exec "$PYTHON" "$REPO_ROOT/scripts/start_server.py" --restart
fi

mkdir -p "$COFFEE_ROOT_ABS"

AUTH_DB="$COFFEE_ROOT_ABS/private/auth.sqlite3"
USER_COUNT="$("$PYTHON" - "$AUTH_DB" <<'PY'
import sqlite3
import sys
from pathlib import Path

path = Path(sys.argv[1])
if not path.is_file():
    print(0)
    raise SystemExit(0)
uri = path.resolve().as_uri() + "?mode=ro"
try:
    con = sqlite3.connect(uri, uri=True)
    try:
        row = con.execute("SELECT COUNT(*) FROM users WHERE disabled=0").fetchone()
    finally:
        con.close()
except sqlite3.Error:
    print(0)
    raise SystemExit(0)
print(row[0] if row else 0)
PY
)"
if [[ "${USER_COUNT:-0}" == "0" ]]; then
  echo "账号库里还没有可用用户（$AUTH_DB）。" >&2
  echo "另开终端创建后再登录 /stage：" >&2
  echo "  $PYTHON $REPO_ROOT/scripts/manage_users.py <用户名>" >&2
  echo "密码 12–256 位。服务仍会启动。" >&2
fi

echo "new_coffee  http://${COFFEE_HOST}:${COFFEE_PORT}/stage"
if [[ -n "${COFFEE_OMNI_URL:-}" ]]; then
  echo "Omni       ${COFFEE_OMNI_URL} (${COFFEE_DIRECT_MEDIA:-wmp2} direct)"
else
  echo "Omni       https://api.lizilizi.com (WMP2)"
fi
echo "数据目录   ${COFFEE_ROOT_ABS}"
cd "$REPO_ROOT"
"$PYTHON" "$REPO_ROOT/scripts/start_server.py"
