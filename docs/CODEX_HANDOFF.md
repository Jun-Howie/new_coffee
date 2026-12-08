# new_coffee 换机开发交接

更新于 2026-12-08。GitHub 私有仓库为 `Jun-Howie/new_coffee`，开发分支为 `main`，本次交接对应的应用代码提交为 `17b2bf4`。之后的文档提交会改变分支 HEAD。旧电脑原工作目录的 Git HEAD 在迁移时仍为 `20bd785`，当时的工作区改动已包含在 GitHub 的应用代码提交中。新电脑从 GitHub 克隆即可继续。

## 1. 在新电脑启动

以下命令在 macOS 或 Linux 的终端执行。准备 Python 3.12 和有权访问私有仓库的 GitHub 账号。使用隧道时，新机还需要配置 SSH 主机别名 `pro6000d-225`，并有权登录模型服务器。账号库、SSH 私钥、令牌和历史练习录像由各机器自行管理。

```bash
gh repo clone Jun-Howie/new_coffee
cd new_coffee
python3.12 -m venv .venv
.venv/bin/python -m pip install -e '.[test]'
cp .env.example .env
.venv/bin/python scripts/manage_users.py brewer
./scripts/run_new_coffee.sh --tunnel
```

`brewer` 是新建的本地演示用户名。按终端提示设置密码。用支持 WebGPU 的 Chrome 或 Edge 打开舞台，登录后点击「开启语音和摄像头」，允许设备访问，再让滤杯、壶嘴和分享壶同时入镜。[本地手冲舞台](http://127.0.0.1:18875/stage)

- 已有独立 SSH 隧道占用本地 `30015` 时，直接执行 `./scripts/run_new_coffee.sh`。需要重启由该脚本启动的舞台时执行 `./scripts/run_new_coffee.sh --restart`。
- 仓库带有已构建的 WebGPU 舞台，首次运行无需构建前端。仅查看动画时，登录后访问 `/stage?demo=1`。实时语音和视觉使用 `/stage`。
- 若采用直连网关，在本机 `.env` 配置 `COFFEE_OMNI_URL` 和网关要求的 `COFFEE_OMNI_TOKEN`，再执行普通启动命令。隧道模式的默认上游为 `ws://127.0.0.1:30015/v1/realtime`。其他配置见 [README](../README.md)。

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

远端 Lizi Omni 服务负责多模态推理。本仓库包含 FastAPI 中继、业务状态机、前端和舞台资产。旧后端 `coffee-helper-main`、早期独立前端 `coffee-helper-immersive-frontend`、协议参考 `mm-omni-a2a-demo-0.1.26` 都是参考项目；启动当前版本只需要本仓库和可达的 Omni 服务。

## 4. 定位语音失败、静默和节点拒绝

1. **页面打不开**。运行 `curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18875/stage`。未登录时返回 303 是预期结果。连接被拒绝时先检查本地服务。
2. **页面打开，语音接入失败**。隧道模式先运行 `lsof -nP -iTCP:30015 -sTCP:LISTEN`。端口监听只证明本地转发已建立。开启实时会话后查 `session.updated` 和 `session.ready`。视频模式的握手需要在更新配置后送出一帧图像。只看到 `session.created` 时，继续检查配置与首帧。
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

2026-12-08 在原电脑对应用提交 `17b2bf4` 验证通过：Python 1,105 项、根目录 Node 65 项、WebGPU 前端 88 项，共 1,258 项。真实 SSH 隧道上，发送舞台配置及测试图像后收到 `session.ready`。真实麦克风、摄像头、扬声器和一整杯冲煮仍需在新电脑现场验收。

修改业务后在仓库根目录执行下列命令。前端使用 Node.js 22.13 或以上，以及项目锁定的 pnpm 版本。

```bash
.venv/bin/python -m pytest -q
node --test tests/*.mjs
(cd frontend && corepack pnpm install --frozen-lockfile && node --test tests/*.mjs)
```

修改 WebGPU 源码后执行 `(cd frontend && corepack pnpm run build)`，一起提交源码和 `src/coffee_helper/static/stage-webgpu/` 的新构建产物。修改 workflow JSON 后重启 Python 服务，加载新定义。

**新机第一轮验收**：选豆后先用画面确认架滤杯和放滤纸，再口头确认润纸。倒水前问“下一步怎么做”，核对小熊回答且进度保持。要求“再演示一遍”，核对动作仍对应倒润纸水。之后完成加粉、两轮注水、30 秒闷蒸和滴滤。记录该次会话 ID，并核对页面提示、语音提示、轮次和实际动作一致。另测一次全屏切换，观察背景、滤杯和小熊的构图是否发生非预期缩放。
