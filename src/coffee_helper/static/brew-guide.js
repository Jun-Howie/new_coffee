import {createBrewDemo} from './immersive-brew-demo.js';
import {highlightTargetForPhase, highlightTargetForText} from './immersive-stage-adapter.js';

const $ = id => document.getElementById(id);

function currentAction(state) {
  const marker = state.rtc_progress;
  return marker && marker.phase === state.phase && marker.fresh === true ? marker.next_action : null;
}

export function stepForState(steps, state) {
  const actionStep = {
    check_paper:'rinse', rinse_paper:'rinse', finish_rinse:'rinse',
    discard_rinse:'discard', return_dripper:'discard', check_assembly:'discard',
    add_grounds:'grounds', check_last_drip:'drawdown', drain_wait:'drawdown', serve:'drawdown',
  }[currentAction(state)?.key];
  if (actionStep) return steps.find(step => step.id === actionStep);
  if (state.phase === 'pouring') return steps.find(step => step.id === (state.pours > 1 ? 'next_pour' : 'first_pour'));
  return steps.find(step => step.phases.includes(state.phase)) || steps[0];
}

export function visualHealthMessage(health) {
  if (!health || health.status === 'ok' || !health.reason) return '';
  if (health.status === 'checking') {
    return health.reason === 'judgment_unavailable' ? '正在核实器具…' : '正在重新确认画面…';
  }
  const reason = health.reason;
  if (reason === 'view_occluded') return '滤杯被遮住了，请移开遮挡，让镜头看清滤杯内部。';
  if (reason === 'camera_unavailable') return '摄像头画面已中断，请检查摄像头连接。';
  if (/missing|absent|apparatus/.test(reason)) return '器具离开了画面，请把滤杯和分享壶放回镜头中。';
  if (/timeout|unavailable|model|stale|frame/.test(reason)) return '暂时无法确认画面，请保持镜头稳定，等待重新识别。';
  if (/blur|focus/.test(reason)) return '画面不够清晰，请擦拭镜头并重新对焦。';
  return '镜头位置或画面发生变化，请对准滤杯内部并保持稳定。';
}

function hasCurrentVoiceConfirmation(state) {
  return state.voice_confirmation?.source === 'user'
    && state.voice_confirmation.phase === state.phase;
}

export function guideBlock(state, interrupted = false) {
  if (interrupted) return {
    label: '连接恢复中',
    instruction: '已保留当前步骤，连接恢复后继续。',
    check: '恢复连接后，再根据页面提示确认冲煮进度。',
  };
  if (state.connection_gap || state.phase === 'confirm') return {
    label: '需要你确认',
    instruction: '请先确认当前操作进度，再继续冲煮。',
    check: '使用「冲煮配方、画面来源与手动进度控制」里的手动确认，让咖啡师知道你做到哪一步。',
  };
  if (state.voice_preparation_pending && state.phase === 'first_pour') return {
    label: '已按语音记录加粉',
    instruction: '请确认滤纸已润湿贴合、润纸水已倒掉、滤杯已放回壶口，再开始注水。',
    check: '全部做完后可以说：“滤纸润湿贴好了，润纸水倒掉了，滤杯放回去了。”也可以逐步确认。',
  };
  if (['rinse', 'discard_rinse'].includes(state.phase)) return {
    label: '完成冲煮准备',
    instruction: '润湿并贴好滤纸 → 倒掉润纸水 → 把滤杯放回壶口。',
    check: '全部做完后可以直接说：“滤纸润湿贴好了，润纸水倒掉了，滤杯放回去了。”也可以逐步确认。',
  };
  if (state.visual_health?.status === 'lost' && !hasCurrentVoiceConfirmation(state)) return {
    label: '请调整画面',
    instruction: visualHealthMessage(state.visual_health),
    check: '画面恢复清晰后，助手会继续确认当前步骤。',
  };
  const pending = state.pending_actions || [];
  if (pending.includes('paper_checked')) return {
    label: '等待你的确认',
    instruction: '先检查滤纸已经润湿并撑开，确认后再继续。',
    check: '在环境感知卡点击「滤纸已润湿并撑开」。',
  };
  if (pending.includes('next_ready')) return {
    label: '等待你的确认',
    instruction: '先观察水面。确认水面已经下降后，再继续注水。',
    check: '在环境感知卡点击「水面已下降，可继续」。',
  };
  if (state.phase === 'intermediate_wait') return {
    label: '等待水面下降',
    instruction: '先放下水壶。水面下降后，我会提示你继续注水。',
    check: '观察粉床上方的水面是否已经降下来。',
  };
  if (state.phase === 'drawdown') return {
    label: '等待滴滤',
    instruction: '保持滤杯在壶口，等滴滤结束再移开。',
    check: '让镜头看到滤杯底部；如果看不清，可以手动确认滴滤完成。',
  };
  return null;
}

/** Preview advances only after the RTC line and its demonstration finish. */
export function createAutoPreview({steps, voice, onStep = () => {}, onState = () => {}}) {
  let generation = 0, controller = null, running = false, index = 0, reason = 'idle';
  const state = () => ({running, index, reason});
  function stop(nextReason = 'stopped', {cancel = true} = {}) {
    const wasRunning = running;
    generation += 1; running = false; reason = nextReason;
    controller?.abort(); controller = null;
    if (wasRunning && cancel) voice.cancel?.();
    if (wasRunning) onState(state());
  }
  async function start(from = index) {
    stop('replaced');
    const token = ++generation;
    controller = new AbortController(); const signal = controller.signal;
    index = Math.max(0, Math.min(steps.length - 1, Number(from) || 0));
    running = true; reason = 'running'; onState(state());
    while (running && generation === token && index < steps.length) {
      const step = steps[index], visual = Promise.resolve(onStep(step, index));
      let removeAbort;
      const aborted = new Promise(resolve => {
        const callback = () => resolve({reason: 'interrupted'});
        signal.addEventListener('abort', callback, {once: true});
        removeAbort = () => signal.removeEventListener('abort', callback);
      });
      let result;
      try {
        const audio = voice.speakAndWait(step.bearLine || step.instruction, {signal, key: step.id});
        result = await Promise.race([Promise.resolve(audio).then(async outcome => {
          if (outcome?.reason === 'completed') await visual;
          return outcome;
        }), aborted]);
      } catch (_) { result = {reason: 'failed'}; }
      finally { removeAbort(); }
      if (generation !== token || signal.aborted || !running) return state();
      if (result?.reason !== 'completed') { stop(result?.reason || 'failed'); return state(); }
      index += 1;
    }
    if (generation === token && running) {
      running = false; controller = null; reason = 'completed'; index = steps.length - 1; onState(state());
    }
    return state();
  }
  return {start, stop, state};
}

export async function createBrewGuide() {
  const preview = false;
  const response = await fetch('/static/brew-guide.json?v=2', {credentials: 'same-origin'});
  if (!response.ok) throw Error('教学内容暂时无法加载，请刷新重试。');
  const {steps, recipe = {grams: 15, bloomSeconds: 20, pours: 3}} = await response.json();

  let index = 0;
  let current = steps[0];
  let previousPhase;
  let lastMotionKey = null, lastState = {};
  let completed = false;
  let explanationKind = null;
  let pokeCursor = 0;
  let transitionTimer = null;
  let toastTimer = null;
  let simCountdownInterval = null;
  let confettiTimer = null;
  let playback = null;
  const retiredPlaybacks = new Set();
  function retirePlayback(id) {
    if (!id) return;
    retiredPlaybacks.add(id);
    if (retiredPlaybacks.size > 64) retiredPlaybacks.delete(retiredPlaybacks.values().next().value);
  }
  let selectedGoldenId = null;

  const SPEECH_KEY_MAP = {
    start: {stepId: 'dripper', mood: 'happy', tag: '🎙️ 小熊开场带冲'},
    setup: {stepId: 'dripper', mood: 'warm', tag: '🎙️ 第 1 步 · 摆好器具'},
    setup_wait: {stepId: 'dripper', mood: 'warm', tag: '🎙️ 摆好器具提醒'},
    dripper: {stepId: 'dripper', mood: 'warm', tag: '🎙️ 放稳滤杯'},
    setup_ready: {stepId: 'paper', mood: 'happy', tag: '🎙️ 器具就位 · 准备放滤纸'},
    paper: {stepId: 'paper', mood: 'warm', tag: '🎙️ 第 2 步 · 放入滤纸', paperCue: true},
    paper_check: {stepId: 'paper', mood: 'warm', tag: '🎙️ 检查滤纸', paperCue: true},
    paper_open: {stepId: 'paper', mood: 'playful', tag: '🎙️ 撑开并贴合滤纸', paperCue: true},
    paper_wait: {stepId: 'paper', mood: 'warm', tag: '🎙️ 等待放入滤纸', paperCue: true},
    rinse: {stepId: 'rinse', mood: 'warm', tag: '🎙️ 第 3 步 · 热水润湿滤纸'},
    rinse_wait: {stepId: 'rinse', mood: 'warm', tag: '🎙️ 均匀润湿滤纸'},
    paper_partial: {stepId: 'rinse', mood: 'alert', tag: '🚨 纠错 · 补淋干区滤纸', paperCue: true},
    paper_fit: {stepId: 'paper', mood: 'alert', tag: '🚨 纠错 · 整理内折滤纸', paperCue: true},
    paper_quality_check: {stepId: 'rinse', mood: 'playful', tag: '🎙️ 确认滤纸已贴合'},
    discard_rinse: {stepId: 'discard', mood: 'playful', tag: '🚨 防翻车 · 倒掉润纸水'},
    discard_check: {stepId: 'discard', mood: 'alert', tag: '🚨 再次提醒 · 倒掉润纸水'},
    grounds: {stepId: 'grounds', mood: 'happy', tag: `🎙️ 第 5 步 · 加入 ${recipe.grams}g 咖啡粉`},
    grounds_wait: {stepId: 'grounds', mood: 'warm', tag: '🎙️ 倒入咖啡粉并晃平'},
    first: {stepId: 'first_pour', mood: 'excited', tag: '🎙️ 第 6 步 · 90°C 大水流首次注水'},
    joined: {stepId: 'first_pour', mood: 'excited', tag: '🎙️ 开始第一次注水'},
    first_wait: {stepId: 'first_pour', mood: 'warm', tag: '🎙️ 准备第一次注水'},
    prepared_check: {stepId: 'first_pour', mood: 'playful', tag: '🎙️ 确认准备后开始注水'},
    bloom: {stepId: 'bloom', mood: 'happy', tag: '⏱️ 第 7 步 · 闷蒸倒计时'},
    early: {stepId: 'bloom', mood: 'alert', tag: '🚨 喊停 · 闷蒸尚未结束'},
    ready: {stepId: 'next_pour', mood: 'excited', tag: '🎙️ 闷蒸到点 · 继续注水'},
    late: {stepId: 'next_pour', mood: 'playful', tag: '🎙️ 可以继续下一轮注水啦'},
    next: {stepId: 'next_pour', mood: 'warm', tag: '🎙️ 第 8 步 · 等待水位回落'},
    next_ready: {stepId: 'next_pour', mood: 'excited', tag: '🎙️ 水面已降 · 继续注水'},
    next_check: {stepId: 'next_pour', mood: 'warm', tag: '🎙️ 观察水面下降'},
    pour_long: {stepId: 'next_pour', mood: 'alert', tag: '🚨 留意水量 · 适时停水'},
    drain: {stepId: 'drawdown', mood: 'happy', tag: '🎙️ 第 9 步 · 等待滴滤完成'},
    drain_long: {stepId: 'drawdown', mood: 'warm', tag: '🎙️ 观察滴滤是否完成'},
    done_timer: {stepId: 'drawdown', mood: 'excited', tag: '🏆 即将出杯 · 准备品尝'},
    done: {stepId: 'drawdown', mood: 'excited', tag: '🏆 手冲完成！'},
    overflow: {stepId: null, mood: 'alert', tag: '🚨 紧急喊停 · 水位过高'},
    tipped: {stepId: null, mood: 'alert', tag: '🚨 紧急提醒 · 器具歪倒'},
    missing_paper: {stepId: 'paper', mood: 'alert', tag: '🚨 防翻车 · 还没放滤纸'},
    missing_grounds: {stepId: 'grounds', mood: 'alert', tag: '🚨 防翻车 · 还没加咖啡粉'},
    extra: {stepId: 'drawdown', mood: 'alert', tag: '🚨 喊停 · 已达目标注水轮次'},
    occluded: {stepId: null, mood: 'alert', tag: '👁️ 画面被遮挡 · 请移开遮挡'},
    check_setup: {stepId: 'dripper', mood: 'playful', tag: '👁️ 请调整镜头看清滤杯'},
    voice_qa: {stepId: null, mood: 'happy', tag: '💬 Bearista 实时语音回答'},
  };


  const sfx = {setMuted() {}, celebrate() {}, stepChange() {}, pop() {}, giggle() {}, bargeIn() {}, tick() {}, stopCallout() {}};
  const bearVoice = {speak() {}, cancel() {}, setEnabled() {}, isEnabled() { return false; }, isAvailable() { return false; }, canAwait() { return false; }};
  for (const element of document.querySelectorAll('[data-preview-only]')) {
    element.hidden = !preview;
    if ('disabled' in element) element.disabled = !preview;
  }


  function onModelStatus(value) {
    const status = value?.status;
    const descriptions = {
      loading: '正在加载奶油团子 3D 模型…',
      ready: '奶油团子 3D 手冲台已就绪',
      unavailable: '3D 模型暂不可用；步骤文字与 RTC 语音仍可使用。',
      stopped: '3D 演示已暂停，可重新播放当前动作。',
    };
    if (!Object.hasOwn(descriptions, status)) return;
    const host = $('brewDemo'), label = $('bearModelStatus');
    if (host) {
      host.title = descriptions[status];
      if (host.dataset) host.dataset.modelStatus = status;
      host.setAttribute?.('aria-busy', String(status === 'loading'));
    }
    if (label) { label.textContent = descriptions[status]; label.title = descriptions[status]; }
  }
  onModelStatus({status: 'loading'});
  let lastHighlightTarget = null, lastHighlightAt = 0;
  function maybeHighlight(target) {
    if (!target) return false;
    const now = performance.now();
    if (target === lastHighlightTarget && now - lastHighlightAt < 2500) return false;
    lastHighlightTarget = target;
    lastHighlightAt = now;
    return Boolean(demo.highlight?.(target, {selection: true}));
  }
  const demo = createBrewDemo($('brewDemo'), {
    preview,
    onStatus: onModelStatus,
    onMotion: ({step, context, label, camera}) => {
      renderMotionReadout(step, context);
      const caption = $('demoActionCaption');
      if (caption) caption.textContent = label;
      const shot = $('demoShotTag');
      if (shot) shot.textContent = camera === 'overhead' ? '固定俯拍' : '固定正面';
    },
    onBeat: (beat, playing) => {
      [...$('guideBeats').children].forEach((element, i) => element.classList.toggle('current', i === beat));
      $('guideReplay').textContent = playing ? '↻ 重新演示' : '↻ 重播这一步';
    },
  });

  const autoPreview = createAutoPreview({steps, voice: bearVoice,
    onStep(step, stepIndex) {
      completed = false;
      const motion = selectStep(stepIndex, {}, {replay: true, animateTransition: true, automatic: true});
      $('guideState').textContent = `正在准备 RTC 预演 ${stepIndex + 1}/${steps.length}`;
      return motion;
    },
    onState(state) {
      const button = $('autoVoiceBrewBtn');
      if (button) {
        button.textContent = state.running ? '⏸ 暂停自动预演' : state.reason === 'completed' ? '↻ 重新预演 9 步' : '▶ 从当前步骤自动预演';
        button.setAttribute?.('aria-pressed', String(state.running));
        button.classList?.toggle?.('active', state.running);
      }
      if (!state.running) {
        retirePlayback(playback?.id); playback = null;
        demo.setSpeaking?.(0); demo.setPaperCue?.(false);
        const avatar = $('coffeeAvatar'); if (avatar?.dataset) avatar.dataset.speaking = 'false';
        avatar?.style?.setProperty?.('--mouth-open', '0');
        hideBearToast(); stopSimCountdown(); stopDemo();
        const avatarLabel = $('avatarStateLabel');
        if (avatarLabel) avatarLabel.textContent = state.reason === 'completed' ? '演练完成' : '演练已暂停';
        if (state.reason === 'completed') {
          completed = true; $('guideState').textContent = '9 步预演完成';
          [...$('guideSteps').children].forEach(element => element.classList.add('complete'));
          launchConfetti();
        } else $('guideState').textContent = '自动预演已暂停，可从当前步骤继续';
      }
    },
  });
  const manualSpeak = bearVoice.speak;
  bearVoice.speak = (text, options) => {
    if (preview) autoPreview.stop('interrupted');
    return manualSpeak(text, options);
  };
  const autoButton = $('autoVoiceBrewBtn');
  if (autoButton) {
    autoButton.hidden = !preview; autoButton.disabled = !preview || !bearVoice.canAwait();
    autoButton.onclick = () => {
      if (!preview) return;
      if (autoPreview.state().running) autoPreview.stop('paused');
      else autoPreview.start(completed ? 0 : index);
    };
  }

  function hideBearToast() {
    if (toastTimer) clearTimeout(toastTimer); toastTimer = null;
    const toast = $('bearSpeechToast'); if (toast) toast.hidden = true;
    const bar = $('bearSpeechBar'); if (bar?.dataset) bar.dataset.mode = 'idle';
  }
  function showBearToast(text, holdMs = 3600, tag = 'RTC 语音') {
    hideBearToast();
    const toast = $('bearSpeechToast'), copy = $('bearSpeechToastText');
    if (!toast || !copy) return;
    copy.textContent = text; toast.hidden = false; toast.classList?.add?.('show');
    if ($('bearSpeechTag')) $('bearSpeechTag').textContent = tag;
    if (holdMs !== null) toastTimer = setTimeout(hideBearToast, holdMs);
  }

  function triggerStepTransition(step, stepIdx) {
    const overlay = $('stageTransition');
    const stepCard = $('stepCard');
    if (stepCard?.classList) {
      stepCard.classList.remove?.('step-entering');
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => stepCard.classList.add('step-entering'));
      }
    }
    if (!overlay?.classList) return;
    const numEl = $('transitionStepNum');
    const titleEl = $('transitionStepTitle');
    const gearEl = $('transitionStepGear');
    if (numEl) numEl.textContent = `STEP 0${stepIdx + 1}`;
    if (titleEl) titleEl.textContent = step.title;
    if (gearEl) gearEl.textContent = step.gearUsed || 'Bearista 手冲带练';

    overlay.classList.remove?.('active');
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => overlay.classList.add('active'));
    }
    if (transitionTimer) clearTimeout(transitionTimer);
    transitionTimer = setTimeout(() => {
      overlay.classList.remove?.('active');
    }, 680);
  }

  function launchConfetti() {
    const box = $('stageConfetti');
    if (!box?.replaceChildren) return;
    const items = ['☕', '✨', '🐻', '🍯', '💛', '🌿'];
    const particles = [];
    for (let i = 0; i < 20; i += 1) {
      const span = document.createElement('span');
      span.className = 'confetti-piece';
      span.textContent = items[i % items.length];
      if (span.style) {
        span.style.left = `${6 + (i * 4.7) % 88}%`;
        span.style.animationDelay = `${(i % 6) * 0.11}s`;
        span.style.fontSize = `${16 + (i % 3) * 5}px`;
      }
      particles.push(span);
    }
    box.replaceChildren(...particles);
    if (confettiTimer) clearTimeout(confettiTimer);
    confettiTimer = setTimeout(() => { box.replaceChildren(); confettiTimer = null; }, 2800);
  }

  function stopSimCountdown() {
    if (simCountdownInterval) {
      clearInterval(simCountdownInterval);
      simCountdownInterval = null;
    }
  }

  function updateSweetnessAndJourney(step, stepIdx) {
    const pct = step.sweetnessPercent ?? Math.round(((stepIdx + 1) / steps.length) * 100);
    const pctEl = $('sweetnessPercent');
    const fillEl = $('sweetnessFill');
    const journeyFill = $('journeyProgressFill');
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (fillEl?.style) fillEl.style.width = `${pct}%`;
    if (journeyFill?.style) journeyFill.style.width = `${Math.round(((stepIdx + 1) / steps.length) * 100)}%`;

    const gearTag = $('demoGearTag');
    const gearChip = $('guideGearChip');
    const bearLineEl = $('guideBearLine');
    const liveBloom = !preview && step.id === 'bloom';
    const gear = liveBloom ? '闷蒸倒计时' : step.gearUsed || step.title;
    if (gearTag) gearTag.textContent = gear;
    if (gearChip) gearChip.textContent = `本步器具 · ${gear}`;
    if (bearLineEl) bearLineEl.textContent = liveBloom
      ? '放下水壶，观察粉床排气。按当前配方倒计时，到点我提醒你。'
      : step.bearLine || step.instruction;
  }

  function pokeBearista() {
    if (!preview) return;
    autoPreview.stop('interrupted');
    const line = BEAR_POKE_LINES[pokeCursor % BEAR_POKE_LINES.length];
    pokeCursor += 1;
    sfx.giggle();
    demo.setMood?.(line.mood, 3400);
    showBearToast(line.text, 3800);
    const avatarEl = $('coffeeAvatar');
    if (avatarEl?.classList) {
      avatarEl.classList.remove?.('poked');
      requestAnimationFrame?.(() => avatarEl.classList.add('poked'));
    }
    if (preview) {
      $('voiceQuestion').textContent = '（戳了戳 Bearista 小熊）';
      $('voiceAnswer').textContent = line.text;
    }
    bearVoice.speak(line.text);
  }

  function renderGoldenStage(schemeId, {speak = false} = {}) {
    const scheme = GOLDEN_OPENINGS.find(s => s.id === schemeId) || GOLDEN_OPENINGS[0];
    selectedGoldenId = scheme.id;

    const tabs = $('goldenTabs');
    if (tabs?.children) {
      [...tabs.children].forEach(btn => {
        const active = btn.dataset?.schemeId === scheme.id;
        btn.classList?.toggle?.('active', active);
        btn.setAttribute?.('aria-selected', String(active));
      });
    }

    const badge = $('goldenSchemeBadge');
    const quote = $('goldenQuote');
    const hint = $('goldenTriggerHint');
    const moodBadge = $('goldenMoodBadge');
    const actionsEl = $('goldenActions');
    const feedback = $('goldenFeedback');

    if (badge) badge.textContent = `${scheme.badge} · ${scheme.title}`;
    if (quote) quote.textContent = `“${scheme.openingLine}”`;
    if (hint) hint.textContent = scheme.triggerHint;
    if (moodBadge) moodBadge.textContent = scheme.id === 'flavor-bet' ? '🐻 正在等你打赌…' : scheme.id === 'barge-in' ? '⚡ 随时可以打断我！' : '🛡️ 防翻车盯盘就绪';
    if (feedback) feedback.hidden = true;

    if (actionsEl?.replaceChildren) {
      const buttons = scheme.interactions.map(act => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'golden-action-btn';
        btn.textContent = act.label;
        btn.onclick = () => {
          if (act.mood === 'laugh') sfx.giggle();
          else if (act.id === 'barge-now') sfx.bargeIn();
          else sfx.pop();

          demo.setMood?.(act.mood, 4200);
          showBearToast(act.reply, 4200);
          if (feedback) {
            feedback.hidden = false;
            const fbBadge = $('goldenFeedbackBadge');
            const fbLat = $('goldenFeedbackLatency');
            const fbUser = $('goldenFeedbackUser');
            const fbReply = $('goldenFeedbackReply');
            if (fbBadge) fbBadge.textContent = act.badge;
            if (fbLat) fbLat.textContent = '脚本演练（非实测）';
            if (fbUser) fbUser.textContent = `你：${act.userText}`;
            if (fbReply) fbReply.textContent = `Bearista：${act.reply}`;
          }
          if ($('voiceLatency')) {
            $('voiceLatency').hidden = false;
            $('voiceLatency').textContent = '脚本演练（非实测）';
          }
          if (preview) {
            $('voiceQuestion').textContent = act.userText;
            $('voiceAnswer').textContent = act.reply;
          }
          bearVoice.speak(act.reply);
          if (typeof act.jumpToStep === 'number') {
            if (preview) selectStep(act.jumpToStep, {}, {replay: true, animateTransition: true, speakStep: false});
            $('brewGuide')?.scrollIntoView?.({behavior: 'smooth', block: 'start'});
          }
        };
        return btn;
      });
      actionsEl.replaceChildren(...buttons);
    }

    demo.setMood?.(scheme.bearMood, 3000);
    if (speak) {
      sfx.pop();
      bearVoice.speak(scheme.openingLine);
      showBearToast(scheme.openingLine, 4500);
    }
  }

  function setupGoldenStage() {
    if (!preview) return;
    const tabs = $('goldenTabs');
    if (!tabs?.replaceChildren) return;
    const tabButtons = GOLDEN_OPENINGS.map(scheme => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.role = 'tab';
      btn.className = 'golden-tab-btn';
      btn.dataset.schemeId = scheme.id;
      btn.textContent = scheme.title;
      btn.onclick = () => renderGoldenStage(scheme.id, {speak: true});
      return btn;
    });
    tabs.replaceChildren(...tabButtons);
    renderGoldenStage(GOLDEN_OPENINGS[0].id, {speak: false});

    const speakBtn = $('goldenSpeakBtn');
    if (speakBtn) {
      speakBtn.onclick = () => {
        const scheme = GOLDEN_OPENINGS.find(s => s.id === selectedGoldenId) || GOLDEN_OPENINGS[0];
        sfx.pop();
        demo.setMood?.(scheme.bearMood, 3600);
        showBearToast(scheme.openingLine, 4800);
        bearVoice.speak(scheme.openingLine);
      };
    }
    const bearBtn = $('goldenBearBtn');
    if (bearBtn) bearBtn.onclick = pokeBearista;

    const startBrewBtn = $('goldenStartBrew');
    if (startBrewBtn) {
      startBrewBtn.onclick = () => {
        sfx.stepChange();
        const stage = $('goldenStage');
        if (stage) stage.hidden = true;
        const toggleBtn = $('toggleGoldenStage');
        if (toggleBtn) toggleBtn.setAttribute?.('aria-expanded', 'false');
        if (preview) selectStep(0, {}, {replay: true, animateTransition: true, speakStep: true});
        else showBearToast(current.bearLine || current.instruction, 4200);
        $('brewGuide')?.scrollIntoView?.({behavior: 'smooth', block: 'start'});
      };
    }

    const collapseBtn = $('goldenCollapseBtn');
    const toggleBtn = $('toggleGoldenStage');
    const setStageVisible = visible => {
      const stage = $('goldenStage');
      if (stage) stage.hidden = !visible;
      if (toggleBtn) toggleBtn.setAttribute?.('aria-expanded', String(visible));
    };
    if (collapseBtn) collapseBtn.onclick = () => setStageVisible(false);
    if (toggleBtn) {
      toggleBtn.onclick = () => {
        const stage = $('goldenStage');
        setStageVisible(Boolean(stage?.hidden));
      };
    }
  }

  function explanation(kind) {
    if (preview) autoPreview.stop('interrupted');
    explanationKind = kind;
    const next = steps[index + 1];
    const answers = {
      why: current.reason,
      check: current.check,
      next: next ? `完成当前这一步后，接下来是${next.title}。${next.instruction}` : '完成滴滤后就可以移开滤杯，享用这杯咖啡了。',
    };
    const questions = {why: '为什么这样做？', check: '怎样才算完成？', next: '下一步做什么？'};
    $('guideExplanation').hidden = false;
    $('guideExplanation').textContent = answers[kind];
    $('guideWhy').setAttribute('aria-expanded', 'true');
    if (preview) {
      autoPreview.stop('interrupted');
      sfx.pop();
      demo.setMood?.('happy', 2600);
      $('voiceQuestion').textContent = questions[kind];
      $('voiceAnswer').textContent = answers[kind];
      bearVoice.speak(answers[kind]);
    }
  }

  function motionContext(step, state) {
    const rounds = preview ? recipe.pours : state.target_pours ?? recipe.pours;
    const round = preview ? 2 : state.phase === 'pouring'
      ? state.pours : Math.min(rounds || recipe.pours, (state.pours || 1) + 1);
    const waiting = !preview && (state.phase === 'intermediate_wait' || state.phase === 'drawdown'
      || Boolean(state.pending_actions?.includes('next_ready')));
    return {
      preview, grams: state.dose_grams ?? recipe.grams, bloomSeconds: preview ? recipe.bloomSeconds : state.bloom_seconds, rounds, round, waiting,
      remaining: step.id === 'bloom' && !preview ? state.remaining : undefined,
    };
  }

  function renderMotionReadout(step, {grams, bloomSeconds, round, rounds, remaining, waiting}) {
    const label = $('demoMotionReadout');
    if (!label) return;
    let text = '';
    if (step === 'grounds') text = `配方粉量 ${grams} g`;
    else if (step === 'bloom') {
      const seconds = preview && !Number.isFinite(remaining) ? bloomSeconds : remaining;
      text = Number.isFinite(seconds) ? `闷蒸剩余 ${Math.max(0, Math.ceil(seconds))} 秒` : '';
    } else if (step === 'next_pour' && Number.isFinite(rounds)) {
      text = `第 ${round} / ${rounds} 轮 · ${waiting ? '等待水面下降' : '观察水位与注水'}`;
    } else if (step === 'drawdown' && waiting) text = '观察最后几滴';
    label.textContent = text;label.hidden = !text;
  }

  function playCurrent(state = lastState) {
    return demo.play(current.demo, {context: motionContext(current, state)});
  }

  function selectStep(nextIndex, state = {}, {replay = true, animateTransition = false, speakStep = false, automatic = false} = {}) {
    if (preview && !automatic) autoPreview.stop('step-changed');
    stopSimCountdown();
    index = nextIndex;
    current = steps[index];
    const actionTag = $('demoActionTag');
    if (actionTag) actionTag.textContent = current.title;
    $('guideBeats').replaceChildren(...current.beats.map((beat, i) => {
      const span = document.createElement('span');
      span.textContent = beat;
      span.className = i === 0 ? 'current' : '';
      return span;
    }));
    [...$('guideSteps').children].forEach((element, i) => {
      element.classList.toggle('active', i === index);
      element.classList.toggle('complete', i < index || completed);
      if (i === index) element.setAttribute('aria-current', 'step');
      else element.removeAttribute('aria-current');
    });
    $('guideExplanation').hidden = true;
    $('guideWhy').setAttribute('aria-expanded', 'false');
    explanationKind = null;

    updateSweetnessAndJourney(current, index);

    if (animateTransition) {
      sfx.stepChange();
      triggerStepTransition(current, index);
    }

    const simBar = $('simTimerBar');
    if (simBar) {
      const showSim = preview && ['first_pour', 'next_pour'].includes(current.id);
      simBar.hidden = !showSim;
      const readout = $('simCountdownReadout');
      if (readout) readout.textContent = '注水喊停演练';
    }

    if (preview) {
      $('voiceQuestion').textContent = '';
      $('voiceAnswer').textContent = current.bearLine || `当前步骤是「${current.title}」：${current.instruction}`;
      $('guidePrevious').disabled = index === 0 && !completed;
      $('guideNext').textContent = index === steps.length - 1 ? '🏆 完成这杯手冲' : '我完成了，下一步 →';
      if (speakStep) {
        const spoken = current.bearLine || current.instruction;
        bearVoice.speak(spoken);
        showBearToast(spoken, 4200);
      }
    }
    renderDetails(state);
    const context = motionContext(current, state);
    renderMotionReadout(current.id, context);
    if (replay) return demo.play(current.demo, {context});
    demo.show(current.demo, context);
  }

  function renderDetails(state) {
    $('guideTitle').textContent = state.phase === 'drawdown' ? '等待滴滤' : current.title;
    $('guideInstruction').textContent = !preview && currentAction(state)?.instruction || current.instruction;
    $('guideCheck').textContent = current.check;
    if (!preview && state.phase === 'drawdown' && state.timed_finish_hint === true) {
      $('guideInstruction').textContent = '最后一滴落完后，点击画面下方“最后一滴已落完，确认完成”。';
      $('guideCheck').textContent = '确认水流已经停止，最后几滴已经落完。';
    }
    $('guideFallback').hidden = state.visibility !== 'unknown';
    $('guideFallback').textContent = state.visibility === 'unknown' ? current.fallback : '';
    $('guideProgress').textContent = `第 ${index + 1} 步 / 共 ${steps.length} 步`;
    if (state.phase === 'wait' && Number.isFinite(state.remaining)) {
      $('guideInstruction').textContent = `先放下水壶，可以看看粉床有没有小气泡。闷蒸还剩 ${Math.max(0, Math.ceil(state.remaining))} 秒，到点我提醒你。`;
    }
    if (['next_pour', 'pouring', 'intermediate_wait'].includes(state.phase) && state.target_pours) {
      const number = state.phase === 'pouring' ? state.pours : Math.min(state.target_pours, (state.pours || 1) + 1);
      $('guideProgress').textContent += ` · 第 ${number} / ${state.target_pours} 轮注水`;
    }
  }

  function stopDemo() {
    demo.stop();
    $('guideReplay').textContent = '↻ 重播这一步';
  }

  for (const [i, step] of steps.entries()) {
    const item = document.createElement('li');
    const label = document.createElement(preview ? 'button' : 'span');
    label.textContent = step.title;
    if (preview) {
      label.type = 'button';
      label.onclick = () => {
        completed = false;
        selectStep(i, {}, {replay: true, animateTransition: true, speakStep: true});
        $('guideState').textContent = 'Bearista 互动演练';
      };
    }
    item.append(label);
    $('guideSteps').append(item);
  }

  $('guideReplay').onclick = () => {
    if (!$('guideReplay').disabled) {
      sfx.pop();
      if (demo.replay && !preview) void demo.replay();
      else playCurrent();
    }
  };

  $('guideWhy').onclick = () => {
    if (!$('guideExplanation').hidden && explanationKind === 'why') {
      $('guideExplanation').hidden = true;
      $('guideWhy').setAttribute('aria-expanded', 'false');
      explanationKind = null;
    } else explanation('why');
  };

  $('guideAsk').onclick = () => {
    $('voiceBarista')?.scrollIntoView?.({behavior: 'smooth', block: 'center'});
    if (preview) {
      $('voiceStatus').textContent = '点击下方问题或打断小熊，听 Bearista 实时回应';
      $('guideExampleQuestions')?.querySelector?.('button')?.focus?.({preventScroll: true});
    }
  };

  const pokeBtn = $('bearPokeBtn');
  if (pokeBtn) pokeBtn.onclick = pokeBearista;
  const avatarBtn = $('coffeeAvatar');
  if (avatarBtn) avatarBtn.onclick = pokeBearista;

  const speakStepBtn = $('bearSpeakStep');
  if (speakStepBtn) {
    speakStepBtn.onclick = () => {
      if (!preview) return;
      autoPreview.stop('interrupted');
      const text = current.bearLine || current.instruction;
      sfx.pop();
      demo.setMood?.('happy', 3200);
      showBearToast(text, 4400);
      bearVoice.speak(text);
    };
  }

  const voiceToggleBtn = $('bearVoiceToggle');
  if (voiceToggleBtn) {
    voiceToggleBtn.onclick = () => {
      if (!preview) return;
      const next = !bearVoice.isEnabled();
      if (!next) autoPreview.stop('muted');
      bearVoice.setEnabled(next);
      sfx.setMuted(true);
      voiceToggleBtn.setAttribute?.('aria-pressed', String(next));
      voiceToggleBtn.textContent = next ? '🔊 小熊语音：开' : '🔇 小熊语音：关';
      if (next) {
        sfx.pop();
        showBearToast('小熊语音播报已打开，随时听我喊停！', 2600);
      }
    };
  }

  const quickBargeBtn = $('quickBargeInBtn');
  if (quickBargeBtn) {
    quickBargeBtn.onclick = () => {
      if (!preview) return;
      autoPreview.stop('interrupted');
      bearVoice.cancel();
      sfx.bargeIn();
      const reply = '打断成功！我瞬间停嘴听你讲——现在水位稳着呢，你可以接着问任何问题！';
      demo.setMood?.('surprised', 3400);
      showBearToast(reply, 3800);
      if ($('voiceLatency')) {
        $('voiceLatency').hidden = false;
        $('voiceLatency').textContent = '脚本打断演练（非实测）';
      }
      $('voiceQuestion').textContent = '⚡ （中途打断）等等，现在水位会不会太高？';
      $('voiceAnswer').textContent = reply;
      bearVoice.speak(reply, {interrupt: true});
    };
  }

  const simCountdownBtn = $('simCountdownBtn');
  if (simCountdownBtn) {
    simCountdownBtn.onclick = () => {
      if (!preview) return;
      autoPreview.stop('interrupted');
      stopSimCountdown();
      let left = 5;
      const readout = $('simCountdownReadout');
      const startText = '好，我给你卡秒！稳住手腕别抖，准备——';
      bearVoice.speak(startText);
      showBearToast(startText, 2400);
      if (readout) readout.textContent = `${left} 秒…`;
      sfx.tick();
      simCountdownInterval = setInterval(() => {
        left -= 1;
        if (left > 0) {
          sfx.tick();
          if (readout) readout.textContent = `${left} 秒…`;
          if (left === 3) bearVoice.speak('三、二、一！', {rate: 1.15});
        } else {
          stopSimCountdown();
          sfx.stopCallout();
          demo.setMood?.('excited', 3200);
          const doneMsg = '停水！漂亮，卡点刚刚好，甜感全锁在杯里啦！';
          if (readout) readout.textContent = '✅ 卡秒停水成功！';
          showBearToast(doneMsg, 3600);
          if (preview) $('voiceAnswer').textContent = doneMsg;
          bearVoice.speak(doneMsg);
        }
      }, 1000);
    };
  }

  for (const button of document.querySelectorAll('[data-guide-question]')) {
    button.onclick = () => explanation(button.dataset.guideQuestion);
  }

  setupGoldenStage();

  if (preview) {
    document.body?.classList?.add('guide-preview');
    $('previewBanner').hidden = false;
    $('exitGuidePreview').hidden = location.pathname === '/static/index.html';
    $('guidePreviewControls').hidden = false;
    $('guideExampleQuestions').hidden = false;
    $('guideState').textContent = 'Bearista 互动演练';
    $('account').textContent = '本地演练';
    $('logout').hidden = true;
    $('guideVoiceHelp').textContent = bearVoice.isAvailable()
      ? '脚本演练使用 RTC 语音，连接就绪后点击开场、问题或步骤播放。'
      : '当前未连接演练语音，可查看步骤文字与骨骼动作回应。';
    if (!bearVoice.isAvailable()) $('voiceStatus').textContent = '演练语音未连接';
    $('voiceMute').hidden = true;
    $('guidePrevious').onclick = () => {
      completed = false;
      selectStep(Math.max(0, index - 1), {}, {replay: true, animateTransition: true, speakStep: true});
      $('guideState').textContent = 'Bearista 互动演练';
    };
    $('guideNext').onclick = () => {
      if (completed) {
        completed = false;
        selectStep(0, {}, {replay: true, animateTransition: true, speakStep: true});
        $('guideState').textContent = 'Bearista 互动演练';
        return;
      }
      if (index < steps.length - 1) {
        selectStep(index + 1, {}, {replay: true, animateTransition: true, speakStep: true});
        return;
      }
      completed = true;
      stopDemo();
      sfx.celebrate();
      launchConfetti();
      demo.setMood?.('excited', 6000);
      const finishLine = '演练完成啦！实际冲煮时，等最后几滴落完再移开滤杯，轻晃分享壶后品尝。';
      $('guideState').textContent = '手冲演练完成 🏆';
      $('guideTitle').textContent = '这一杯，演练完成！';
      $('guideInstruction').textContent = location.pathname === '/static/index.html'
        ? '你已跟着 Bearista 小熊走完 9 步三段大水流配方。准备好器具后，可回到正式页面开启实时盯盘冲煮。'
        : '你已跟着 Bearista 小熊走完 9 步三段大水流配方。准备好器具后，可以退出演练，开启实时盯盘冲煮。';
      $('guideNext').textContent = '↻ 再跟小熊冲一杯';
      $('voiceAnswer').textContent = finishLine;
      showBearToast(finishLine, 5200);
      bearVoice.speak(finishLine);
      [...$('guideSteps').children].forEach(element => element.classList.add('complete'));
    };
  }
  selectStep(0, {}, {replay: preview, animateTransition: false, speakStep: false});

  return {
    updateCountdown(remaining) {
      if (preview || current.id !== 'bloom') return;
      renderMotionReadout('bloom', {remaining});
      if (guideBlock(lastState)) return;
      $('guideInstruction').textContent = `先放下水壶，可以看看粉床有没有小气泡。闷蒸还剩 ${Math.max(0, Math.ceil(remaining))} 秒，到点我提醒你。`;
    },
    update(state, {active = false, interrupted = false} = {}) {
      if (preview) return;
      demo.applyServerState?.(state, {active, interrupted});
      const finishButton = $('guideFinish');
      if (finishButton) {
        finishButton.hidden = !(active && !interrupted && !state.connection_gap && state.phase === 'drawdown'
          && state.timed_finish_hint === true);
        finishButton.disabled = finishButton.hidden;
      }
      const next = state.phase === 'confirm' ? current : stepForState(steps, state);
      const changed = next.id !== current.id;
      const phaseChanged = state.phase !== previousPhase;
      const block = active ? guideBlock(state, interrupted) : null;
      const visualStatus = state.visual_health?.status;
      const checking = !hasCurrentVoiceConfirmation(state) && visualStatus === 'checking' && !!state.visual_health.reason
        && state.visual_health.reason !== 'judgment_unavailable';
      const context = motionContext(next, state);
      const safeWait = context.waiting && !interrupted && !state.connection_gap
        && state.phase !== 'confirm' && visualStatus !== 'lost';
      const hasPhase = typeof state.phase === 'string' && state.phase.length > 0;
      const canPlay = active && hasPhase && !checking && (!block || safeWait);
      const key = canPlay ? [next.id, next.id === 'next_pour' ? context.round : '', context.waiting].join(':') : null;
      if (changed) selectStep(steps.indexOf(next), state, {replay: canPlay, animateTransition: active});
      else {
        renderDetails(state);
        renderMotionReadout(current.id, context);
        demo.setContext?.(context);
        if (key && key !== lastMotionKey) playCurrent(state);
      }
      previousPhase = state.phase;lastState = state;lastMotionKey = key;
      if (phaseChanged && active && !block && !checking && !state.choosing_bean) {
        const phaseTarget = highlightTargetForPhase(state.phase);
        if (phaseTarget) maybeHighlight(phaseTarget);
      }
      const healthMessage = $('visualHealth');
      if (healthMessage) {
        healthMessage.textContent = visualHealthMessage(state.visual_health);
        healthMessage.hidden = !healthMessage.textContent;
      }
      $('guideReplay').disabled = Boolean(block) || checking;

      if (!active) {
        stopDemo();
        $('guideState').textContent = '准备开始';
        $('guideWelcome').textContent = '启用 Bearista 咖啡师后，可以直接开口提问或打断。';
      } else if (block) {
        $('guideState').textContent = block.label;
        $('guideInstruction').textContent = block.instruction;
        $('guideCheck').textContent = block.check;
        $('guideFallback').hidden = true;
        if (!safeWait || checking) stopDemo();
      } else if (checking || !hasPhase) {
        stopDemo();
        $('guideState').textContent = '正在确认画面';
      } else if (state.phase === 'done') {
        $('guideState').textContent = '冲煮完成';
        $('guideTitle').textContent = '这一杯，完成了。';
        $('guideInstruction').textContent = '移开滤杯，享用这杯亲手冲好的咖啡。';
        if (phaseChanged) {sfx.celebrate();launchConfetti();}

      } else {
        const progress = state.rtc_progress;
        const instruction = progress && progress.phase === state.phase && typeof progress.instruction === 'string'
          && progress.instruction.length > 0 && progress.instruction.length <= 160 ? progress.instruction : null;
        $('guideState').textContent = instruction || `当前步骤 ${state.label || current.title}`;
        $('guideWelcome').textContent = '按当前步骤操作，有疑问可以直接打断小熊提问。';
      }
    },
    onRtcPlayback(event) {
      if (event?.type === 'hold') {
        if (playback?.id === event.playbackId) demo.applyPlayback?.(event);
        return;
      }
      if (!event || !['start', 'progress', 'end'].includes(event.type) || typeof event.playbackId !== 'string' || !event.playbackId) return;
      if (event.type === 'start') {
        if (retiredPlaybacks.has(event.playbackId) || !['guidance', 'preview', 'voice'].includes(event.kind)) return;
        if (playback && playback.id !== event.playbackId) retirePlayback(playback.id);
        if (preview && autoPreview.state().running && (event.kind !== 'preview' || event.key !== current.id))
          autoPreview.stop('interrupted', {cancel: false});
        playback = {id: event.playbackId, key: event.key, kind: event.kind};
        demo.applyPlayback?.(event);
        const avatarLabel = $('avatarStateLabel');
        if (avatarLabel) avatarLabel.textContent = '正在播报';
        if (preview && autoPreview.state().running)
          $('guideState').textContent = `正在播报 RTC 预演 ${index + 1}/${steps.length}`;
        const cue = SPEECH_KEY_MAP[event.key] || (event.kind === 'voice' ? SPEECH_KEY_MAP.voice_qa : null);
        demo.setSpeaking?.(.55);
        if (preview) demo.setMood?.(cue?.mood || 'warm', 0);
        demo.setPaperCue?.(Boolean(cue?.paperCue));
        const avatar = $('coffeeAvatar'); if (avatar?.dataset) avatar.dataset.speaking = 'true';
        avatar?.style?.setProperty?.('--mouth-open', '.55');
        if (event.text) {
          showBearToast(event.text, null, cue?.tag || (event.kind === 'preview' ? 'RTC 预演语音' : 'RTC 实时回答'));
          const synced = demo.syncSpeechStage?.(event.text);
          if (!synced) {
            const textTarget = highlightTargetForText(event.text);
            if (textTarget) maybeHighlight(textTarget);
          }
        }
      } else if (!playback || playback.id !== event.playbackId) return;
      if (event.type !== 'end') {
        const bar = $('bearSpeechBar'), elapsed = $('bearSpeechElapsed');
        const position = Number.isFinite(event.positionMs) && event.positionMs >= 0 ? event.positionMs : 0;
        const total = Number.isFinite(event.durationMs) && event.durationMs > 0 ? event.durationMs : null;
        if (bar?.dataset) bar.dataset.mode = total ? 'determinate' : 'indeterminate';
        if (bar?.style) bar.style.transform = total ? `scaleX(${Math.min(1, position / total)})` : '';
        if (elapsed) elapsed.textContent = total ? `${(position / 1000).toFixed(1)} / ${(total / 1000).toFixed(1)} 秒` : position ? `已播放 ${(position / 1000).toFixed(1)} 秒` : '播放中';
      } else {
        demo.applyPlayback?.(event);
        retirePlayback(playback.id); playback = null; demo.setSpeaking?.(0); demo.setPaperCue?.(false); hideBearToast();
        const avatarLabel = $('avatarStateLabel');
        if (avatarLabel) avatarLabel.textContent = event.reason === 'completed' ? (preview ? '演练就绪' : '聆听中') : '聆听中';
        const avatar = $('coffeeAvatar'); if (avatar?.dataset) avatar.dataset.speaking = 'false';
        avatar?.style?.setProperty?.('--mouth-open', '0');
        if (event.reason !== 'completed') {
          if (preview && event.kind !== 'voice') stopDemo();
          if (preview) autoPreview.stop(event.reason || 'interrupted', {cancel: false});
          if (preview) demo.setMood?.('listening', 2600);
        }
      }
    },
    startAutoPreview() { return preview ? autoPreview.start(completed ? 0 : index) : Promise.resolve({reason: 'unavailable'}); },
    pauseAutoPreview() { if (preview) autoPreview.stop('paused'); },
    pauseMotion() {
      if (preview) autoPreview.stop('paused');
      demo.pause?.();
      stopDemo();
    },
    autoPreviewState: () => autoPreview.state(),
    stop: () => {
      if (preview) { autoPreview.stop('stopped'); bearVoice.cancel(); }
      stopSimCountdown(); hideBearToast();
      if (transitionTimer) clearTimeout(transitionTimer); transitionTimer = null;
      if (confettiTimer) clearTimeout(confettiTimer); confettiTimer = null;
      retirePlayback(playback?.id); playback = null; demo.setSpeaking?.(0); demo.setLipFrame52?.(null); demo.setPaperCue?.(false); demo.dispose?.(); stopDemo();
      const avatarLabel = $('avatarStateLabel'); if (avatarLabel) avatarLabel.textContent = '待机中';
      const avatar = $('coffeeAvatar'); if (avatar?.dataset) avatar.dataset.speaking = 'false';
      avatar?.style?.setProperty?.('--mouth-open', '0');
    },
    setLipsyncTrack: track => demo.setLipsyncTrack?.(track),
    setSpeaking: level => demo.setSpeaking?.(level),
    setLipFrame52: values => demo.setLipFrame52?.(values),
    setLipWeights: vowels => demo.setLipWeights?.(vowels),
    highlight: (target, options) => demo.highlight?.(target, options),
    highlightFromText: text => {
      const target = highlightTargetForText(text);
      return target ? maybeHighlight(target) : false;
    },
    setVoiceStatus: status => demo.applyVoiceStatus?.(status),
    prepareStageForStart: () => demo.prepareStart?.(),
    setStageState: (state, options) => demo.applyServerState?.(state, options),
    demonstrateStage: (stageId, options) => demo.demonstrateStage?.(stageId, options),
    syncSpeechStage: text => demo.syncSpeechStage?.(text),
    setVoiceActivity: speaking => {
      const avatar = $('coffeeAvatar');
      if (avatar?.dataset) avatar.dataset.speaking = String(Boolean(speaking));
      avatar?.style?.setProperty?.('--mouth-open', speaking ? '0.55' : '0');
    },
    setTeachingSpeech: key => demo.setPaperCue(['paper', 'paper_open', 'paper_wait'].includes(key)),
  };
}
