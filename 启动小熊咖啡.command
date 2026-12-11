#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
"$DIR/scripts/coffee-ctl.sh" open
echo ""
echo "服务已在后台独立运行，可以直接关闭此窗口，服务不会断开。"
