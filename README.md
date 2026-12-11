# 小熊咖啡 `new_coffee`

手冲咖啡全双工 AI 实时教练。后端为 FastAPI 中继，接入 **Lizi Omni 开放平台（WMP2 全双工语音 / 视频 / ARKit 口型）**，结合 **单节点状态机深度融合视觉工作流**、**本地 Mac CPU YOLO11n 动态器具追踪** 与 **WebGPU 3D 小熊沉浸舞台**，支持随时语音打断、语音回退与 `1280×720` 舞台合成录屏。

```text
┌──────────────────────────┐  WMP2 over WSS（一次性凭证） ┌──────────────────────────────┐
│ api.lizilizi.com         │ ◄──────────────────────────► │ new_coffee FastAPI 中继      │
│ Lizi Omni 全双工模型     │  POST /client_secrets        │ • API Key 仅后端持有         │
│ Opus 语音 · H.264 视频   │  wss://…/realtime?token=…    │ • Coach 权威状态机 + 门控    │
│ ARKit-52 口型流          │                              │ • Mac CPU YOLO11n 动态 ROI   │
└──────────────────────────┘                              └──────────────┬───────────────┘
                                                                         │ http://127.0.0.1:18875/stage
                                                                         ▼
                                                          ┌──────────────────────────────┐
                                                          │ WebGPU 3D Bearista 沉浸舞台  │
                                                          │ • 语音/动作同步 + 器具展示   │
                                                          │ • 随时打断 (Barge-in)        │
                                                          │ • 1280×720 舞台合成录屏      │
                                                          └──────────────────────────────┘
```

---

## 一、Mac mini 极速部署（推荐 3 分钟上线）

> **开箱即用**：仓库已内置编译好的 WebGPU 3D 舞台产物（`src/coffee_helper/static/stage-webgpu/`）和本地 CPU 视觉定位模型（`models/roi/yolo11n.onnx`，10 MB）。新 Mac mini **无需独立显卡、无需单独下载模型、无需安装 Node.js**，仅需 **Python 3.10–3.12 + Chrome / Edge** 即可直接运行。

### 1. 前置检查（新 Mac mini）

```bash
# 确认已安装 Python 3.10+（推荐 3.12）
python3 --version || brew install python@3.12
```

### 2. 方式 A：一键部署脚本（推荐）

```bash
git clone https://github.com/Jun-Howie/new_coffee.git
cd new_coffee
./scripts/deploy_mac_mini.sh
```

脚本会自动完成：
1. 创建 `.venv` 并安装全部依赖（含 FastAPI、Uvicorn、WebSockets、OpenCV Headless、NumPy、Pytest）。
2. 校验本地 CPU `models/roi/yolo11n.onnx` 与 WebGPU 舞台资源完整可用。
3. 从 `.env.example` 生成 `.env`（权限 `600`），并交互提示填入 `COFFEE_OMNI_API_KEY`。
4. 交互创建首个登录账号（密码 12–256 位，散列存放在 `runtime/private/auth.sqlite3`）。

如需**展台 Mac mini 开机登录自动常驻启动**，加 `--install-launchagent`：

```bash
./scripts/deploy_mac_mini.sh --user admin --install-launchagent
```

### 3. 方式 B：手动分步部署

```bash
git clone https://github.com/Jun-Howie/new_coffee.git
cd new_coffee

# 1) 创建虚拟环境并安装依赖
python3.12 -m venv .venv
.venv/bin/python -m pip install -e '.[test]'

# 2) 配置 Lizi Omni API Key（从 https://platform.lizilizi.com/playground/ 获取）
cp .env.example .env
chmod 600 .env
# 编辑 .env，填入 COFFEE_OMNI_API_KEY=<你的平台 API Key>

# 3) 创建登录账号（用户名 3–40 位，密码 12–256 位）
.venv/bin/python scripts/manage_users.py admin

# 4) 启动服务
./scripts/run_new_coffee.sh
```

### 4. 打开舞台页面

在 **Chrome / Edge（最新版）** 中打开：

- **主舞台**：[http://127.0.0.1:18875/stage](http://127.0.0.1:18875/stage)
- **纯 3D 舞台演示（不连实时会话）**：[http://127.0.0.1:18875/stage?demo=1](http://127.0.0.1:18875/stage?demo=1)

---

## 二、Mac mini 实机部署必看（防踩坑清单）

1. **必须用 `127.0.0.1` 或 `localhost` 访问**
   - Chrome 仅在安全上下文（`https://`、`127.0.0.1`、`localhost`）开放 **WebGPU（`navigator.gpu`）**、**WebCodecs（`AudioEncoder` / `VideoEncoder`）** 与摄像头/麦克风权限。
   - 不要用明文局域网 IP（如 `http://192.168.x.x:18875/stage`），否则舞台会提示不可用且无法开启音视频。
2. **确保 `api.lizilizi.com` 走直连（不要走代理）**
   - `scripts/run_new_coffee.sh` 已自动设置 `NO_PROXY=api.lizilizi.com,lizilizi.com,.lizilizi.com,127.0.0.1,localhost`。
   - 如果 Mac mini 运行了 Clash / Surge / Shadowrocket 的 **TUN / 增强模式**，请务必在分流规则中加入：
     ```text
     DOMAIN-SUFFIX,lizilizi.com,DIRECT
     ```
     否则链路 RTT 过高会触发自动降级纯语音或连接超时。
3. **macOS 摄像头与麦克风权限**
   - 首次使用时在「系统设置 → 隐私与安全性 → 摄像头 / 麦克风」中勾选 Google Chrome 并重启浏览器。
   - 外接俯拍 USB 摄像头可在舞台左上角「控制面板」下拉切换；开启实测后默认运行本地 CPU YOLO11n 动态器具框选（`动态追踪`），也可随时在预览画布上手动拖拽框选。
4. **常用运维与排障命令**
   - **平滑热重启**（更新代码或 `.env` 后）：
     ```bash
     ./scripts/run_new_coffee.sh --restart
     ```
   - **重置密码 / 新增用户**：
     ```bash
     .venv/bin/python scripts/manage_users.py admin --replace
     ```
   - **管理开机自启（LaunchAgent）**：
     ```bash
     # 查看状态 / 重启 / 卸载
     launchctl print gui/$(id -u)/com.lizilizi.new-coffee
     launchctl kickstart -k gui/$(id -u)/com.lizilizi.new-coffee
     launchctl bootout gui/$(id -u)/com.lizilizi.new-coffee
     ```
   - **日志与录屏位置**（已 `.gitignore`，不进仓库）：
     - 会话事件与视觉轨迹：`runtime/var/sessions/<session_id>/`（`voice-session.jsonl`、`omni-events.jsonl`、`omni-visual.jsonl`）
     - 舞台合成录屏：`runtime/data/recordings/<YYYY-MM-DD>/<用户名>/`

---

## 三、环境变量说明（`.env`）

`run_new_coffee.sh` 优先读取已导出的环境变量，再读取 `.env` 并补齐默认值：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `COFFEE_HOST` | `127.0.0.1` | 监听地址 |
| `COFFEE_PORT` | `18875` | 监听端口（启动脚本固定 `18875`） |
| `COFFEE_ROOT` | `./runtime` | 运行时数据、账号库与录屏根目录 |
| `COFFEE_RTC_PROVIDER` | `omni` | 实时语音提供方（设为 `off` 可关闭语音） |
| `COFFEE_OMNI_API_KEY` | 无（必填） | Lizi 平台 API Key，仅后端用于换取一次性 `client_secret` |
| `COFFEE_OMNI_STAGE` | `1` | 启用沉浸式 3D 舞台与单节点视觉工作流 |
| `COFFEE_OMNI_VIDEO` | `1` | 启用 H.264 视觉上行 |
| `COFFEE_OMNI_LIP_SYNC` | `1` | 启用 ARKit-52 原生口型同步 |
| `COFFEE_OMNI_SKIP_WARMUP` | `1` | 跳过启动预热以加速冷启动 |

---

## 四、前端二次开发与测试验证

仅在修改 `frontend/` 下的 3D 舞台源码时才需要重新构建（需 Node.js `>= 22.13.0` 与 `corepack pnpm`）：

```bash
cd frontend
corepack pnpm install --frozen-lockfile
corepack pnpm run build
```

构建产物会自动写入 `src/coffee_helper/static/stage-webgpu/`。

### 全量测试

```bash
# Python 后端、状态机、门控与 ROI 单测
.venv/bin/python -m pytest -q

# 前端舞台、语音与视觉聚焦单测（无需 GPU）
node --test tests/*.mjs
```

更多接口对照与研发交接文档见 [docs/INTERFACE_AUDIT.md](docs/INTERFACE_AUDIT.md) 与 [docs/CODEX_HANDOFF.md](docs/CODEX_HANDOFF.md)。
