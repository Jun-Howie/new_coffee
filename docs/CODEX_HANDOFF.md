# `new_coffee` 项目交接文档（给 Codex 接手）

## 2026-12-08 换机接手

在新电脑上克隆本仓库，用 Codex 打开仓库根目录。当前 Python 后端在 `src/coffee_helper/`，WebGPU 前端在 `frontend/`，预构建舞台在 `src/coffee_helper/static/stage-webgpu/`。首次启动按 [README](../README.md) 安装 Python 依赖、复制配置模板并创建本机登录账号。使用 SSH 模式时，新机需要有权连接 `pro6000d-225`，再执行 `./scripts/run_new_coffee.sh --tunnel`。

继续修改冲煮流程时，从 `src/coffee_helper/static/workflow.json` 和 `src/coffee_helper/omni_brew_workflow.py` 开始。测试视觉确认和用户说“做好了”两条路径，核对每次推进后的小熊播报与舞台提示。当前版本以克隆得到的 `git log -1` 为准。

## 2026-12-07 历史交接记录

以下路径、测试数量、未提交文件清单和待办均记录于 12 月 7 日，供追溯当时的问题使用。

- **交接时间**：2026-12-07 21:47 (UTC+8)
- **项目目录**：`/Users/junhowie/Desktop/PM/04-应用与演示/餐饮与手冲/new_coffee`
- **Git 分支 / HEAD**：`main` @ `20bd785`
- **架构目标**：**纯 Omni 全双工模型（`.225` 服务器）+ 纯 WebGPU 3D 小熊舞台 + 手冲咖啡制作 Workflow** 的独立精简演示项目（已彻底剥离旧版 KnowLine / Qwen / TTS / ASR / YOLO / WMP2 / WebGL 依赖）。

> **严禁触碰的参考/兄弟目录（只读参考，禁止修改）**
> - `/Users/junhowie/Desktop/PM/04-应用与演示/餐饮与手冲/coffee-helper-immersive-frontend`（纯净 `immersive-frontend@aa9d025` 参考克隆）
> - `/Users/junhowie/Desktop/PM/04-应用与演示/餐饮与手冲/coffee-helper-main`（旧版主仓库）
> - `/Users/junhowie/Desktop/PM/01-RTC服务与SDK/新模型测试/mm-omni-a2a-demo-0.1.26`（`.225` 全双工协议参考 Demo）

---

## 1. 已完成里程碑（Git 历史）

| Commit | 摘要 |
| :--- | :--- |
| `55fb21f` | 从 `coffee-helper` + `immersive-frontend@aa9d025` 搭建 `new_coffee` 基线 |
| `1db3a81` | 后端支持 `COFFEE_OMNI_URL`、Bearer 鉴权（`COFFEE_OMNI_TOKEN`）、原生口型协商（`COFFEE_OMNI_LIP_SYNC`）、`UPSTREAM_MAX_BYTES = 2 MiB`、retired lip 过滤 |
| `c3a2d08` | WebGPU ARKit-52（`EXP135_BLENDSHAPE_NAMES`）→ VRM 5 元音 AEIOU 映射、sample-clock `LipTimeline`、`lipsync.js` 双模（原生口型 + RMS 回退）、Vite 重建 |
| `dc60574` | 补齐 `docs/INTERFACE_AUDIT.md`、`README.md`、`scripts/run_new_coffee.sh` 启动器 |
| `66ba77c` | 后端极简化：删除旧版 `services/` 与 13 个遗留 Python 模块，重建精简 `.venv`（仅保留 7 个核心依赖），修复 17 个基线单测失败 |
| `e415350` | 前端极简化：清理 ~28 MB 旧版 WebGL/WMP2/VoiceQA 静态资产 |
| `bd44a13` | L1–L3 视觉与纠错升级：防未加粉跳注水、960×540 高清摄像头上行（`rtc-omni.js`）、`rollback_brew_step` 口头回退与 `Coach.rewind_preparation()` |
| `6e880af` | 解除实测准备步死锁：`rinse` 改为 `any(rinsing, paper_wet, rinse_discarded)`、`confirm_ms=1000`、放通自然口头推进与早期倒水快进、`GuidanceGate` 放行快速通道已推进回合 |
| `20bd785` | 支持 `"我们/好了/OK/啊/其实"` 前缀、`≤22` 字非冲煮前导短句、ASR 同音（`认识`、`做水/做完`），校准 `grounds_present=0.80`、`surface_low=0.58` |

---

## 2. 当前工作区未提交改动（WIP — 接手先看！）

`git status --short` 显示在 `20bd785` 之后存在 **9 个本地未提交修改**（`+322 / -24`，尚未在本会话审计或提交）：
- `src/coffee_helper/domain.py` (+4)
- `src/coffee_helper/omni_brew_workflow.py` (+31/-...)
- `src/coffee_helper/server.py` (+21/-...)
- `src/coffee_helper/static/app.js` (+9)
- `src/coffee_helper/static/stage-live.css` (+96)
- `src/coffee_helper/static/stage-live.js` (+83)
- `tests/test_core.py` (+37)
- `tests/test_omni_brew_workflow.py` (+18)
- `tests/test_stage_live.mjs` (+47)

**Codex 接手第一步**：先执行 `git diff` 审阅这 9 个文件的改动意图，并重跑全量测试确认通过后再提交。

---

## 3. 核心架构与关键文件地图

### 后端（Python 3.12 / FastAPI / `.venv`）
- `src/coffee_helper/rtc_omni.py`：`.225` 全双工 WebSocket 中继、系统提示词、工具分发（`coffee_state` / `choose_coffee_bean` / `restart_brew` / `confirm_brew_step` / `rollback_brew_step` / `demonstrate_brew_step`）、`GuidanceGate` 安全护栏、快速通道 `committed()`。
- `src/coffee_helper/omni_brew_workflow.py`：提交给 `.225` 的 7 组原生视觉工作流定义（`OBSERVATIONS` 阈值 + `workflow_definition()` 状态图 + `BrewWorkflow` 生命周期与口头覆盖重锚）。
- `src/coffee_helper/spoken_confirmation.py` & `src/coffee_helper/omni_preparation.py`：口头完成声明解析、追问尾句剥离、ASR 同音容错与上下文省略句绑定。
- `src/coffee_helper/domain.py`：`Coach` 冲煮状态机（`confirm_spoken()`、`rewind_preparation()`、视觉/语音冲突校验）。
- `src/coffee_helper/server.py`：FastAPI 路由、登录鉴权（CSRF + Origin 校验）、实时会话与 `/stage` 页面入口。

### 前端（WebGPU Stage + Static Runtime）
- 源码：`frontend/src/stage-webgpu/`（`bear/arkit-vowels.js`、`bear/bearista.js`、`lipsync.js`、`scene-controller.js`）
- 静态运行时：`src/coffee_helper/static/`（`rtc-omni.js` 含 960×540 JPEG 上行、`lip-timeline.js`、`stage-live.js`、`app.js`）
- **前端构建硬红线**：
  1. `frontend/package.json` 中 **`three` 必须锁死在 `"0.184.0"`**（禁止升级）。
  2. `frontend/vite.config.js` 必须保留 **`assetsInlineLimit: 0`**。
  3. 构建命令需带上 Node 22.23.1：
     ```bash
     cd /Users/junhowie/Desktop/PM/04-应用与演示/餐饮与手冲/new_coffee/frontend
     PATH="/Users/junhowie/.nvmd/versions/22.23.1/bin:$PATH" corepack pnpm run build
     ```

### 远端 `.225` 全双工服务端（只读参考）
- SSH：`ssh pro6000d-225`，本地监听 `127.0.0.1:30015`（公网网关 `36.103.198.225:30235`）
- 视觉工作流引擎源码：`/workspace/zjh/lizi-omni-server-55f4e0e/src/mm_omni/workflows/{providers.py,evidence.py,controller.py}`
- 关键特性：常驻 `resident` 视觉观察器仅在 GPU 空闲时运行（15% duty-cycle，礼让前景 Qwen/TTS）；协议原生支持 `provider: {"kind": "client_tool", "tool": "..."}` 接入外部高精度 VLM。

---

## 4. 启动、鉴权与验证命令

### 启动服务与隧道（当前已有常驻进程监听 `18875` 与 `30015`）
```bash
cd /Users/junhowie/Desktop/PM/04-应用与演示/餐饮与手冲/new_coffee
./scripts/run_new_coffee.sh --tunnel
```
- 演示页面：`http://127.0.0.1:18875/stage`
- 登录账号：`admin` / `coffee2026!demo`（鉴权库位于 `runtime/private/auth.sqlite3`；本地实测日志位于 `runtime/var/sessions/<session_id>/`）
- 隧道健康：`curl -s http://127.0.0.1:30015/health`

### 三套自动化测试（`20bd785` 已验证 100% 通过基线）
```bash
cd /Users/junhowie/Desktop/PM/04-应用与演示/餐饮与手冲/new_coffee

# 1. Python 全量单测（基线：1054 passed）
./.venv/bin/pytest -q

# 2. 根目录 Node 单测（注意是 *.mjs，基线：58 passed）
PATH="/Users/junhowie/.nvmd/versions/22.23.1/bin:$PATH" node --test tests/*.mjs

# 3. 前端 Node 单测（基线：88 passed；注：bear-worktop.mjs 为重型 3D 碰撞测试，单跑约 60–140s）
cd frontend && PATH="/Users/junhowie/.nvmd/versions/22.23.1/bin:$PATH" node --test tests/*.mjs
```

### `.225` 实时握手验证要点
- 发送 `rtc_omni.configuration(live, capabilities=...)` 后，因 `video_enabled=True`，收到 `session.updated` 时**必须先发送一帧 `input_video_frame.append`（可用 `rtc_omni._warmup_jpeg()`）**，`.225` 才会返回 `session.ready`。
- 已验证 `20bd785` 的 7 组工作流定义（含 `any` 表达式、`confirm_ms=1000`、`grounds_present=0.80`、`surface_low=0.58`）均秒过握手（`LIVE_225_FLOW_FIX_2_HANDSHAKE_OK`）。

---

## 5. 已知问题与建议后续推进项（Next Priorities）

1. **优先：审阅并收尾当前 9 个未提交 WIP 文件**
   - 核对 `git diff`，跑完三套单测并提交；若改了前端/后端，重启 `run_new_coffee.sh --tunnel` 后再做实测。
2. **SSH 隧道保活防空闲断开**
   - 实测空闲 ~1 小时后 `ssh -N -L 127.0.0.1:30015:... pro6000d-225` 会断连导致浏览器报“语音连接失败”。建议在 `scripts/run_new_coffee.sh` 中给 `ssh` 补上 `-o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o TCPKeepAlive=yes`（或轻量化断线自动重拉）。
3. **消除 `GuidanceGate` 误拦后的静默体验 & `O277` stale-cancel 竞态**
   - 当用户自然追问“下一步”但快速通道未命中、且 `.225` 未主动调用 `coffee_state` 时，`GuidanceGate` 会 `response.cancel` 掐断音频，用户体感为“突然沉默”；
   - 若 `playback.clear` 先于 `error: Cancellation targets a stale response` 到达（见旧日志 `92d250f0` 的 `O276 -> O277`），`handle_cancel_error` 因 `pending_cancels` 已清空会漏过该错误。改造时务必保持 `tests/test_omni_guidance_repetition.py:89` 与 `tests/test_rtc_omni.py:192-212` 守卫不变。
4. **进一步提升视觉判定准确率（长期方案 L4）**
   - 当前 `.225` 常驻 `resident` 视觉模型对白滤纸/透明润纸水/水面回落置信度偏低（`paper_wet ≤ 0.57`、`surface_low ≤ 0.64`）。若后续需要全自动免口头推进，可利用 `.225` 原生 `provider: {"kind": "client_tool", "tool": "..."}` 接入外部高精度 VLM 判定节点。
5. **最新完整实测日志参考**
   - 跑通至第二轮注水的完整会话：`runtime/var/sessions/b7cdc90963cf4ef0ab11ad1d8cc9dae3/`（可结合 `voice-session.jsonl`、`omni-events.jsonl`、`omni-visual.jsonl` 复盘）。
