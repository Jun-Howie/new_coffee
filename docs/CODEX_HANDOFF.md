# new_coffee 当前开发交接

更新于 2026-12-09。GitHub 私有仓库为 `Jun-Howie/new_coffee`，开发分支为 `main`，当前 Git 基线为 `20bd785`。**本机工作区有 112 项未提交变化（74 项已跟踪修改、5 个旧构建产物删除、38 个新文件），当前精确状态只存在于本机。接手时不要执行 `git reset --hard`、`git checkout -- .`，也不要用重新克隆的仓库覆盖当前目录。**

## 0. 当前开发现场：先完成这件事

### 0.1 当前目标

让浏览器不经 SSH 隧道，直接通过本机 FastAPI 中继连接 Lizi 开放平台：

- 后端用 `.env` 中的 `COFFEE_OMNI_API_KEY` 请求 `POST https://api.lizilizi.com/v1/realtime/client_secrets`；
- 每次连接使用一张新的一次性临时凭证连接 `wss://api.lizilizi.com/v1/realtime?token=…`；
- 上行麦克风使用 Opus、摄像头使用 H.264，媒体协议为 WMP2；
- 不使用本地 TTS、预制语音或其他本地播放兜底；
- 会话最终就绪后，由远端 Omni 的 `coffee_greeting` workflow 主动让小熊询问用户今天想喝哪款咖啡。

鉴权和换票已经跑通。当前尚未完成的是**带摄像头会话的双阶段 `session.ready` 握手真机验收**。

### 0.2 已定位的根因

最近一次旧实现的真实会话为：

`runtime/var/sessions/9f3a06f7eede419ca3f646f633f23bf2`

该会话已经成功连到平台，日志依次出现：

- `coffee.upstream.opened`，建联约 2449.8 ms；
- `session.created`；
- `coffee.configuration.sent`，配置只有 2 个 workflow、14 个节点；
- 两次 `session.updated`；
- 旧客户端提前发送 `coffee.camera.forwarded`，`capture_us=0`；
- 之后约 49 秒没有收到 `session.ready`，最后连接以 1001 关闭。

因此本次问题不是 API Key 未生效，也不是仍在走隧道。旧实现把 H.264 首帧放在了首次 `session.ready` 之前；平台正式 SDK 的相机冷启动顺序是“音频先就绪，再开启视频”，需要两个 readiness barrier。

### 0.3 已写入但尚未加载到当前服务的修复

生产代码已改为下面的顺序：

| 阶段 | 浏览器 / 中继行为 | 平台事件 |
| --- | --- | --- |
| 建联 | `session.init` 仍声明 H.264；首个业务 `session.update` 强制 `video_enabled: false` | `session.created`、`session.updated` |
| 音频屏障 | 收到第一次 `session.ready` 后做时钟同步，启动 AudioWorklet，发送第一对 Opus 麦克风/AEC 包 | 第一次 `session.ready` |
| 开启视频 | 第一包音频建立共享时间轴后，浏览器发送仅含 `video_enabled: true` 的 `session.update`，暂停后续音频并发送一帧 H.264 | `session.updated` |
| 视觉屏障 | 收到第二次 `session.ready` 后恢复连续音频和摄像头，并允许 greeting workflow 启动 | 第二次 `session.ready` |

相关实现：

- `src/coffee_helper/static/rtc-omni.js`：`initialReady`、`audioGateReady`、`videoEnableSent`、`videoGateReady` 和 `maybeStartWmp2()`；
- `src/coffee_helper/rtc_omni.py`：只允许浏览器转发严格的 `session.update {video_enabled}`，并以 `audio_ready` / `video_enable_requested` 区分两次 `session.ready`；
- `tests/test_rtc_omni.mjs`、`tests/test_rtc_omni.py`：已按新握手更新。

**当前 18875 的进程 PID 为 20916，ready 文件时间为 17:38:24；上述核心文件修改时间为 17:43 左右，所以当前进程仍运行旧代码。不要用当前页面是否开口来判断最新修复是否有效，必须先完成测试并重启。**

当前公开健康检查正常：

```json
{"ok":true,"version":"2.1.4-demo.1","omni_warmup":{"status":"ready","elapsed_ms":11896.5,"stage":"ready_without_audio","prefix_ready":true,"ok":true}}
```

### 0.4 当前测试结果

2026-12-09 恢复本机环境后执行了聚焦回归：

```bash
node --test tests/test_rtc_omni.mjs
# 34 passed, 0 failed

.venv/bin/python -m pytest -q tests/test_platform_wmp2_relay.py tests/test_rtc_omni.py
# 414 passed, 2 failed
```

两个失败都在 `tests/test_platform_wmp2_relay.py`，测试仍按旧协议断言，不是两个新的生产异常：

1. `test_platform_relay_initializes_wmp2_and_forwards_binary_and_clock` 仍断言初始 `video_enabled is True`；新协议应为 `False`。
2. `test_platform_updated_before_ready_sends_no_legacy_media[True]` 仍在第一次 `session.ready` 前直接发视频；新协议应先收到第一次 ready，再发一包音频、发送 `video_enabled: true`、发送一帧视频，最后等待第二次 ready。

最新双阶段实现写入前，完整回归曾通过 Python 1,191 项、根目录 Node 83 项、WebGPU 前端 91 项。该数据不能替代本次新握手修改后的完整回归。

### 0.5 接手后严格按此顺序继续

1. 更新 `tests/test_platform_wmp2_relay.py` 的上述两个用例，模拟完整双阶段顺序：
   - 初始配置断言 `video_enabled: false`；
   - 平台发送第一次 `session.ready`；
   - 浏览器完成 `clock.sync`，发第一包 `_audio()`；
   - 浏览器发 `{"type":"session.update","session":{"video_enabled":true}}`；
   - 浏览器发第一包 `_video()`；
   - 断言第二次 ready 前没有 greeting；
   - 平台发送第二个 `session.updated` 和第二次 `session.ready`；
   - 断言此时才收到 `workflow.start` greeting。
2. 重新运行聚焦测试，要求 0 failed：

   ```bash
   node --test tests/test_rtc_omni.mjs
   .venv/bin/python -m pytest -q tests/test_platform_wmp2_relay.py tests/test_rtc_omni.py
   ```

3. 运行完整回归：

   ```bash
   .venv/bin/python -m pytest -q
   node --test tests/*.mjs
   (cd frontend && node --test tests/*.mjs)
   ```

4. 完整回归通过后重启当前服务：

   ```bash
   cd '/Users/junhowie/Desktop/PM/04-应用与演示/餐饮与手冲/new_coffee'
   bash ./scripts/run_new_coffee.sh --restart
   ```

5. 强制刷新 `http://127.0.0.1:18875/stage`，点击开启语音和摄像头。检查新会话日志应出现：第一次 `session.ready` → 首包 WMP2 audio → 浏览器开启 video → 首包 H.264 → 第二次 `session.ready` → greeting workflow → `response.audio.delta` / 播放回执。
6. 现场确认小熊主动说出“今天想喝什么咖啡”或同义自然问法，且音频全部来自远端 Omni。记录会话 ID，以及“WebSocket 打开到第一次可听语音”的耗时。

若第二次 ready 仍不出现，不要继续改 greeting。先在同一会话对齐 `session.update(video_enabled:true)`、第一包音频、第一包 H.264 的顺序与时间戳；只有最终 ready 已出现但没有 `workflow.start` 时，才继续排查 greeting gate。

## 1. 在新电脑启动

以下命令在 macOS 或 Linux 的终端执行。准备 Python 3.12、有权访问私有仓库的 GitHub 账号，以及有 `lizi-omni` 服务权限的 Lizi 开放平台 API Key。本地账号库、API Key 和历史练习录像由各机器自行管理，不进仓库。

```bash
gh repo clone Jun-Howie/new_coffee
cd new_coffee
python3.12 -m venv .venv
.venv/bin/python -m pip install -e '.[test]'
cp .env.example .env
# 编辑 .env，填写 COFFEE_OMNI_API_KEY
.venv/bin/python scripts/manage_users.py brewer
./scripts/run_new_coffee.sh
```

`brewer` 是新建的本地演示用户名。按终端提示设置密码。用支持 WebGPU 的 Chrome 或 Edge 打开舞台，登录后点击「开启语音和摄像头」，允许设备访问，再让滤杯、壶嘴和分享壶同时入镜。[本地手冲舞台](http://127.0.0.1:18875/stage)

- 连接固定走 `https://api.lizilizi.com` / `wss://api.lizilizi.com`，不再开 SSH 隧道。需要重启由该脚本启动的舞台时执行 `./scripts/run_new_coffee.sh --restart`。
- 仓库带有已构建的 WebGPU 舞台，首次运行无需构建前端。仅查看动画时，登录后访问 `/stage?demo=1`。实时语音和视觉使用 `/stage`。
- `.env` 只配置 `COFFEE_OMNI_API_KEY`。后端为每次新连接请求一次 `client_secret`，API Key 不进浏览器，临时凭证不写日志。其他配置见 [README](../README.md)。

## 2. 产品行为与流程

选豆后，从架滤杯开始。**视觉判断当前节点已完成，或用户明确说当前步骤做好了，两种方式都应能推进。** 每次提交后，页面和小熊应提示同一个下一步。用户问“下一步怎么做”时要得到回答并保留进度。用户说“重新演示一遍”时重播当前动作。麦克风静音、恢复和音频播放不应改变演示节点。

| 动作顺序 | workflow 节点 | 现场验收重点 |
| --- | --- | --- |
| 架滤杯 → 放滤纸 | `setup → paper` | 滤杯架稳后提示放纸，放纸后提示润纸 |
| 润纸 → 倒润纸水 → 加粉 | `rinse → discard → grounds` | 分开验证润湿、倒水和加粉。说“滤纸已经润好了”后应提示倒掉润纸水 |
| 首轮起水 → 首轮停水 | `start_pour_1 → pour_1` | 识别起水及停水，首轮停水后开始闷蒸计时 |
| 闷蒸 30 秒 → 后续注水 | `bloom → start_pour_2 → pour_2` | 计时到点提示第二轮起水，轮次与界面一致 |
| 滴滤完成 | `finish` | 两轮配方在第二轮停水后进入滴滤，引导完成出杯 |

[workflow.json](../src/coffee_helper/static/workflow.json) 配置常驻视觉观察器，判断间隔和确认窗口均为 1,000 毫秒。这是配置目标，实际每次判断的时间要以会话日志为准。JSON 模板含第三轮。后端按配方生成实际流程，两轮配方会去掉 `low_3`、`start_pour_3` 和 `pour_3`，并把第二轮停水连接到 `finish`。

## 3. 改动从哪里入手

| 要改或追踪的行为 | 代码入口 |
| --- | --- |
| 视觉问题、阈值、节点条件、下一步文案 | [workflow.json](../src/coffee_helper/static/workflow.json) |
| 配方裁剪、视觉事件映射、口头确认后从当前节点继续 | [omni_brew_workflow.py](../src/coffee_helper/omni_brew_workflow.py) 中的 `workflow_definition`、`BrewWorkflow`、`next_visual_action` |
| 本地权威阶段、轮次、计时与回退 | [domain.py](../src/coffee_helper/domain.py) 的 `Coach`；[server.py](../src/coffee_helper/server.py) 发布状态、记录推进回执 |
| 模型工具的名称、参数、提交结果和回复控制 | [rtc_omni.py](../src/coffee_helper/rtc_omni.py) 的 `session_tools`、`dispatch_tool`、`_confirm_from_tool`。从模型的 `call_id` 追到对应 `tool.result` |
| 区别“已经做好”和“要怎么做” | [spoken_confirmation.py](../src/coffee_helper/spoken_confirmation.py)、[omni_preparation.py](../src/coffee_helper/omni_preparation.py) |
| 浏览器采集与播放、页面提示、全屏、动作衔接 | [rtc-omni.js](../src/coffee_helper/static/rtc-omni.js)、[stage-live.js](../src/coffee_helper/static/stage-live.js)、[stage-live.css](../src/coffee_helper/static/stage-live.css)、[WebGPU 源码](../frontend/src/stage-webgpu/) |

Lizi 开放平台的 Omni 服务负责多模态推理。本仓库包含换票与 FastAPI 中继、WMP2 媒体传输、业务状态机、前端和舞台资产。旧后端 `coffee-helper-main`、早期独立前端 `coffee-helper-immersive-frontend`、协议参考 `mm-omni-a2a-demo-0.1.26` 都是参考项目；启动当前版本只需要本仓库、有效 API Key 和到 `api.lizilizi.com` 的 HTTPS/WSS 连通性。

## 4. 定位语音失败、静默和节点拒绝

1. **页面打不开**。运行 `curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18875/stage`。未登录时返回 303 是预期结果。连接被拒绝时先检查本地服务。
2. **页面打开，语音接入失败**。先确认 `.env` 的 `COFFEE_OMNI_API_KEY` 完整，且本机能通过 HTTPS/WSS 访问 `api.lizilizi.com`。取票失败先看 HTTP 状态和已脱敏的 `error.code`：401 检查 Key，402 检查额度或积分，403 检查账号与 `lizi-omni` 服务权限，503 稍后重试。建联后应依次看到 `session.created`、`session.updated` 和 `session.ready`，且 `session.ready.media_protocol` 为 `wmp2`。只看到 `session.created` 时，检查 `session.init`、`session.update` 和首个 WMP2 媒体包。
3. **说了“做好了”，节点没动**。在同一会话中对齐用户原话、当时阶段、工具参数和返回的 `accepted`、`reason`、`detail`。例如 `step_changed_since_input` 表示说话后节点已改变，有可能视觉已先推进；`unexpected_pour_round` 表示轮次不匹配。再查推进回执，判断本次动作是否已经生效。
4. **摄像头已开但流程卡住**。核对当前节点、画面选区及该节点的观察结果。优先查滤纸是否被挡、倒水动作是否出画，以及滤杯内部和分享壶是否都能看到。若同一动作既触发视觉又收到口头确认，检查是否只推进一次。
5. **用户说话后小熊静默**。先确认语音日志里是否有该轮输入，再看模型回应、`coffee.guidance.blocked`、中断或清空播放事件及浏览器播放回执。已生成回复、被中继拦截、浏览器未播放，分别对应不同修复位置。

日志位于 `<COFFEE_ROOT>/var/sessions/<会话ID>/`。按上述首次安装流程，复制的模板设定 `COFFEE_ROOT=.`，日志在仓库的 `var/sessions/`。未配置该变量且由启动脚本运行时，日志在 `runtime/var/sessions/`。在仓库根目录列出最近会话：

```bash
ls -td ./var/sessions/*/ ./runtime/var/sessions/*/ 2>/dev/null | head -5
```

| 日志 | 先看什么 |
| --- | --- |
| `voice-session.jsonl` | 用户原话、当轮动作、确认结果和口头回执 |
| `omni-events.jsonl` | 会话就绪、workflow 事件、回复结束、拦截或中断 |
| `omni-visual.jsonl` | 当时阶段与远端视觉状态在本地的映射 |
| `rtc-progress.jsonl`、`events.jsonl` | 本地最终提交了哪一步，提交后的阶段和顺序 |

## 5. 验证基线与接手后的第一轮测试

2026-12-08 在原电脑对历史基线 `17b2bf4` 验证通过：Python 1,105 项、根目录 Node 65 项、WebGPU 前端 88 项，共 1,258 项。该数据仅是迁移前基线，不代表当前平台 WMP2 链路已完成真机验收。真实 API Key 换票、麦克风、摄像头、扬声器和一整杯冲煮需在新电脑现场验收。

修改业务后在仓库根目录执行下列命令。前端使用 Node.js 22.13 或以上，以及项目锁定的 pnpm 版本。

```bash
.venv/bin/python -m pytest -q
node --test tests/*.mjs
(cd frontend && corepack pnpm install --frozen-lockfile && node --test tests/*.mjs)
```

修改 WebGPU 源码后执行 `(cd frontend && corepack pnpm run build)`，一起提交源码和 `src/coffee_helper/static/stage-webgpu/` 的新构建产物。修改 workflow JSON 后重启 Python 服务，加载新定义。

**新机第一轮验收**：选豆后先用画面确认架滤杯和放滤纸，再口头确认润纸。倒水前问“下一步怎么做”，核对小熊回答且进度保持。要求“再演示一遍”，核对动作仍对应倒润纸水。之后完成加粉、两轮注水、30 秒闷蒸和滴滤。记录该次会话 ID，并核对页面提示、语音提示、轮次和实际动作一致。另测一次全屏切换，观察背景、滤杯和小熊的构图是否发生非预期缩放。
