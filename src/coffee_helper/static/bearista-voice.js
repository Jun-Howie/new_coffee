/**
 * Bearista anthropomorphic voice synthesis, sound effects, and Golden-15s interactive stage.
 * Automatically yields to live server VoiceQA / TTS audio when in live mode so audio never collides.
 */

export const GOLDEN_OPENINGS = [
  {
    id: 'flavor-bet',
    badge: '方案 1 · 转化率最高',
    title: '风味对赌 + 视觉破冰',
    tagline: '不加一滴糖，3 分钟把酸豆冲出明显回甘',
    triggerHint: '视觉识别到你站到吧台前 / 刚碰到豆袋，小熊无需唤醒词直接开聊',
    openingLine: '别看说明书啦，咱先打个赌——你手边这包肯尼亚豆平时喝起来是酸的，但我用声音带你玩个「甜感水位法」，一滴糖不加，3 分钟让你亲手把它冲出明显回甘。你平时喝咖啡是怕酸还是怕苦？',
    bearMood: 'playful',
    interactions: [
      {
        id: 'fear-sour',
        label: '🍋 我比较怕酸',
        userText: '我平时喝咖啡挺怕酸的…',
        reply: '收到，那咱今天就死磕甜感！先帮我把你右手边那个绿色的磨豆机拿起来——',
        latencyMs: 118,
        mood: 'excited',
        badge: '毫秒级接梗 · 锁定甜感水位法',
      },
      {
        id: 'fear-bitter',
        label: '🍫 我比较怕苦',
        userText: '我怕苦，不喜欢焦糊味',
        reply: '懂你！咱控住 90 度水温和三段水位，把焦苦挡在滤纸外面，只萃明亮果甜！先把右手边绿色磨豆机拿起来——',
        latencyMs: 126,
        mood: 'happy',
        badge: '毫秒级接梗 · 锁定低苦高甜',
      },
      {
        id: 'wrong-gear',
        label: '🙈 故意拿错（抓成滤杯）',
        userText: '（顺手抓起了桌上的 V60 滤杯）',
        reply: '哈哈拿反啦，那是滤杯，旁边绿色圆柱才是磨豆机！我眼睛尖着呢，放心交给我！',
        latencyMs: 94,
        mood: 'laugh',
        badge: '视觉秒纠错 · 拟人笑场',
      },
    ],
  },
  {
    id: 'barge-in',
    badge: '方案 2 · 极客/开发者最爱',
    title: '“故意让我插嘴”技术挑战',
    tagline: '全双工打断（Barge-in）+ 实时桌面识物现场验货',
    triggerHint: '手眼被占用场景下，直接把低延迟语音变成可玩出来的“哇塞时刻”',
    openingLine: '待会儿你左手看秤、右手拿 90 度热水，注水多一秒这杯豆子就毁了——普通 AI 反应慢两秒，直接带你翻车。上场前先验验货：桌面上这些家伙事儿，你随便抓一个问我，或者我说话时你随时打断我，看看我能不能零延迟接住你？',
    bearMood: 'proud',
    interactions: [
      {
        id: 'barge-now',
        label: '⚡ 说话中途强行打断',
        userText: '停停停！水一定要 90 度吗？',
        reply: '接住啦！不用死磕 90 度，手边烧开晾一分钟大概 90 到 92 度就行，肯尼亚豆这个温度甜感最炸！',
        latencyMs: 132,
        mood: 'surprised',
        badge: 'Barge-in 全双工打断成功',
      },
      {
        id: 'scan-grinder',
        label: '👁️ 举起绿色磨豆机问它',
        userText: '这是啥？要调刻度吗？',
        reply: '绿色圆柱是磨豆机，我已经帮你预设到 7.0 黄金甜感刻度啦，20 克肯尼亚豆也称好了，等下直接用！',
        latencyMs: 108,
        mood: 'excited',
        badge: '实时识物 · 预设 7.0 刻度',
      },
      {
        id: 'scan-kettle',
        label: '👁️ 举起细嘴手冲壶问它',
        userText: '这壶嘴怎么这么细？',
        reply: '这是细嘴鹅颈壶，专门帮你稳住水流、画圈不冲散粉层。一会儿我喊停你再抬手，稳稳的！',
        latencyMs: 115,
        mood: 'happy',
        badge: '实时识物 · 器具用到再讲',
      },
    ],
  },
  {
    id: 'anti-fail',
    badge: '方案 3 · 高人流快节奏',
    title: '“保命防翻车”痛点直击',
    tagline: '3~4 分钟高密度体验，全程盯盘卡秒喊停',
    triggerHint: '前置新手最经典的“忘倒润纸水”翻车瞬间，一秒建立强掌控感',
    openingLine: '90% 的新手第一次手冲，都会死在温完杯忘了倒水，直接冲出一壶刷锅水。今天我全程给你盯盘、卡秒喊停，你只管动手，有问题随时张嘴问，咱保你一次冲出高甜度！',
    bearMood: 'confident',
    interactions: [
      {
        id: 'check-preset',
        label: '✅ 确认 20g 豆 & 7.0 刻度',
        userText: '豆子和磨豆机都准备好了吗？',
        reply: '早就给你备齐啦！20 克肯尼亚豆、磨豆机刻度 7.0 全都就位，咱们跳过枯燥科普，3 分钟直接出杯！',
        latencyMs: 102,
        mood: 'happy',
        badge: '3~4 分钟高密度流程就绪',
      },
      {
        id: 'guard-rinse',
        label: '🚨 演练“忘倒润纸水”警报',
        userText: '（温完滤纸正准备直接倒粉…）',
        reply: '等等等等！壶里的润纸水还没倒掉呢！先把滤杯提起来把水倒掉，不然这杯可真变刷锅水啦！',
        latencyMs: 89,
        mood: 'surprised',
        badge: '防翻车实时拦截触发',
      },
      {
        id: 'start-fast-brew',
        label: '🚀 直接开冲高甜度手冲',
        userText: '走起，带我冲第一杯！',
        reply: '太棒了！跟我深呼吸，先把分享壶放稳，滤杯居中放上去，我全程给你卡秒！',
        latencyMs: 96,
        mood: 'excited',
        badge: '进入手冲第 1 步',
        jumpToStep: 0,
      },
    ],
  },
];

export const BEAR_POKE_LINES = [
  {text: '嘿嘿别戳我耳朵啦，痒！咱们继续把这杯肯尼亚冲出蜂蜜甜感吧～', mood: 'laugh'},
  {text: '我一直瞪大眼睛盯着你的滤杯呢，水位一降我马上喊你！', mood: 'excited'},
  {text: '偷偷告诉你，甜感水位法的秘诀就是：前段闷蒸释放香气，中后段稳稳控水位！', mood: 'playful'},
  {text: '手忙脚乱的时候别看屏幕，直接张嘴问我，我耳朵比手还快！', mood: 'confident'},
  {text: '（轻轻晃了晃围裙）今天这杯冲完，你绝对可以发朋友圈炫耀一下！', mood: 'happy'},
];

/** Local sound effects stay disabled alongside the RTC audio transport. */
export function createSoundEffects() {
  const noop = () => {};
  return {setMuted: noop, isMuted: () => true, pop: noop, stepChange: noop,
    bargeIn: noop, giggle: noop, tick: noop, stopCallout: noop, celebrate: noop};
}

/** Only the injected RTC adapter can speak or report playback completion. */
export function createBearistaVoice({voice, canSpeak = () => true} = {}) {
  let enabled = true;
  const allowed = () => enabled && canSpeak();
  return {
    speak(text, options = {}) {
      if (!text || !allowed() || typeof voice?.speak !== 'function') return false;
      try { const result = voice.speak(text, options); result?.catch?.(() => {}); return result; }
      catch (_) { return false; }
    },
    async speakAndWait(text, options = {}) {
      if (!text || !allowed() || typeof voice?.speakAndWait !== 'function') return {reason: 'unavailable'};
      if (options.signal?.aborted) return {reason: 'interrupted'};
      try { return await voice.speakAndWait(text, options); }
      catch (_) { return {reason: options.signal?.aborted ? 'interrupted' : 'failed'}; }
    },
    cancel() { voice?.cancel?.(); },
    isAvailable() { return typeof voice?.speak === 'function' || typeof voice?.speakAndWait === 'function'; },
    canAwait() { return typeof voice?.speakAndWait === 'function'; },
    isEnabled() { return enabled; },
    setEnabled(value) { enabled = Boolean(value); voice?.setEnabled?.(enabled); if (!enabled) voice?.cancel?.(); },
  };
}
