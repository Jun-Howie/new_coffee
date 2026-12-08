# 小熊咖啡 new_coffee

手冲实时教练。权威冲煮进度在本机 Coach，语音和视觉在 `.225` 的 Lizi Omni 全双工服务上，画面是 WebGPU 沉浸舞台上的小熊和九件器具。

```
┌──────────────────────────┐      ws(s)://…/v1/realtime       ┌──────────────────────────────┐
│ .225 Lizi Omni           │ ◄──────────────────────────────► │ new_coffee FastAPI 中继       │
│ 全双工语音 · 视频 · 口型   │  COFFEE_OMNI_URL                 │ 登录、摄像头、同源 WebSocket   │
│ response.lip.delta       │  COFFEE_OMNI_TOKEN（可选 Bearer） │ Coach 权威阶段                │
│ mouth-native52           │                                  │ omni_brew_workflow 视觉投影   │
└──────────────────────────┘                                  │ GuidanceGate 未核对回答不下发 │
                                                              └──────────────┬───────────────┘
                                                                             │ 同源 /stage
                                                                             ▼
                                                              ┌──────────────────────────────┐
                                                              │ immersive-frontend           │
                                                              │ WebGPU 3D 舞台 · 11 个阶段    │
                                                              │ ARKit 52 → aa/ee/ih/oh/ou    │
                                                              │ 无 WebGPU 时标记不可用，不回退 WebGL │
                                                              └──────────────────────────────┘
```

换机启动、冲煮流程、日志排查和现场验收见 [Codex 开发交接文档](docs/CODEX_HANDOFF.md)。接口对照见 [docs/INTERFACE_AUDIT.md](docs/INTERFACE_AUDIT.md)。

## 环境

- Python 3.12（`pyproject.toml` 声明 `>=3.10`，本机按 3.12 建虚拟环境）
- Node.js `>= 22.13.0`
- `corepack pnpm`（`frontend/package.json` 的 `packageManager` 为 pnpm 11）
- 支持 WebGPU 的 Chrome / Edge。页面必须走 `https://` 或 `localhost` / `127.0.0.1`。明文局域网 IP 没有 `navigator.gpu`，舞台标记为不可用，步骤文字和 Omni 语音仍可使用

## 安装

在仓库根目录：

```bash
python3.12 -m venv .venv
.venv/bin/python -m pip install -e '.[test]'
cp .env.example .env
```

本地启动脚本固定使用 `18875`。每次测试都打开同一个[手冲舞台](http://127.0.0.1:18875/stage)。

构建沉浸舞台（产物写入 `src/coffee_helper/static/stage-webgpu/`，并被 Python 静态目录直接提供）：

```bash
cd frontend
corepack pnpm install --frozen-lockfile
corepack pnpm run build
```

## 连接 `.225`

两种方式二选一。路径都必须以 `/v1/realtime` 结尾，不能带 query、fragment 或用户信息。

### 1. SSH 隧道

本机 `30015` 转到 `pro6000d-225` 上的 Omni：

```bash
ssh -N -L 30015:127.0.0.1:30015 pro6000d-225
```

`.env`：

```bash
COFFEE_OMNI_URL=ws://127.0.0.1:30015/v1/realtime
```

或让启动脚本自己建隧道（退出、Ctrl+C 时会关掉 ssh）：

```bash
./scripts/run_new_coffee.sh --tunnel
```

隧道命令是 `ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:30015:127.0.0.1:30015 pro6000d-225`。

### 2. 直连网关

```bash
COFFEE_OMNI_URL=ws://36.103.198.225:30235/v1/realtime
COFFEE_OMNI_TOKEN=<token>
```

`COFFEE_OMNI_TOKEN` 为空时不发送 `Authorization`。口型默认打开（`COFFEE_OMNI_LIP_SYNC=1`），上游宣告 `capabilities.lip_sync` 后才会在 `session.update` 里请求。

## 账号与启动

用户名 3–40 位字母、数字、下划线或短横线，密码 12–256 位。密码只进 `COFFEE_ROOT/private/auth.sqlite3` 的散列，不写进仓库。

```bash
.venv/bin/python scripts/manage_users.py <用户名>
./scripts/run_new_coffee.sh
```

浏览器打开 [http://127.0.0.1:18875/stage](http://127.0.0.1:18875/stage)。未登录会转到登录页。`/stage?demo=1` 是不接实时会话的舞台演示页，同样要先登录。

开始实测后，可以在舞台控制面板框选完整的滤杯、分享壶和壶嘴活动范围。选区用于模型观察，录像仍保留原画。

由启动脚本启动的服务可以用 `./scripts/run_new_coffee.sh --restart` 平滑重启。命令等待 `18875` 上的新实例就绪，SSH 隧道继续运行。

脚本会读 `.env`，且不覆盖已经导出的环境变量，然后补上这些默认值：

| 变量 | 默认 |
| --- | --- |
| `COFFEE_HOST` | `127.0.0.1` |
| `COFFEE_PORT` | `18875` |
| `COFFEE_ROOT` | `<仓库>/runtime` |
| `COFFEE_RTC_PROVIDER` | `omni` |
| `COFFEE_OMNI_URL` | `ws://127.0.0.1:30015/v1/realtime` |
| `COFFEE_OMNI_STAGE` | `1` |
| `COFFEE_OMNI_VIDEO` | `1` |
| `COFFEE_OMNI_LIP_SYNC` | `1` |

没有 `.venv/bin/python` 时脚本会停下并提示创建虚拟环境。账号库里还没有启用用户时，它会提示先跑 `manage_users.py`，然后照常启动服务，方便另开一个终端建账号。

`./scripts/run_new_coffee.sh --help` 查看参数。

## 测试

```bash
.venv/bin/python -m pytest
cd frontend && node --test tests/*.mjs
```

前端也可以用 `corepack pnpm test`，它执行的就是上面的 `node --test`。舞台单测不需要 GPU。

## 现场验收

- [ ] `http://127.0.0.1:18875/stage` 登录后画布铺满容器。缩放窗口时小熊和九件器具不被裁成一条。
- [ ] 开发者工具里舞台宿主为 `data-rig-renderer="webgpu"`。关掉 WebGPU 或用非安全来源打开时，宿主为 `data-rig-status="unavailable"`，不创建 WebGL，服务不报 500。
- [ ] 选豆阶段舞台是 `idle`。滤杯放到分享壶口后进入 `place_dripper`，之后纸、润纸、倒废水、加粉、注水、闷蒸、等水位、滴滤、出杯与 [阶段表](docs/INTERFACE_AUDIT.md) 一致。
- [ ] 注水过程中段循环不断流。正常停水后小熊先收壶，再进入闷蒸，而不是硬切静止帧。
- [ ] 注水中触发停水告警（`owner` 为 `safety`）时水流停下。同时有语音（`rtc-voice`）时，告警解除后倾听或回答还在。
- [ ] 润纸或粉床阶段能看到对应画中画。滤纸告警把 `paper_wall` 钉住。确认锁或断线时画中画关掉。
- [ ] 教练说话时嘴随 `response.lip.delta` 的五元音变化，闭口线只淡出一次。上游发 `response.lip.failed` 或口型中断后，嘴回到音量开合，不卡在半张。
- [ ] `pytest` 与 `node --test tests/*.mjs` 通过。
