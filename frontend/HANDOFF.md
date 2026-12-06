# Immersive Frontend（WebGPU 3D 手冲舞台）交付与接入指南

> 本文档面向两位读者：
> 1. **开发者**：5 分钟启动试玩，快速了解新前端相比旧前端新增的全部视觉与交互能力；
> 2. **AI 编程工具**：将这套 3D 手冲舞台直接融进目标前端并接入自定义业务逻辑时，作为目录边界、接口契约、调度约定与避坑红线的直接依据。

---

## 1. 快速启动与试玩

### 环境要求
- **Node.js**：`>= 22.13.0`（源码与测试使用原生 `node:test` 及 `import ... with { type: 'json' }`）
- **包管理器**：`pnpm`（推荐 `pnpm@11.x`）
- **浏览器**：支持 WebGPU 的近期 Chrome / Edge，且必须通过 `localhost` 或 **HTTPS** 访问（局域网明文 HTTP 下 `navigator.gpu` 不可用）

### 启动命令
```bash
pnpm install --frozen-lockfile
pnpm dev
```
打开 Vite 输出的 `http://localhost:5173/` 即可试玩。右上角点击「动作控制」展开控制面板。

其他常用命令：
```bash
pnpm test   # 纯 Node 运行舞台状态机、飞跃、画中画仲裁与交互栈回归测试（无需 GPU）
pnpm build  # 生产构建，输出至 dist/
```

试玩页可选 URL 参数：
- `?highlight=carafe`：加载完成后自动高亮指定器具（任意 10 个高亮目标之一）
- `?paperPhysics=cloth`：切换旧版布料滤纸对照（默认使用刚体纸锥）

---

## 2. 新前端核心能力一览

相比旧版分段录屏 / 多机位切镜的 WebGL 演示，新版 WebGPU 舞台提供了一套**连续、声明式、面朝用户的交互式 3D 工作台**：

1. **固定面对面 3-1-3 对称工作台**
   - 主镜头锁定正面面对面构图（`FACE_TO_FACE_VIEW`），不再频繁切镜头。
   - 全套 9 件器具（`carafe`、`dripper`、`paper`、`kettle`、`dock`、`rack`、`pail`、`dose_cup`、`cup`）全流程常驻桌面、互不遮挡，桌面有 4 套标准阵型（`A` / `B` / `C` / `D`）。
2. **任意跨步跳转与无碰撞分层飞跃**
   - 无论顺序推进、跳过多步、回退还是复位，调用 `enterStage()` 即可自动计算当前桌面状态与目标状态的差异（位置、挂载关系、湿纸程度、粉床干湿、分享壶清水/咖啡液位、废水桶液位、品尝杯液位），自动规划抬升-平飞-缓降轨迹并联动小熊引导手势。
3. **11 个声明式冲煮阶段 + 中段无缝循环 + 优雅收壶**
   - 覆盖 `idle` → `place_dripper` → `place_paper` → `rinse` → `discard_rinse` → `add_grounds` → `pour`（支持多轮次 `round: 1..rounds`）→ `bloom` → `wait_level` → `drawdown` → `serve`。
   - `rinse` 与 `pour` 支持 `loopMiddle: true` 在绕圈注水中段无缝循环（期间咖啡液位和粉床湿润度单调推进、不倒放）；检测到用户停水时调用 `finishCurrentAction()` 平滑收水放壶。
   - 支持 `startFrom: 'mid_flow'` + `observedPourSeconds`（识别到用户已在注水时直接从水流中段接入）以及 `discard_rinse` 的 `startFrom: 'return_only'`（仅放回滤杯）。
4. **2 预设无文字画中画特写小窗（PiP）与 4 级优先级仲裁**
   - 两个特写预设：`paper_wall`（滤纸壁与杯沿）和 `coffee_bed`（粉床与水位）。
   - 4 级优先级自动仲裁，隐藏时零额外渲染开销：
     - **P0 硬阻断**：`setHardBlocked(true)`、器具飞跃中、或 `confirm_lock` / `warn_stabilize` 激活 → 强制隐藏；
     - **P1 业务钉住**：`setInset(preset, { mode: 'pinned' })` → 强制显示（或强制隐藏 `preset = null`），**即使在对话中也会保持**；
     - **P2 对话让位**：`listening` / `answering` 激活且未钉住 → 自动平滑淡出；
     - **P3 阶段自动编排**：`rinse` 自动展示 `paper_wall`，`add_grounds` / `pour` / `bloom` / `wait_level` 自动展示 `coffee_bed`。
5. **11 种正交交互叠加 + 多 `owner` 优先级栈**
   - 支持确认锁、安全警告（扶稳器具、停水、缺器具、整理滤纸）、语音对话（答疑、聆听）和轻提示（恢复点头、检查末滴、提醒倒水、轻催促）。
   - **安全截流机制**：当触发带 `stopsWater: true` 的告警或对话交互时，若小熊正在注水/润纸，会自动物理回正壶身、截断水流，解除后平滑恢复。
   - 支持多归属方（`owner`）并发叠加，按优先级自动裁决，互不覆盖。
6. **10 种器具脉冲高亮**
   - 支持对任意器具或陶瓷垫触发背景压暗 + 暖光轮廓 + 扫光脉冲高亮，适合配合语音讲解点名器具。
7. **音频口型同步与待机情绪**
   - 接入 `MediaStreamTrack`（`kind === 'audio'`）实时分析音量驱动小熊嘴部开合，配合 `setMood()` 驱动待机点头/挥手/倾听动作。

> **注意：以下能力已完整实现，但未全部摆在试玩面板 UI 上，接入业务时可直接调用：**
> - 交互叠加：`warn_missing_gear`、`nod_resume`、`nudge`；
> - 中途接入参数：`enterStage('pour', { startFrom: 'mid_flow', observedPourSeconds, loopMiddle: true })`、`enterStage('discard_rinse', { startFrom: 'return_only' })`、`transition: 'fast' | 'instant'`、`mode: 'hold'`；
> - 倒计时遥测：`updateTelemetry({ remaining, stepElapsed })`；
> - 单器具槽位/坐标飞跃：`repositionUtensils({ pail: 'R2', rack: 'R3' })`；
> - 口型与情绪：`setLipsyncTrack(audioTrack)` + `setSpeaking(level)`、`setMood(mood, holdMs)`。

---

## 3. 代码目录与迁移边界（给 AI 融合的直接指引）

如果你使用 AI 工具将本前端融进已有业务前端，请严格按以下三层边界处理文件：

```text
├── index.html
├── package.json                       # 注意 three 必须锁死 0.184.0
├── vite.config.js                     # 注意 assetsInlineLimit: 0
├── src/
│   ├── main.jsx                       # [演示入口] 无需迁入
│   ├── PourPreview.jsx                # [演示面板] 仅作 API 调用参考，用你自己的 UI 替换
│   ├── preview.css                    # [演示样式] 仅作参考
│   └── stage-webgpu/                  # 【核心 3D 引擎目录】
│       ├── index.js                   # 对外导出入口（统一使用 createBrewStage）
│       ├── brew-stage.js              # [原样迁入] 高层业务调度控制器
│       ├── scene-controller.js        # [原样迁入] WebGPU 场景初始化、7 帧预热、高亮目标
│       ├── server-state-adapter.js    # [仅作参考] 原后端状态机适配范例，按你的业务重写
│       ├── scene/                     # [原样迁入·勿乱改] 动作编排、飞跃规划、物理、TSL 着色器、PiP
│       ├── bear/                      # [原样迁入·勿乱改] 小熊模型、骨骼姿态、口型同步、动作数据
│       ├── shared/                    # [原样迁入·勿乱改] paper-timing.js、teaching-pause.js
│       └── assets/                    # [原样迁入·勿乱改] ~59MB 3D 模型（VRM/GLB）、纹理与烘焙数据
└── tests/                             # [建议保留用于验收] Node 回归测试（pnpm test）
```

### AI 融合三原则
1. **原样保留 3D 引擎内核**：`src/stage-webgpu/` 下除 `server-state-adapter.js` 以外的模块（`brew-stage.js`、`scene-controller.js`、`scene/`、`bear/`、`shared/`、`assets/`）请整体迁入、不要擅自重构内部着色器或运动曲线。
2. **只接 `createBrewStage`，不要用 `createRiggedBearista`**：`src/stage-webgpu/index.js` 中仍保留了历史兼容函数 `createRiggedBearista`，新业务请**统一只使用 `createBrewStage`**。
3. **重写业务适配层**：`src/stage-webgpu/server-state-adapter.js` 绑定的是旧后端的 `Coach.snapshot()` 字段，仅供学习调度模式（见第 6 节），请基于你自己的业务状态机编写新的调度模块。

---

## 4. `createBrewStage` 接口速查

### 4.1 初始化与生命周期

```js
import { createBrewStage } from './stage-webgpu/index.js';

const stage = createBrewStage(hostElement, {
  insetAnchor: 'top-right',                           // 'top-right' | 'top-left'，默认 'top-right'
  recipe: { grams: 20, rounds: 3, bloomSeconds: 30 }, // 冲煮默认配方参数
  paperPhysics: 'rigid',                              // 'rigid'（默认） | 'cloth'
  fitViewport: true,                                  // 随容器比例自适应构图，默认 true
});
```

- `hostElement`：挂载容器 `HTMLElement`（需要有明确的宽高；`createBrewStage` 内部会自动创建 `display: block; width: 100%; height: 100%` 的 `<canvas>` 并用 `ResizeObserver` 监听 `hostElement`）。
- `stage.ready`：`Promise<{ renderer: 'webgpu' }>`。**不支持 WebGPU 时会 reject**，调用方务必挂 `.catch(...)` 做降级处理。
- `stage.resize(width?, height?)`：手动同步画布尺寸（正常情况下 `ResizeObserver` 会自动处理）。
- `stage.dispose()`：立即中止加载、取消动画循环、断开观察器并释放 WebGPU 显存与 DOM `<canvas>`。**组件卸载或路由切换时必须调用。**
- `stage.getState()`：返回只读诊断快照：
  ```js
  {
    stageId,      // 当前阶段 ID
    formation,    // 'A' | 'B' | 'C' | 'D'
    flying,       // boolean: 是否正在器具飞跃
    acting,       // boolean: 是否正在播放动作
    looping,      // boolean: 是否处于中段循环
    canStop,      // boolean: 是否可调用 finishCurrentAction 优雅停水
    inset,        // { preset, visible, pinnedMode, pinnedPreset }
    interactions, // string[]: 当前活跃的 interaction owner 列表
  }
  ```

---

### 4.2 阶段与动作控制

#### `stage.enterStage(stageId, options?)`
声明式进入任意冲煮阶段；返回 `Promise<{ reason: 'completed' | 'replaced' | 'interrupted' | 'disposed', stage }>`。

**11 个 `stageId`：**

| `stageId` | 中文含义 | 默认阵型 | 自动画中画 (`P3`) | 说明 |
| --- | --- | :---: | :---: | --- |
| `idle` | 待机 | A | 无 | 呼吸待机，滤杯在暂放架，滤纸平折在纸架 |
| `place_dripper` | 放滤杯 | A | 无 | 从 Y 形暂放架提起滤杯放到分享壶口 |
| `place_paper` | 放滤纸 | A | 无 | 取纸、撑开圆锥、松爪落稳进滤杯 |
| `rinse` | 润湿滤纸 | B | `paper_wall` | 提壶淋湿滤纸；支持 `loopMiddle` 与 `startFrom: 'mid_flow'` |
| `discard_rinse` | 倒掉润纸水 | B | 无 | 提杯倒废水入搪瓷桶并复位；支持 `startFrom: 'return_only'` |
| `add_grounds` | 加入咖啡粉 | C | `coffee_bed` | 粉杯倒粉并轻晃整平粉床 |
| `pour` | 注水 | C | `coffee_bed` | 通过 `round: 1..rounds` 区分首段与后续注水；支持 `loopMiddle`、`mid_flow` |
| `bloom` | 等待闷蒸 | C | `coffee_bed` | 持续等待动作；可用 `remaining` / `updateTelemetry` 同步倒计时 |
| `wait_level` | 等待水位下降 | C | `coffee_bed` | 持续等待动作；用于两段注水之间等待水位回落 |
| `drawdown` | 等待滴滤 | C | 无 | 持续等待动作；观察最后滴滤 |
| `serve` | 滴滤完成·出杯 | D | 无 | 移回滤杯至暂放架、摇匀分享壶、倒入芥末黄品尝杯 |

**`options` 可选参数：**

| 参数 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `mode` | `'play' \| 'hold'` | `'play'` | `'play'` 播放完整动作；`'hold'` 仅飞跃/停在静止态（如告警期间或静态展示） |
| `transition` | `'auto' \| 'fast' \| 'instant'` | `'auto'` | 器具切场飞跃速度；首次初始化建议 `'instant'`，紧急响应可用 `'fast'` |
| `round` | `number` | `1` | 当前注水轮次（用于 `pour` 和 `wait_level`，从 `1` 开始） |
| `rounds` | `number` | `recipe.rounds` (3) | 总注水轮次（`>= 2`） |
| `grams` | `number` | `recipe.grams` (20) | 粉量（克） |
| `bloomSeconds` | `number` | `recipe.bloomSeconds` (30) | 闷蒸总时长（秒） |
| `remaining` | `number` | — | 闷蒸剩余秒数 |
| `startFrom` | `'begin' \| 'mid_flow' \| 'return_only'` | `'begin'` | `'mid_flow'` 用于 `rinse`/`pour` 中途接入；`'return_only'` 用于 `discard_rinse` 仅放回滤杯 |
| `loopMiddle` | `boolean` | `false` | 仅 `rinse` / `pour` 有效；开启后在中段无缝循环，直到调用 `finishCurrentAction()` 或 `setLoopMiddle(false)` |
| `observedPourSeconds` | `number` | — | 配合 `pour` + `startFrom: 'mid_flow'`，按用户已注水秒数同步液位与时间偏移 |

#### 其他动作与阵型方法
- `stage.setLoopMiddle(enabled: boolean)`：动态开启或关闭当前 `rinse` / `pour` 的中段循环（设为 `false` 会平滑进入收水动作）。
- `stage.finishCurrentAction()`：结束当前循环中的 `rinse` / `pour`，平滑收水放壶，返回当前动作完成的 `Promise`。
- `stage.updateTelemetry({ remaining?, stepElapsed? })`：实时更新倒计时/耗时遥测，不打断当前动作。
- `stage.replay(options?)`：以当前 `stageId` 与参数重新播放一次。
- `stage.reset({ transition = 'auto' }?)`：清除所有交互叠加、恢复自动画中画、解除硬阻断并回到 `idle`（阵型 A）。
- `stage.repositionUtensils(targets, { speed = 'normal' | 'fast' }?)`：触发局部器具飞跃。`targets` 可传阵型名 `'A' | 'B' | 'C' | 'D'`，或器具位置映射，如 `{ pail: 'R2', rack: 'R3' }`（语义槽位见 `LANE_SLOTS`：`L3`, `L3_out`, `L2`, `L2_kettle`, `L1`, `L1_dock`, `C0`, `R1`, `R1_cup`, `R2`, `R2_rack`, `R2_out`, `R3`, `R3_pail`, `R3_out`）或自定义坐标 `{ x, y?, z, yaw?, mount? }`。

---

### 4.3 交互叠加、画中画与器具高亮

#### `stage.setInteraction(kind, options?)` / `stage.clearInteraction(owner?)`

```js
stage.setInteraction('warn_stop_water', {
  owner: 'safety',        // 强烈建议按业务信号源命名，默认 'default'
  held: true,             // true 表示持续保持直到 clearInteraction(owner)；false 按默认时长自动淡出
  focusTarget: 'dripper', // 可选，指向某器具（'paper' | 'carafe' | 'dripper' 等）
  duration: 4.8,          // 可选，覆盖默认持续秒数（held: false 时有效）
});

stage.clearInteraction('safety'); // 只淡出该 owner；不传参数则淡出全部交互
```

**11 个 `kind` 及优先级表（数字越大优先级越高）：**

| `kind` | 优先级 | 默认时长(s) | 自动停水 | 硬阻断画中画 | 属于对话 | 典型业务场景 |
| --- | :---: | :---: | :---: | :---: | :---: | --- |
| `confirm_lock` | 100 | `Infinity` | 是 | 是 | 否 | 进度待确认 / 断线重连锁定 |
| `warn_stabilize` | 90 | 5.0 | 是 | 是 | 否 | 器具倾倒/不稳，提示扶稳 |
| `warn_stop_water` | 80 | 4.8 | 是 | 否 | 否 | 注水过早/超量/溢出，提示停水 |
| `warn_missing_gear` | 75 | 4.8 | 是 | 否 | 否 | 缺少滤纸或咖啡粉 |
| `fix_paper` | 70 | 5.2 | 是 | 否 | 否 | 滤纸未贴壁/折叠异常，引导整理 |
| `nod_resume` | 30 | 1.5 | 否 | 否 | 否 | 断线/确认恢复后的点头反馈 |
| `answering` | 25 | 6.6 | 是 | 否 | 是 | AI 教练正在语音答疑 |
| `listening` | 20 | 6.6 | 是 | 否 | 是 | 正在听用户说话 / 画面遮挡等待 |
| `ask_last_drip` | 15 | 4.5 | 否 | 否 | 否 | 滴滤末段询问最后几滴是否落完 |
| `hint_carafe` | 12 | 3.4 | 否 | 否 | 否 | 提醒倒掉分享壶里的润纸水 |
| `nudge` | 10 | 3.2 | 否 | 否 | 否 | 用户停顿较久时的温和提示 |

#### `stage.setHardBlocked(blocked: boolean)`
主动开启/关闭 P0 画中画硬阻断（如确认锁、画面丢失、断线期间）。

#### `stage.setInset(preset, options?)`
- `preset`：`'paper_wall' | 'coffee_bed' | null`
- `options`：`{ mode: 'pinned' | 'auto', anchor?: 'top-left' | 'top-right' }`
  - 钉住特写：`stage.setInset('paper_wall', { mode: 'pinned' })`
  - 强制隐藏：`stage.setInset(null, { mode: 'pinned' })`
  - 交还自动编排：`stage.setInset(null, { mode: 'auto' })`
  - 仅切换停靠角：`stage.setInset(null, { mode: 'auto', anchor: 'top-left' })`

#### `stage.highlight(target, { selection = false }?)`
返回 `boolean`（无效 `target` 返回 `false`）。支持 10 个目标：
`carafe`（分享壶）、`kettle`（手冲壶）、`dripper`（滤杯）、`paper`（滤纸）、`mat`（陶瓷垫）、`dock`（Y 形暂放架）、`rack`（滤纸架）、`pail`（废水桶）、`dose_cup`（粉杯）、`cup`（品尝纸杯）。
- `selection: true`：用于下拉框/快速切换场景，待播队列只保留最新选中项；默认 `false` 按 FIFO 依次播放。

---

### 4.4 语音口型与待机情绪

- `stage.setLipsyncTrack(track)`：传入音频 `MediaStreamTrack`（`track.kind === 'audio'`），传 `null` 断开。
- `stage.setSpeaking(level)`：`level` 为 `0..1` 数值。**必须同时满足 `setLipsyncTrack(有效音轨)` 且 `setSpeaking(level > 0)`，小熊嘴巴才会随音量开合。**
- `stage.setMood(mood, holdMs = 3600)`：
  - 可选值：`'listening'` / `'alert'`（倾听）、`'happy'`（点头）、`'excited'` / `'playful'`（挥手）、`'warm'`（自然待机）、`null`（清除）。
  - `holdMs <= 0` 表示一直保持直到下次覆盖；**当正在播放动作、器具飞跃或 `speaking > 0` 时，情绪手势会自动让位给 `'Idle'`**。

#### 服务端 ARKit 52 权重 → 小熊 VRM 五元音（AEIOU）口型对接

- **模型口型能力**：小熊模型 `src/stage-webgpu/assets/bearista.vrm`（VRM 1.0 `VRMC_vrm`）**本身只提供标准 5 个元音口型预设**：`aa`、`ee`、`ih`、`oh`、`ou`（不含 ARKit 52 个 blendshape）。当前默认实现 `src/stage-webgpu/bear/bearista.js` 仅绑定了 `vrm.expressions.preset.aa` 做音频音量（RMS）驱动。
- **ARKit 52 → AEIOU 转换逻辑（参考 `digital-human-vue`）**：我们的数字人服务下发的是 **ARKit 52 维权重**，转换算法直接参考仓库 `CBMTD/digital-human-vue`（`dev` 分支）：
  - 目录总览：<https://github.com/CBMTD/digital-human-vue/tree/dev/packages/digital-human/src/managers/lip-sync/onnx302/vowels>
  - 核心转换（`arkitVowelsByLearnedMatrix`：52 维 ARKit → 17 维对称口部特征折叠 → 非负线性拟合矩阵 `Wᵀ·f − bias` → `normalizeVowelAperture` 开口归一化 → `{ aa, ee, ih, oh, ou }`）：
    <https://github.com/CBMTD/digital-human-vue/blob/dev/packages/digital-human/src/managers/lip-sync/onnx302/vowels/arkitVowelsLearned.ts>
  - 口形物理描述子提取（`extractMouthShape`，供开口归一化计算当量）：
    <https://github.com/CBMTD/digital-human-vue/blob/dev/packages/digital-human/src/managers/lip-sync/onnx302/vowels/mouthShape.ts>
  - VRM 表达式写入参考（`VrmExpressionDriver` / `VRM_MOUTH_VISEMES`）：
    <https://github.com/CBMTD/digital-human-vue/blob/dev/packages/digital-human/src/managers/lip-sync/onnx302/vowels/vrmExpressionDriver.ts>
- **接入小熊模型时的两个实现注意项**：
  1. **闭口黑线材质共用冲突**：`bearista.vrm` 中 `aa` / `ee` / `ih` / `oh` / `ou` 五个 preset 的 `materialColorBinds` 指向同一个闭口描边材质（用于在张嘴时淡出闭口线）。如果在 `bearista.js` 中扩展绑定全部 5 个元音，**切勿逐个独立写闭口材质的 `opacity`**（否则后写入的 `0` 权重元音会把闭口线重新盖回不透明），而应合并五个元音的开合度（如 `Math.min(1, Math.max(aa, ee, ih, oh, ou))`）统一控制闭口线淡出。
  2. **张嘴幅度微调**：`arkitVowelsLearned.ts` 中的 `VOWEL_OPEN_COEF` 开口当量原为 `claire` 模型标定；套用到小熊模型后若感觉整体张嘴偏大或偏小，只需微调该系数表即可。

---

### 4.5 事件订阅

`const off = stage.on(eventName, handler)`，调用 `off()` 取消订阅。

| 事件名 | Payload 结构 | 触发时机 |
| --- | --- | --- |
| `ready` | `{ renderer: 'webgpu' }` | WebGPU 场景与 7 帧着色器预热全部完成 |
| `transitionStart` | `{ fromStage, movingUtensils: string[], duration: number }` | 器具开始飞跃（仅确实有器具位移时触发） |
| `transitionEnd` | `{ stage, formation }` | 器具飞跃完成，或 `transition: 'instant'` 落地 |
| `actionStart` | `{ stage, round }` | 阶段动作开始播放 |
| `actionEnd` | `{ stage, round, reason }` | 动作结束（`completed` / `replaced` / `interrupted` / `disposed`） |
| `beat` | `{ stage, beatIndex, label }` | 动作推进到新的分镜节拍，可用于同步字幕提示 |
| `loopChange` | `{ looping: boolean, canStop: boolean }` | 中段循环或“可停水收壶”状态变化 |
| `insetChange` | `{ preset: 'paper_wall' \| 'coffee_bed' \| null, visible: boolean }` | 画中画显示状态或预设变化 |

---

## 5. 最小接入示例

```js
// 1. 建议先判断环境，不支持 WebGPU 时不要加载 ~59MB 的舞台模块
const hasWebGPU = window.isSecureContext && Boolean(navigator.gpu);

if (hasWebGPU) {
  const { createBrewStage } = await import('./stage-webgpu/index.js');
  const stage = createBrewStage(document.getElementById('stage-container'), {
    insetAnchor: 'top-left',
    recipe: { grams: 20, rounds: 3, bloomSeconds: 30 },
  });

  const unsubs = [
    stage.on('beat', ({ label }) => console.log('当前动作提示:', label)),
    stage.on('actionEnd', ({ stage: id, reason }) => console.log('动作结束:', id, reason)),
  ];

  try {
    await stage.ready;
    // 首次初始化建议 instant 落地，后续步骤自动飞跃
    await stage.enterStage('place_dripper', { transition: 'instant' });
    // 注水：开启中段循环，等你的业务检测到停水时再调用 stage.finishCurrentAction()
    void stage.enterStage('pour', { round: 1, loopMiddle: true });
  } catch (err) {
    // WebGPU 初始化失败（无显卡适配器等），切回你的降级视图
    console.warn('WebGPU 舞台不可用:', err);
    stage.dispose();
  }

  // 组件卸载 / 路由离开时务必释放
  // for (const off of unsubs) off();
  // stage.dispose();
}
```

> **React 18/19 StrictMode 注意**：开发环境 `useEffect` 会执行 mount → unmount → remount，请像 [src/PourPreview.jsx](src/PourPreview.jsx) 一样用 `let alive = true` 标志并在 cleanup 中调用 `stage.dispose()`，避免创建两个 WebGPU 上下文占用双倍显存。

---

## 6. 用你自己的业务逻辑调度时的 4 条关键约定

原项目的 [src/stage-webgpu/server-state-adapter.js](src/stage-webgpu/server-state-adapter.js) 是一个完整的状态驱动参考范例。写你自己的业务调度层时，建议沿用其中 4 个核心模式：

1. **状态快照幂等去重（防反复打断动画）**
   - 如果你的业务通过 WebSocket / 轮询高频推送全量状态，**不要每次推送都直接调用 `enterStage()`**。请把 `(stageId, round, mode, startFrom, loopMiddle)` 拼成 `stageKey`，只有 `stageKey` 真正变化时才调 `enterStage()`；高频变化的 `remaining` / `stepElapsed` 只走 `updateTelemetry()`。
2. **多源交互必须按 `owner` 隔离**
   - 例如：确认锁用 `'confirm-lock'`、安全纠错用 `'safety'`、语音对话用 `'rtc-voice'`、温和提示用 `'hint'`。这样当安全告警解除调用 `clearInteraction('safety')` 时，正在进行的 `'rtc-voice'` 答疑会自动无缝恢复，而不会被误清。
3. **正常停水 vs 异常告警区别处理**
   - **正常停水进入闷蒸/等水位/滴滤**：先调 `await stage.finishCurrentAction()` 让小熊完整收水放壶，再 `enterStage('bloom')`；并用递增 `token`（如 `handoffToken`）包裹异步回调，防止收壶期间业务又切到新状态时被旧回调覆盖。
   - **异常告警（超量/过早/溢水）**：直接 `setInteraction('warn_stop_water', { owner: 'safety', held: true })` 立即物理截断水流；告警期间若仍处于 `pour` 阶段，切 `enterStage('pour', { mode: 'hold' })` 避免一边提示停水一边继续播放注水演示。
4. **口型同步与音频生命周期**
   - 收到 TTS / RTC 远程音频轨时调用 `setLipsyncTrack(track)`，开始播报时 `setSpeaking(0.55)`，播报结束时 `setSpeaking(0)`。若只有 `setLipsyncTrack` 而 `speaking === 0`，嘴部不会动。

---

## 7. 融合进目标前端时的构建与运行红线

1. **`three` 版本必须锁死 `0.184.0`**
   - 本舞台基于 `three/webgpu` 和 `three/tsl` 节点着色器编写，Three.js 在相邻小版本间经常调整 WebGPU/TSL 内部 API。**迁入目标工程 `package.json` 时请锁死 `"three": "0.184.0"`，切勿随意升级或混用旧版 `three`。**
2. **静态资源体积与 `?url` 导入方式**
   - `src/stage-webgpu/assets/` 总计约 **59MB**（其中 `bearista.vrm` 22MB、`brew-gear.glb` 14MB、`ground-dose.bin.gz` 7.7MB、`geometry.bin` 3.2MB）。
   - `stage-webgpu` 内有 14 处 Vite `?url` 资产导入（分布在 `bearista.js`、`bear-materials.js`、`gear.js`、`studio.js`、`cafe-backdrop.js`、`scale.js`、`geometry.js`），其余使用 `new URL(..., import.meta.url)`。
   - **目标工程若使用 Vite**：保持 `build.assetsInlineLimit: 0`（防止二进制资产被 base64 内联撑爆内存），即可直接工作。
   - **目标工程若使用 Webpack / Next.js / 其他构建工具**：需为 `.vrm` / `.glb` / `.bin` / `.gz` 配置 `asset/resource` 规则，并将 14 处 `?url` 替换为等价的 `new URL(..., import.meta.url).href` 或静态资源引入。
   - 若将打包后的资产托管到独立 CDN/OSS，务必配置 **CORS** 允许页面 `fetch` 加载模型文件；带 hash 的资产可配长期强缓存。
3. **WebGPU 运行条件与降级策略**
   - `createPourScene` 仅支持 WebGPU，**不包含内置 WebGL 降级**（`renderer: 'webgl'` 会直接抛错）。在非 HTTPS、无 WebGPU 浏览器或无 GPU 环境下 `stage.ready` 会 reject，请由目标前端自行决定降级形态。
4. **首屏加载与 Shader 预热体验**
   - `stage.ready` 完成前会完成资产下载 + **7 帧 WebGPU Pipeline 预热**（用于消除首次润纸、注水、倒水时的着色器编译卡顿）。首屏会耗时数秒，请保留合理的 Loading 提示，待 `ready` resolve 后再移除。
5. **口型 `AudioContext` 自动播放限制**
   - `createLipsync` 在挂载音频轨时会创建 `AudioContext` 并尝试 `resume()`。浏览器要求在用户发生过点击/触摸手势后 `AudioContext` 才能进入 `running` 状态。
6. **画面构图与 UI 安全区**
   - 画面中下部为 3-1-3 横排工作台（9 件器具），中上部为小熊主体。
   - 画中画特写小窗固定尺寸为：**宽度占画布 30%，宽高比 1.5（高度 = 宽 / 1.5），距顶 11%，距左或距右 2.5%**（可通过 `insetAnchor: 'top-left' | 'top-right'` 选择停靠哪一侧）。
   - 迁移旧前端的字幕条、操作按钮、摄像头小窗时，请将业务浮层放在画中画的对侧或底部边缘，避免遮挡小熊脸部、桌面器具与特写小窗。

---

## 8. 融合完成后的快速验收清单

迁入目标前端并接上你的业务逻辑后，建议逐项验证：

- [ ] **基础渲染与自适应**：画布铺满目标容器（不是 `300×150`），窗口缩放时小熊与 9 件器具无裁切、无变形。
- [ ] **任意跨步飞跃**：从 `idle` 直接跳到 `pour (round: 2)` 再退回 `rinse` 或 `reset()`，器具无碰撞穿模，液体/粉床状态同步正确。
- [ ] **循环注水与平滑收壶**：`enterStage('pour', { round: 1, loopMiddle: true })` 持续绕圈不卡顿、液位持续上涨；调用 `finishCurrentAction()` 后平滑收水放壶并触发 `actionEnd`。
- [ ] **多 `owner` 交互与安全截流**：注水过程中触发 `setInteraction('warn_stop_water', { owner: 'safety', held: true })`，水流立即停止、壶身回正；同时挂 `owner: 'rtc-voice'` 时，清除 `safety` 后能自动回落到语音交互。
- [ ] **画中画 4 级仲裁**：注水时自动显示 `coffee_bed`；纯对话时自动淡出；`setInset('paper_wall', { mode: 'pinned' })` 对话中保持可见；`setHardBlocked(true)` 或飞跃中强制隐藏。
- [ ] **口型与显存释放**：传入语音轨 + `setSpeaking(0.55)` 小熊嘴部随音量开合；离开页面/热更新时 `dispose()` 正常调用、无持续 RAF 或 WebGPU 显存泄漏。
- [ ] **单元测试**：`pnpm test` 全部通过。
