#!/usr/bin/env bash
# Turnkey setup script for deploying new_coffee on a fresh Mac mini (Apple Silicon or Intel).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_FRONTEND=0
INSTALL_LAUNCHAGENT=0
INIT_USER=""

usage() {
  cat <<EOF
用法: ./scripts/deploy_mac_mini.sh [选项]

在 Mac mini 上一键初始化 new_coffee 运行环境（Python 虚拟环境、依赖、CPU 视觉模型检查、.env 配置与登录账号）。
仓库已内置 WebGPU 前端构建产物与 models/roi/yolo11n.onnx，默认无需安装 Node.js 或单独下载模型。

选项:
  --user <用户名>         直接创建/检查指定登录账号（3-40 位字母/数字/_/-）
  --build-frontend        重新构建 frontend/ WebGPU 舞台（需 Node >= 22.13 + corepack pnpm）
  --install-launchagent   安装并加载 macOS LaunchAgent，实现登录开机自启
  -h, --help              显示本说明
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --user)
      INIT_USER="${2:-}"
      [[ -n "$INIT_USER" ]] || { echo "缺少 --user 参数值" >&2; exit 2; }
      shift 2
      ;;
    --build-frontend)
      BUILD_FRONTEND=1
      shift
      ;;
    --install-launchagent)
      INSTALL_LAUNCHAGENT=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "未知参数: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

find_python() {
  local cand
  for cand in python3.12 python3.11 python3.10 python3; do
    if command -v "$cand" >/dev/null 2>&1; then
      if "$cand" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1; then
        command -v "$cand"
        return 0
      fi
    fi
  done
  return 1
}

echo "==> [1/5] 检查 Python 解释器 (>= 3.10)..."
if ! PY_BIN="$(find_python)"; then
  echo "未找到 Python 3.10+。请先在 Mac mini 上安装：" >&2
  echo "  brew install python@3.12" >&2
  exit 1
fi
echo "    使用: $PY_BIN ($("$PY_BIN" --version))"

echo "==> [2/5] 创建并安装 .venv 依赖..."
if [[ ! -x "$REPO_ROOT/.venv/bin/python" ]]; then
  "$PY_BIN" -m venv "$REPO_ROOT/.venv"
fi
VENV_PY="$REPO_ROOT/.venv/bin/python"
"$VENV_PY" -m pip install --upgrade pip >/dev/null
"$VENV_PY" -m pip install -e "$REPO_ROOT[test]"

if [[ "$BUILD_FRONTEND" -eq 1 ]]; then
  echo "==> [2.5/5] 重新构建 WebGPU 前端舞台..."
  (
    cd "$REPO_ROOT/frontend"
    corepack pnpm install --frozen-lockfile
    corepack pnpm run build
  )
fi

echo "==> [3/5] 校验本地 CPU 视觉模型与 WebGPU 静态产物..."
"$VENV_PY" - "$REPO_ROOT" <<'PY'
import sys
from pathlib import Path

root = Path(sys.argv[1])
import cv2, numpy, fastapi, uvicorn, websockets  # noqa: F401
from coffee_helper.roi import Detector

det = Detector()
assert det.available, f"Missing ROI ONNX model: {det.path}"
stage_entry = root / "src/coffee_helper/static/stage-webgpu/index.js"
assert stage_entry.is_file(), f"Missing pre-built WebGPU stage: {stage_entry}"
print(f"    OK: OpenCV {cv2.__version__}, NumPy {numpy.__version__}, ROI={det.path.name}, WebGPU stage ready")
PY

echo "==> [4/5] 检查 .env 配置..."
ENV_FILE="$REPO_ROOT/.env"
if [[ ! -f "$ENV_FILE" ]]; then
  cp "$REPO_ROOT/.env.example" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "    已生成 $ENV_FILE (权限 600)"
fi

API_KEY_SET="$(grep -E '^COFFEE_OMNI_API_KEY=.+' "$ENV_FILE" || true)"
if [[ -z "$API_KEY_SET" ]]; then
  if [[ -n "${COFFEE_OMNI_API_KEY:-}" ]]; then
    "$VENV_PY" - "$ENV_FILE" "$COFFEE_OMNI_API_KEY" <<'PY'
import re, sys
from pathlib import Path
p = Path(sys.argv[1])
val = sys.argv[2].strip()
text = p.read_text(encoding='utf-8')
if re.search(r'^COFFEE_OMNI_API_KEY=.*$', text, re.M):
    text = re.sub(r'^COFFEE_OMNI_API_KEY=.*$', f'COFFEE_OMNI_API_KEY={val}', text, count=1, flags=re.M)
else:
    text = text.rstrip('\n') + f'\nCOFFEE_OMNI_API_KEY={val}\n'
p.write_text(text, encoding='utf-8')
PY
    chmod 600 "$ENV_FILE"
    echo "    已从环境变量写入 COFFEE_OMNI_API_KEY 到 .env"
  elif [[ -t 0 ]]; then
    read -r -s -p "请输入 Lizi Omni COFFEE_OMNI_API_KEY（回车跳过稍后手动填 .env）: " INPUT_KEY
    echo ""
    if [[ -n "$INPUT_KEY" ]]; then
      "$VENV_PY" - "$ENV_FILE" "$INPUT_KEY" <<'PY'
import re, sys
from pathlib import Path
p = Path(sys.argv[1])
val = sys.argv[2].strip()
text = p.read_text(encoding='utf-8')
if re.search(r'^COFFEE_OMNI_API_KEY=.*$', text, re.M):
    text = re.sub(r'^COFFEE_OMNI_API_KEY=.*$', f'COFFEE_OMNI_API_KEY={val}', text, count=1, flags=re.M)
else:
    text = text.rstrip('\n') + f'\nCOFFEE_OMNI_API_KEY={val}\n'
p.write_text(text, encoding='utf-8')
PY
      chmod 600 "$ENV_FILE"
      echo "    已写入 COFFEE_OMNI_API_KEY 到 .env"
    else
      echo "    提醒: 请在启动前编辑 $ENV_FILE 填入 COFFEE_OMNI_API_KEY"
    fi
  else
    echo "    提醒: 请在启动前编辑 $ENV_FILE 填入 COFFEE_OMNI_API_KEY"
  fi
else
  echo "    .env 中已配置 COFFEE_OMNI_API_KEY"
fi

echo "==> [5/5] 检查登录账号..."
mkdir -p "$REPO_ROOT/runtime/var"
USER_COUNT="$("$VENV_PY" - "$REPO_ROOT" <<'PY'
import sqlite3, sys
from pathlib import Path
sys.path.insert(0, str(Path(sys.argv[1]) / "src"))
from coffee_helper.config import ROOT
db = ROOT / "private" / "auth.sqlite3"
if not db.is_file():
    print(0)
    raise SystemExit(0)
con = sqlite3.connect(db)
try:
    row = con.execute("SELECT COUNT(*) FROM users WHERE disabled=0").fetchone()
    print(row[0] if row else 0)
except sqlite3.Error:
    print(0)
finally:
    con.close()
PY
)"

if [[ "$USER_COUNT" == "0" ]]; then
  if [[ -n "$INIT_USER" ]]; then
    "$VENV_PY" "$REPO_ROOT/scripts/manage_users.py" "$INIT_USER"
  elif [[ -t 0 ]]; then
    read -r -p "尚未创建登录账号，请输入要创建的用户名（默认 admin，输入 skip 跳过）: " PROMPT_USER
    PROMPT_USER="${PROMPT_USER:-admin}"
    if [[ "$PROMPT_USER" != "skip" ]]; then
      "$VENV_PY" "$REPO_ROOT/scripts/manage_users.py" "$PROMPT_USER"
    fi
  else
    echo "    提醒: 请运行 .venv/bin/python scripts/manage_users.py admin 创建 12 位以上密码的登录账号"
  fi
else
  echo "    已存在 $USER_COUNT 个可用登录账号"
fi

if [[ "$INSTALL_LAUNCHAGENT" -eq 1 ]]; then
  if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "警告: --install-launchagent 仅支持 macOS，已跳过。" >&2
  else
    PLIST_DIR="$HOME/Library/LaunchAgents"
    PLIST_PATH="$PLIST_DIR/com.lizilizi.new-coffee.plist"
    mkdir -p "$PLIST_DIR" "$REPO_ROOT/runtime/var"
    cat > "$PLIST_PATH" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.lizilizi.new-coffee</string>
  <key>WorkingDirectory</key>
  <string>${REPO_ROOT}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${REPO_ROOT}/scripts/run_new_coffee.sh</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${REPO_ROOT}/runtime/var/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>${REPO_ROOT}/runtime/var/launchd.err.log</string>
</dict>
</plist>
PLIST
    launchctl bootout "gui/$(id -u)/com.lizilizi.new-coffee" >/dev/null 2>&1 || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST_PATH"
    echo "==> 已安装并启动 LaunchAgent: $PLIST_PATH"
  fi
fi

cat <<EOF

==========================================================
new_coffee 部署完成！
启动服务:
  cd "$REPO_ROOT"
  ./scripts/run_new_coffee.sh

浏览器打开（务必使用 127.0.0.1 或 localhost 以启用 WebGPU 与摄像头）:
  http://127.0.0.1:18875/stage
==========================================================
EOF
