# 接口对齐审计：`frontend/HANDOFF.md` ↔ `new_coffee`

对照 `frontend/HANDOFF.md` §4.1–§4.5、§6、§7 与本仓库的权威阶段、沉浸式调度层和 `.225` 中继。舞台 API 以 `frontend/src/stage-webgpu/brew-stage.js` 的 `createBrewStage` 为准；运行时页面经 `src/coffee_helper/static/immersive-brew-demo.js` 加载构建产物 `src/coffee_helper/static/stage-webgpu/index.js`。

图例：**对齐** = 契约与实现一致；**调度差异** = 舞台仍接受该参数，业务适配器目前的取值与手册默认路径不同。

## 1. `createBrewStage(host, options)` 生命周期

手册签名：

```js
createBrewStage(hostElement, {
  insetAnchor: 'top-right', // 'top-right' | 'top-left'
  recipe: { grams: 15, rounds: 3, bloomSeconds: 20 },
  paperPhysics: 'rigid',    // 'rigid' | 'cloth'
  fitViewport: true,
})
```

| 契约（HANDOFF §4.1） | `new_coffee` 落点 | 状态 |
| --- | --- | --- |
| `host` 为有尺寸的 `HTMLElement`；内部建 `canvas` 并用 `ResizeObserver` 跟随容器 | `brew-stage.js` 创建 `display:block; width:100%; height:100%` 的 canvas，观察 `host` | 对齐 |
| `ready` → `Promise<{ renderer: 'webgpu' }>`，无 WebGPU 时 reject | `createPourScene` 在 `renderer.backend.isWebGPUBackend` 为假时抛错；`renderer: 'webgl'` 直接抛 `WebGL fallback requested` | 对齐 |
| `resize(width?, height?)` | 有宽高则按设备像素比设置 drawing buffer，否则读 `getBoundingClientRect()` | 对齐 |
| `dispose()` 中止加载、停循环、断观察器、释放 WebGPU 与 canvas | 卸载与 `immersive-brew-demo.dispose()` 都会调用 | 对齐 |
| `getState()` 只读快照：`stageId`、`formation`（A–D）、`flying`、`acting`、`looping`、`canStop`、`inset`、`interactions` | `brew-stage.js` 的 `getState` 字段与手册一致。`looping` / `canStop` 来自 `loopStatus()`：正在中段循环且可见水流 `> 0.001` 时 `canStop` | 对齐 |
| 页面侧另有一层适配器状态 | `createImmersiveStageAdapter().getState()` 返回 `{ stageId, active, blocked, playbackId }`，用于语音页诊断，不替换舞台快照 | 扩展 |

沉浸页调用为 `createBrewStage(host, { fitViewport: true })`。配方克数、轮次和闷蒸秒数改由 Coach 状态里的 `target_pours`、`bloom_seconds`、`remaining` 在 `enterStage` 时传入。

## 2. 十一段 `stageId` 与 `Coach.phase`

`Coach.phase` 定义在 `src/coffee_helper/domain.py` 的 `Phase`。选豆不是枚举成员：`live.choosing_bean` 为真时，快照把可见阶段写成 `choose_bean`。`omni_brew_workflow.BrewWorkflow._projection` 只投影冲煮节点，不拥有选豆。

视觉映射有两处，彼此一致：

- 实时舞台：`src/coffee_helper/static/immersive-stage-adapter.js` 的 `STAGES`
- 语音演示：`src/coffee_helper/rtc_omni.py` 的 `_PHASE_DEMONSTRATION`（未知阶段落到 `place_dripper`；演示工具不含 `idle`）

| `stageId` | 中文 | 阵型 | 自动画中画 | `Coach.phase` / 可见阶段 | `omni_brew_workflow` 节点（running → completed） |
| --- | --- | :---: | --- | --- | --- |
| `idle` | 待机 | A | 无 | `choose_bean`（`choosing_bean`） | 问候工作流 `coffee-greeting` / `hello`，冲煮图尚未启动 |
| `place_dripper` | 放滤杯 | A | 无 | `acquire`、`dripper` | `setup` running → `dripper`；completed → 下一行 |
| `place_paper` | 放滤纸 | A | 无 | `paper` | `paper` running；`setup` completed 也先落到 `paper` |
| `rinse` | 润湿滤纸 | B | `paper_wall` | `rinse` | `rinse` running |
| `discard_rinse` | 倒掉润纸水 | B | 无 | `discard_rinse` | `discard` running；`rinse` completed |
| `add_grounds` | 加入咖啡粉 | C | `coffee_bed` | `grounds` | `grounds` running；`discard` completed |
| `pour` | 注水 | C | `coffee_bed` | `first_pour`、`pouring`、`next_pour` | `start_pour_N` / `pour_N`。`round`：`first_pour` 固定 1；`pouring` 用已完成壶数；`next_pour` 为 `min(rounds, pours+1)` |
| `bloom` | 闷蒸 | C | `coffee_bed` | `wait` | `bloom` running；`pour_1` 结束后进入 `wait` |
| `wait_level` | 等水位 | C | `coffee_bed` | `intermediate_wait` | `low_N` running；非末轮 `pour_N` 结束后 |
| `drawdown` | 滴滤 | C | 无 | `drawdown` | 末轮 `pour_{rounds}` 结束后，或 `finish` running |
| `serve` | 出杯 | D | 无 | `done` | `finish` completed |

`confirm` 不进入上表。适配器把它和断线、画面丢失一起当成硬阻断，舞台停在当前画面并叠 `confirm_lock`。

准备阶段可从 `paper` / `rinse` / `discard` / `grounds` / `start_pour_1` 续跑（`PREPARATION_NODES`）。这些入口仍映射到上表同一 `stageId`，不会另造阶段名。

## 3. `loopMiddle`、收水、`startFrom` 与 `stageKey`

手册 §4.2 / §6：`rinse` 与 `pour` 可 `loopMiddle`；正常停水要先 `await finishCurrentAction()` 再进入等待段；全量状态用 `stageKey` 去重，倒计时只走 `updateTelemetry`。

`immersive-stage-adapter.js` 的 `applyServerState`：

| 参数 | 适配器取值 | 状态 |
| --- | --- | --- |
| `loopMiddle` | `phase === 'pouring' && !hold`。`hold` 来自安全告警、回放告警，或注水阶段仍挂着 `next_ready` / `voice_preparation_pending` / `paper_checked` | 调度差异：舞台对 `rinse` 同样接受 `loopMiddle`；实时调度只在正在注水且未保持时打开中段循环 |
| `startFrom: 'mid_flow'` | `phase === 'pouring'` | 对齐于注水中途接入。润纸阶段当前以 `'begin'` 进入 |
| `startFrom: 'return_only'` | 新鲜的 `rtc_progress.next_action.key === 'return_dripper'` | 对齐于 `discard_rinse` 只放回滤杯 |
| `startFrom: 'begin'` | 其余阶段 | 对齐 |
| `observedPourSeconds` | 仅 `pouring` 且 `step_elapsed` 为有限数时写入 | 对齐于手册「配合 `pour` + `mid_flow`」 |
| `mode` | 有告警或未就绪的注水为 `'hold'`，否则 `'play'` | 对齐于 §6 异常告警切 `hold`，避免边喊停水边播注水 |
| `transition` | `stageKey === null` 时 `'instant'`，之后 `'auto'` | 对齐于首次落地用 instant |
| `stageKey` | `[stageId, round, rounds, mode, loopMiddle, startFrom].join(':')` | 对齐于 §6。`remaining` / `stepElapsed` 不在键内 |
| 优雅收水 | 上一阶段是 `pour` 或 `rinse`，下一阶段是 `bloom` / `wait_level` / `drawdown` / `discard_rinse` 时，先 `finishCurrentAction()` 再 `enterStage` | 对齐。`generation` 令牌挡住收壶期间过期回调 |
| 幂等 | `nextKey === stageKey` 时不调用 `enterStage` | 对齐 |
| `demonstrate()` | 语音「再演示一遍」走 `enterStage`，不改写 `stageKey`，也不改 `Coach.phase` | 扩展。随后 Coach 阶段变化仍会因为键不同而进入 |

`finishCurrentAction()`、`setLoopMiddle(false)` 的舞台语义与手册一致：结束 `rinse` / `pour` 的中段循环并平滑收水，返回当前动作的 Promise。

## 4. 十一种 `setInteraction`、`owner`、硬阻断与画中画

舞台优先级表在 `frontend/src/stage-webgpu/scene/stage-interactions.js` 的 `INTERACTION_SPECS`，与 HANDOFF §4.3 一致。栈按 `owner` 隔离：`clearInteraction(owner)` 只淡出该源。

| `kind` | 优先级 | 默认时长 | 自动停水 | 硬阻断画中画 | 对话 | 适配器 `owner` 与触发 |
| --- | ---: | ---: | --- | --- | --- | --- |
| `confirm_lock` | 100 | ∞ | 是 | 是 | 否 | `confirm-lock`。`interrupted`、`connection_gap`、`phase === 'confirm'`，或 `visual_health.status === 'lost'` 且本步未经用户语音确认 |
| `warn_stabilize` | 90 | 5.0 | 是 | 是 | 否 | `safety` 或 `playback-safety`。`tipped` |
| `warn_stop_water` | 80 | 4.8 | 是 | 否 | 否 | `early` / `extra` / `overflow` / `stop_water` |
| `warn_missing_gear` | 75 | 4.8 | 是 | 否 | 否 | `missing_paper` / `missing_grounds` |
| `fix_paper` | 70 | 5.2 | 是 | 否 | 否 | `paper_partial` / `paper_fit` / `paper_quality_check`。同时把画中画钉成 `paper_wall` |
| `nod_resume` | 30 | 1.5 | 否 | 否 | 否 | 舞台支持。实时适配器当前不主动发送 |
| `answering` | 25 | 6.6 | 是 | 否 | 是 | `rtc-voice`。有回放且不是教学句、也未被 hold |
| `listening` | 20 | 6.6 | 是 | 否 | 是 | `rtc-voice`。`voiceStatus === 'listening'` / `正在倾听`，或回放 `held`，或用户 `input === 'speaking'` |
| `ask_last_drip` | 15 | 4.5 | 否 | 否 | 否 | `hint`。`timed_finish_hint` 在 `drawdown` 上从无到有 |
| `hint_carafe` | 12 | 3.4 | 否 | 否 | 否 | 舞台支持。实时适配器当前不主动发送 |
| `nudge` | 10 | 3.2 | 否 | 否 | 否 | 舞台支持。实时适配器当前不主动发送 |

五个已接线的 owner：

| `owner` | 职责 | 解除方式 |
| --- | --- | --- |
| `confirm-lock` | 进度确认、断线、画面丢失 | 阻断条件消失后 `clearInteraction('confirm-lock')` |
| `safety` | 视觉安全键（`SAFETY` 表） | 键消失后 `clearInteraction('safety')` |
| `playback-safety` | 同一安全键出现在正在播的口播上 | 口播结束或换句时清除 |
| `rtc-voice` | 听 / 答 | 教学句、待机、会话不活跃时清除。清掉 `safety` 后语音层还在 |
| `hint` | 末滴询问 | 短时自动淡出（未 `held`） |

`setHardBlocked(blocked)` 与 `confirm_lock` 同时置位。阻断期间递增 `generation`、清空 `stageKey`，不再 `enterStage`，避免断线重连把动画打乱。

`setInset` 与四级仲裁（`detail-inset.js` 的 `resolveInsetState`）：

| 级别 | 条件 | 结果 |
| --- | --- | --- |
| P0 | `setHardBlocked(true)`、器具飞跃，或交互为 `confirm_lock` / `warn_stabilize` | 画中画隐藏 |
| P1 | `setInset(preset, { mode: 'pinned' })` | 钉住的预设压过对话。适配器在 `fix_paper` 时钉 `paper_wall`，解除后 `setInset(null, { mode: 'auto' })` |
| P2 | `listening` / `answering` 且未钉住 | 按对话权重淡出 |
| P3 | 阶段编排 | `rinse` → `paper_wall`；`add_grounds` / `pour` / `bloom` / `wait_level` → `coffee_bed` |

`preset` 只接受 `'paper_wall' | 'coffee_bed' | null`。停靠角为 `'top-left' | 'top-right'`。

## 5. `highlight`、遥测与 `setMood`

| 契约 | 实现 | 状态 |
| --- | --- | --- |
| `highlight(target, { selection })` 返回布尔。十个目标：`carafe`、`kettle`、`dripper`、`paper`、`mat`、`dock`、`rack`、`pail`、`dose_cup`、`cup` | `scene-controller.js` 的 `targets` 与手册同名。未知目标返回 `false`。`selection: true` 时高亮队列只留最新项 | 对齐 |
| 页面转发 | `immersive-brew-demo.highlight` 在 WebGPU 舞台就绪后调用；舞台未就绪时返回 `false` | 对齐 |
| `updateTelemetry({ remaining, stepElapsed })` 不打断动作 | 适配器每拍把 `state.remaining`、`state.step_elapsed`（有限数）送入。闷蒸剩余也可由工作流投影 `remaining` 提供 | 对齐 |
| `setMood(mood, holdMs = 3600)`：`listening`/`alert`、`happy`、`excited`/`playful`、`warm`、`null`。动作、飞跃或 `speaking > 0` 时手势让位 `Idle`。`holdMs <= 0` 一直保持 | `brew-stage.js` `setMood` 用定时器保持；`immersive-brew-demo` 在舞台就绪后补发缓存的情绪。口播层 `brew-guide.js` 仍调用 `setMood` | 对齐 |

手册 §4.4 的 RMS 门槛仍然有效：`setLipsyncTrack(音轨)` 与 `setSpeaking(level > 0)` 同时成立，分析器才会驱动张嘴。原生 52 维帧是这条路径之上的优先层，见下一节。

事件名 `ready`、`transitionStart`、`transitionEnd`、`actionStart`、`actionEnd`、`beat`、`loopChange`、`insetChange` 仍由舞台发出。沉浸页订阅 `beat`，把 `stageId` 译回旧教学步骤名后交给 `onMotion`。

## 6. 原生口型：`.225` → 五元音

小熊 VRM 只有 `aa` / `ee` / `ih` / `oh` / `ou`。`.225` 下发的是 ARKit 52 维，通道顺序为 `EXP135_BLENDSHAPE_NAMES`（相邻 Left/Right，例如 `mouthSmileLeft` 紧挨 `mouthSmileRight`）。融合链：

```
.225 response.lip.delta
  layout = mouth-native52
  blendshapes[52] 或按 sample_offsets 排成的多帧
        │  rtc_omni.py：response_id 已 retired 则丢弃
        ▼
浏览器 rtc-omni.js → LipTimeline.observe
        │  按 utterance_id 保存 sample_offset
        ▼
AudioContext 输出时钟 → playback.ack played_samples
LipTimeline.sample(utteranceId, playedSamples)
  取 offset ≤ 已播放采样的最新一帧（DAC 采样时钟，不是墙钟）
        │  lipFrame
        ▼
app.js → setLipFrame52(Float32Array(52))
        ▼
lipsync.setLipFrame52 → arkitArrayToVrmVowels
  17 组对称口部特征（左右对取平均）
  → Wᵀ·f − bias（非负）
  → oh/ou 圆唇消歧
  → normalizeVowelAperture（VOWEL_OPEN_COEF）
        ▼
createMultiVowelApplier
  五个元音各自写 morph
  combinedMouthOpenness = min(1, max(aa,ee,ih,oh,ou))
  只写一次闭口描边材质 opacity
```

| 环节 | 位置 | 行为 |
| --- | --- | --- |
| 会话开关 | `omni_lip_sync_enabled()` | `COFFEE_OMNI_LIP_SYNC` 默认开。`0` / `false` / `no` / `off` 关闭。仅当上游 `capabilities.lip_sync` 也为真时，`session.update` 才带 `lip_sync: true` |
| 帧布局 | `lip-timeline.js` | 拒绝非 `mouth-native52`、长度不是 52、偏移回退或非有限数的包。单帧、逐行、扁平 `offsets.length * 52` 都可入缓冲 |
| 时钟 | `rtc-omni.js` `flushAcks` | 用 `getOutputTimestamp` / `currentTime` 确认扬声器已播出的采样，再 `sample()`。未播出的未来帧不会推到脸上 |
| 折叠 | `frontend/src/stage-webgpu/bear/arkit-vowels.js` | `MOUTH_FEATURE_GROUPS` 长度 17，`W` 为 17×5，列顺序 `aa, ee, ih, oh, ou` |
| 闭口线 | `combinedMouthOpenness` + `createMultiVowelApplier` | 五个 preset 共用一块闭口墨线材质。合并开合度后写一次 `opacity`，避免权重为 0 的元音把线涂回不透明 |
| 失败回退 | `response.lip.failed` | 中继仍转发（除非该 `response_id` 已退休）。`LipTimeline` 删掉该 utterance；客户端发出 `blendshapes: null`。`lipsync` 清掉原生目标。此后若仍 `speaking && track`，用分析器 RMS 只驱动 `aa` |
| 过期 | `NATIVE_STALE_SECONDS = 0.35` | 原生帧停更约 0.35 秒后同样回到 RMS，避免嘴停在最后一口形 |
| 打断 | `playback.clear` / `playback.completed` | 清缓冲并发 `blendshapes: null`。`PlaybackInterruption.retired` 最多记 256 个已清除的 `response_id`，之后的 `response.lip.delta` / `response.lip.failed` 不再发给浏览器 |

## 7. 构建与运行红线（HANDOFF §7）

| 红线 | 本仓库现状 | 状态 |
| --- | --- | --- |
| `three` 锁 `0.184.0` | `frontend/package.json` 为 `"three": "0.184.0"`。舞台使用 `three/webgpu` 与 `three/tsl` | 对齐 |
| `build.assetsInlineLimit: 0` | `frontend/vite.config.js`。产物目录是 `src/coffee_helper/static/stage-webgpu/`，不是手册里的 `dist/` | 对齐（输出路径按融合工程改过） |
| 七帧着色器预热，且帧间让出事件循环 | `scene-controller.js` 的 `warmupFrames` 共 7 帧：放杯、润纸、两帧首轮注水、等水位、倒废水、出杯。每帧前 `await new Promise(resolve => setTimeout(resolve, 0))`，让 RTC 采集和 `playback.ack` 插队。预热姿势与顺序不变 | 对齐 |
| WebGPU 需要安全上下文 | `immersive-brew-demo.js`：`isSecureContext && navigator.gpu`。明文局域网 HTTP 不会进 WebGPU | 对齐 |
| 舞台内部不做 WebGL 渲染 | `createPourScene` 发现后端不是 WebGPU 就抛错；`renderer: 'webgl'` 抛错 | 对齐于手册 |
| 页面不回退 WebGL | `!supportsWebGPU()` 或 `stage.ready` reject 时，`createBrewDemo` 设 `dataset.rigStatus = 'unavailable'`，并调用 `onStatus({ status: 'unavailable', fallback: false })`。不创建旧 WebGL rig | 对齐 |
| `AudioContext` 要用户手势后才 `running` | `createLipsync` 在挂轨时 `resume()`。原生口型不依赖分析器，RMS 回退依赖 context 已运行 | 对齐 |
| 画中画尺寸 | 宽为画布 30%，宽高比 1.5，距顶 11%，距左右 2.5% | 对齐 |

首屏在 `ready` resolve 之前会下载资产并跑完 7 帧预热。页面用 `dataset.rigStatus = 'loading'` 撑住这段时间。

## 8. Lizi 开放平台协议对齐

上游客户端在 `src/coffee_helper/rtc_omni.py`，取票客户端在 `src/coffee_helper/omni_platform.py`。正常运行的 HTTP 与 WebSocket 域名固定为 `api.lizilizi.com`，不使用 SSH 隧道或可配置的直连 WebSocket。

| 项 | 规则 |
| --- | --- |
| `COFFEE_OMNI_API_KEY` | 只由后端读取，用于 `POST https://api.lizilizi.com/v1/realtime/client_secrets`。请求体严格为 `{"service_code":"lizi-omni"}`，API Key 不下发给浏览器 |
| 临时凭证 | 每次新连接重新获取，用于 `wss://api.lizilizi.com/v1/realtime?token=…`。不写日志，不跨连接缓存。已送达实时服务兑换的凭证不复用；未兑换前的 503 / 1013 才可在有效期内重试 |
| 本地 relay handle | 浏览器先获取本应用的一次性句柄；真实 `client_secret.value` 只存于后端待兑换状态，不出现在页面响应或应用日志中 |
| `session.init` | 收到 `session.created` 后、`session.update` 前发送。音频为 Opus / 16 kHz / mono / 20 ms / 24 kbps，`use_aec_ref=true`；视频为 H.264 / 960×540 / 最高 1 fps / 400 kbps |
| WMP2 上行 | 麦克风与播放参考使用成对 Opus 帧，摄像头使用 H.264 Annex-B。浏览器与平台先做 `clock.sync`，媒体时间戳对齐后才标记会话可用 |
| `COFFEE_OMNI_LIP_SYNC` | 见 §6。与上游能力位同时为真才请求口型 |
| `COFFEE_OMNI_STAGE` / `COFFEE_OMNI_VIDEO` | 展台默认：原生阶段工具与视频上行打开（`1`） |
| `UPSTREAM_MAX_BYTES` | `2 * 1024 * 1024`（2 MiB）。websockets `max_size` 与浏览器上行长度检查都用这个上限，并对 WMP2 头、流 ID、codec 和 payload 长度做校验 |
| 浏览器套接字 | `scripts/start_server.py` 的 `ws_max_size=2101248`（2 MiB + 4 KiB），容得下同一条 2 MiB 帧 |
| `GuidanceGate` | 把阶段回答绑到已提交的用户输入和新鲜工具结果上。未核对的 `response.utterance` 不转发给浏览器，并记 `coffee.guidance.blocked`，页面收到 `omni_guidance_unverified` 提示。选豆未定时拦截过早的「已经选好」 |
| 退休响应 | `playback.clear` 把 `response_id` 收入 `PlaybackInterruption.retired`。这些 id 上的 `response.lip.delta` 与 `response.lip.failed` 在 `from_service` 里丢掉，避免打断后的口型继续驱动小熊 |
| 工作流权威 | `BrewWorkflow` 只接受当前 `run_id` 的事件。动画和口播不能单独完成节点。视觉投影写回 Coach 之前要经过既有证据规则 |

启动脚本会忽略旧的 `COFFEE_OMNI_URL` / `COFFEE_OMNI_TOKEN`。单元测试仍可显式注入隔离的 legacy 端点来验证历史协议，但这不是生产启动路径。平台连接失败时必须明确终止本轮实时会话，不允许切换到本地 TTS 或预制语音。

阶段权威在 Coach，不在 Omni 文案。`demonstrate_brew_step` 只广播 `stage_demo`，不推进 `Coach.phase`。
