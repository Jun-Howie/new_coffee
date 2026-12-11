const preparationSteps = [
  ['dripper', '架好滤杯'],
  ['paper', '放入滤纸'],
  ['rinse', '润湿滤纸'],
  ['rinse_discarded', '倒掉润纸水'],
  ['grounds', '加入咖啡粉'],
];

const evidenceLabels = {
  observed: '视觉确认',
  visual: '视觉确认',
  user: '用户确认',
  user_confirmed: '用户确认',
  user_reported: '用户确认',
};

export function createStageLiveView(document, location, options = {}) {
  if (location.pathname !== '/stage' || new URLSearchParams(location.search).get('demo') === '1') return null;
  const host = document.getElementById('brewDemo');
  const button = document.getElementById('start');
  const notice = document.getElementById('notice');
  const shell = document.createElement('main');
  shell.id = 'stageLive';
  shell.setAttribute('aria-label', '小熊实时手冲向导');
  const poster = document.createElement('picture');
  poster.className = 'stage-live-poster';
  const portrait = document.createElement('source');
  portrait.media = '(orientation: portrait)';
  portrait.srcset = '/static/stage-poster-portrait.jpg';
  const image = document.createElement('img');
  image.src = '/static/stage-poster.jpg';
  image.alt = '';
  image.fetchPriority = 'high';
  poster.append(portrait, image);
  const controls = document.createElement('section');
  controls.id = 'stageLiveControls';
  controls.setAttribute('aria-label', '启用实时语音和摄像头');
  controls.append(button, notice);

  const toggle = document.createElement('button');
  toggle.id = 'stagePanelToggle';
  toggle.type = 'button';
  toggle.className = 'stage-panel-toggle';
  toggle.setAttribute('type', 'button');
  toggle.setAttribute('aria-controls', 'stageFloatingPanel');
  const panel = document.createElement('aside');
  panel.id = 'stageFloatingPanel';
  panel.className = 'stage-floating-panel';
  panel.setAttribute('role', 'complementary');
  panel.setAttribute('aria-label', '实时控制面板');
  const header = document.createElement('div');
  header.className = 'stage-panel-header';
  const title = document.createElement('strong');
  title.textContent = '控制面板';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'stage-panel-close';
  close.textContent = '×';
  close.setAttribute('type', 'button');
  close.setAttribute('aria-label', '收起面板');
  close.setAttribute('data-stage-panel-close', 'true');
  header.append(title, close);
  const preview = document.createElement('div');
  preview.className = 'stage-panel-preview';
  const status = document.createElement('div');
  status.className = 'stage-panel-status';
  const actions = document.createElement('div');
  actions.className = 'stage-panel-actions';
  const subtitles = document.createElement('div');
  subtitles.className = 'stage-panel-subtitles';
  subtitles.setAttribute('aria-live', 'polite');
  const byId = id => document.getElementById(id);
  function adopt(parent, ...ids) {
    const nodes = ids.map(byId).filter(Boolean);
    if (nodes.length) parent.append(...nodes);
  }
  adopt(preview, 'video', 'empty', 'roiPicker');
  adopt(status, 'liveBadge', 'phase', 'timer', 'beanSelection');
  adopt(actions, 'stop', 'voiceMute');
  adopt(subtitles, 'voiceQuestion', 'voiceAnswer');
  const roiControls = byId('roiControls');
  const progress = createBrewProgress(document);
  adopt(progress.section, 'visualHealth');
  const confirmation = document.querySelector('.brew-confirmation');
  if (confirmation) progress.section.append(confirmation);
  const beans = byId('beanOptions');
  const beanMenu = document.createElement('section');
  beanMenu.className = 'stage-bean-menu';
  const beanTitle = byId('beanOrderTitle');
  beanMenu.setAttribute('aria-labelledby', 'beanOrderTitle');
  beanMenu.append(beanTitle);
  beanMenu.hidden = true;
  const manual = byId('manual');
  const saveData = byId('saveData');
  const autoArchive = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
  const recordOption = document.createElement('label');
  recordOption.className = 'stage-record-option';
  const recordLabel = document.createElement('span');
  recordLabel.textContent = autoArchive
    ? '自动保存本次操作录像（含你的语音和小熊播报）'
    : '保存本次操作录像';
  recordOption.append(saveData, recordLabel);
  const recordStatus = byId('recordingStatus');
  recordStatus.textContent = '录像保存进度会显示在这里。';
  recordStatus.setAttribute('role', 'status');
  const recordingLink = document.createElement('a');
  recordingLink.href = '/#recordingLibrary';
  recordingLink.textContent = '管理本机练习录像';
  recordingLink.className = 'stage-recording-link';
  panel.append(header, preview, ...(roiControls ? [roiControls] : []), status, ...(beans ? [beans] : []), progress.section, actions, subtitles, recordOption, recordStatus, recordingLink, ...(manual ? [manual] : []));
  shell.append(host, poster, controls, toggle, panel, beanMenu);
  const fullscreen = document.createElement('button');
  fullscreen.id = 'stageFullscreen';
  fullscreen.type = 'button';
  fullscreen.textContent = '全屏';
  const fullscreenNotice = document.createElement('span');
  fullscreenNotice.id = 'stageFullscreenNotice';
  fullscreenNotice.setAttribute('role', 'status');
  fullscreenNotice.hidden = true;
  const spotlight = createBeanSpotlight(document, {
    durationMs: options.spotlightDurationMs ?? 3000,
  });
  const newCup = document.createElement('button');
  newCup.id = 'stageNewCup';
  newCup.type = 'button';
  newCup.className = 'stage-new-cup';
  newCup.textContent = '开始新的一杯';
  newCup.setAttribute('type', 'button');
  newCup.hidden = true;
  let newCupHandler = typeof options.onNewCup === 'function' ? options.onNewCup : null;
  newCup.addEventListener?.('click', () => {
    if (newCup.disabled || newCup.hidden) return;
    newCupHandler?.();
  });
  shell.append(fullscreen, fullscreenNotice, spotlight.element, newCup);
  document.addEventListener?.('fullscreenchange', () => {
    fullscreen.textContent = document.fullscreenElement === shell ? '退出全屏' : '全屏';
    fullscreenNotice.hidden = true;
  });
  fullscreen.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement === shell) await document.exitFullscreen();
      else {
        shell.dataset.windowedWidth = String(shell.clientWidth);
        shell.dataset.windowedHeight = String(shell.clientHeight);
        await shell.requestFullscreen();
      }
    } catch {
      fullscreenNotice.textContent = '请使用浏览器菜单中的「全屏」选项。';
      fullscreenNotice.hidden = false;
    }
  });
  document.body.append(shell);
  saveData.checked = autoArchive;
  // Loopback stage sessions are archived automatically, so preserve both sides
  // of the live coaching conversation in that archive. Non-stage pages return
  // before this code and keep their explicit microphone preference unchanged.
  document.getElementById('recordMic').checked = autoArchive;
  document.getElementById('source').value = 'camera';

  let state = {canStart: false, active: false, starting: false};
  let message = '';
  let voiceStatus = 'idle';
  let panelOpen = false;
  let wasChoosingBean = false;
  const needsRecovery = () => state.active && ['failed', 'paused'].includes(voiceStatus);
  function applyPanel() {
    toggle.setAttribute('aria-expanded', String(panelOpen));
    toggle.textContent = panelOpen ? '收起面板' : '控制面板';
    panel.dataset.open = panelOpen ? 'true' : 'false';
    panel.hidden = false;
    panel.classList?.toggle('is-collapsed', !panelOpen);
    if (panelOpen) {
      panel.removeAttribute?.('inert');
      panel.removeAttribute?.('aria-hidden');
    } else {
      panel.setAttribute('inert', '');
      panel.setAttribute('aria-hidden', 'true');
    }
  }
  function setPanelOpen(open) {
    panelOpen = open;
    applyPanel();
  }
  toggle.addEventListener?.('click', () => setPanelOpen(!panelOpen));
  close.addEventListener?.('click', event => {
    event.stopPropagation?.();
    setPanelOpen(false);
  });
  bindPanelDrag(header, panel);
  function render() {
    const modelStatus = host.dataset.modelStatus || 'loading';
    const ready = modelStatus === 'ready';
    shell.dataset.ready = String(ready);
    shell.dataset.modelStatus = modelStatus;
    const running = Boolean(state.active || state.starting || state.restarting);
    if (roiControls) roiControls.hidden = !state.active;
    recordOption.hidden = Boolean(running);
    recordingLink.hidden = Boolean(running);
    const showBeanMenu = Boolean(beans?.children.length && ((!state.active && !state.restarting) || state.choosingBean));
    if (showBeanMenu !== !beanMenu.hidden) {
      beanMenu.hidden = !showBeanMenu;
      if (showBeanMenu) beanMenu.append(beans);
      else panel.insertBefore(beans, progress.section);
    }
    const showNewCup = Boolean((state.active && !state.choosingBean) || state.restarting);
    newCup.hidden = !showNewCup;
    newCup.disabled = Boolean(state.restarting || state.stopping || state.starting);
    newCup.textContent = state.restarting ? '正在重新开始…' : '开始新的一杯';
    const paused = state.active && state.workflowPaused && !needsRecovery();
    controls.hidden = running && !needsRecovery() && !paused;
    button.hidden = paused;
    button.disabled = needsRecovery() ? false : !state.canStart || running;
    button.textContent = needsRecovery() ? '重新连接语音' : '开启语音和摄像头';
    const modelMessage = modelStatus === 'unavailable'
      ? '3D 舞台暂不可用，语音和摄像头仍可正常使用。'
      : ready
        ? '开启后直接和小熊说话，摄像头用于观察你的冲煮。'
        : '3D 舞台正在后台加载，可先开启语音和摄像头。';
    notice.textContent = paused
      ? '视觉引导已暂停，进度已保留。可对小熊说“重新开始”。'
      : message || modelMessage;
    const isChoosing = Boolean(state.choosingBean);
    if (!state.active || (!wasChoosingBean && isChoosing)) spotlight.hide();
    wasChoosingBean = isChoosing;
    applyPanel();
  }
  const observer = new MutationObserver(render);
  observer.observe(host, {attributes: true, attributeFilter: ['data-model-status']});
  render();
  return {
    autoArchive,
    render(next) {
      state = next;
      if (!state.active) progress.update(null);
      render();
    },
    progress(value) {
      progress.update(state.active ? value : null);
      spotlight.onProgress(state.active ? value : null);
    },
    notice(text) { message = text; render(); },
    voiceStatus(value) {
      voiceStatus = value;
      render();
    },
    showBeanSpotlight(bean) {
      spotlight.show(bean);
    },
    hideBeanSpotlight() {
      spotlight.hide();
    },
    onNewCup(handler) {
      newCupHandler = typeof handler === 'function' ? handler : null;
    },
    needsRecovery,
    modelReady: () => host.dataset.modelStatus === 'ready',
  };
}

function createBeanSpotlight(document, {durationMs = 3000} = {}) {
  const clean = value => typeof value === 'string' ? value.trim() : '';
  const bilingual = (primary, english) => [clean(primary), clean(english)].filter(Boolean).join(' · ');
  const clearChildren = node => {
    if (typeof node.replaceChildren === 'function') node.replaceChildren();
    else while (node.children?.length) node.children.pop();
  };

  const element = document.createElement('aside');
  element.id = 'stageBeanSpotlight';
  element.className = 'stage-bean-spotlight';
  element.setAttribute('role', 'region');
  element.setAttribute('aria-label', '所选咖啡豆详情');
  element.dataset.open = 'false';
  element.hidden = true;

  const header = document.createElement('div');
  header.className = 'stage-bean-spotlight-header';
  const badge = document.createElement('span');
  badge.className = 'stage-bean-spotlight-badge';
  badge.textContent = '本次选豆';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'stage-bean-spotlight-close';
  close.textContent = '×';
  close.setAttribute('type', 'button');
  close.setAttribute('aria-label', '关闭豆卡');
  header.append(badge, close);

  const title = document.createElement('h3');
  title.className = 'stage-bean-spotlight-title';
  const subtitle = document.createElement('p');
  subtitle.className = 'stage-bean-spotlight-subtitle';
  const flavors = document.createElement('div');
  flavors.className = 'stage-bean-spotlight-flavors';
  const meta = document.createElement('dl');
  meta.className = 'stage-bean-spotlight-meta';
  const description = document.createElement('p');
  description.className = 'stage-bean-spotlight-description';
  element.append(header, title, subtitle, flavors, meta, description);

  let open = false;
  let autoHideTimer = null;

  function clearTimer() {
    if (autoHideTimer !== null) { clearTimeout(autoHideTimer); autoHideTimer = null; }
  }

  function hide() {
    clearTimer();
    open = false;
    element.dataset.open = 'false';
    element.hidden = true;
  }

  function addMetaRow(label, value) {
    if (!value) return;
    const row = document.createElement('div');
    row.className = 'stage-bean-meta-row';
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = value;
    row.append(dt, dd);
    meta.append(row);
  }

  function show(bean) {
    if (!bean || typeof bean.name !== 'string' || !bean.name.trim()) return;
    clearTimer();
    element.dataset.beanId = clean(bean.id);
    const primaryName = clean(bean.name);
    title.textContent = primaryName;

    const sub = bilingual(clean(bean.productName) !== primaryName ? bean.productName : '', bean.productNameEn);
    subtitle.textContent = sub;
    subtitle.hidden = !sub;

    clearChildren(flavors);
    const notes = Array.isArray(bean.tastingNotes) ? bean.tastingNotes.map(clean).filter(Boolean) : [];
    if (notes.length) {
      const label = document.createElement('span');
      label.className = 'stage-bean-flavor-label';
      label.textContent = '风味';
      flavors.append(label);
      for (const note of notes) {
        const tag = document.createElement('span');
        tag.className = 'stage-bean-flavor-tag';
        tag.textContent = note;
        flavors.append(tag);
      }
      flavors.hidden = false;
    } else {
      flavors.hidden = true;
    }

    clearChildren(meta);
    const originZh = [clean(bean.origin), clean(bean.region)].filter(Boolean).join('，');
    addMetaRow('产地', [originZh, clean(bean.originEn)].filter(Boolean).join(' · '));
    addMetaRow('处理法', bilingual(bean.process, bean.processEn));
    addMetaRow(clean(bean.producerLabel) || '处理站/庄园', bilingual(bean.producer, bean.producerEn));
    addMetaRow('品种', bilingual(bean.variety, bean.varietyEn));
    addMetaRow('海拔', clean(bean.altitude));
    addMetaRow('烘焙度', bilingual(bean.roastLevel, bean.roastLevelEn));
    if (bean.brewRecipe && typeof bean.brewRecipe === 'object') {
      const r = bean.brewRecipe;
      const parts = [
        r.doseGrams ? `${r.doseGrams}g${clean(r.grind) ? ' ' + clean(r.grind) : ''}` : '',
        r.waterTemperatureC ? `${r.waterTemperatureC}°C` : '',
        r.totalWaterGrams ? `${r.totalWaterGrams}g${r.pourCount ? `（${r.pourCount}段注水）` : ''}` : '',
      ].filter(Boolean);
      addMetaRow('冲煮方案', parts.join(' · '));
    }
    meta.hidden = !meta.children.length;

    const desc = clean(bean.description);
    description.textContent = desc;
    description.hidden = !desc;

    open = true;
    element.dataset.open = 'true';
    element.hidden = false;

    if (durationMs > 0) {
      autoHideTimer = setTimeout(hide, durationMs);
    }
  }

  function onProgress(value) {
    if (!open || !value) return;
    if (value.choosing_bean === true || value.phase === 'choose_bean') {
      hide();
    }
  }

  close.addEventListener?.('click', event => {
    event.stopPropagation?.();
    hide();
  });

  return {element, show, hide, onProgress};
}

function createBrewProgress(document) {
  const section = document.createElement('section');
  section.id = 'stageBrewProgress';
  section.className = 'stage-brew-progress';
  section.setAttribute('aria-labelledby', 'stageBrewProgressTitle');
  section.hidden = true;
  const title = document.createElement('h2');
  title.id = 'stageBrewProgressTitle';
  title.textContent = '冲煮进度';
  const checklist = document.createElement('ul');
  checklist.className = 'stage-preparation-checklist';
  checklist.setAttribute('role', 'list');
  const items = preparationSteps.map(([key, label]) => {
    const item = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = label;
    const result = document.createElement('span');
    item.append(name, result);
    checklist.append(item);
    return {key, item, result};
  });
  const pour = document.createElement('p');
  pour.className = 'stage-pour-progress';
  pour.setAttribute('role', 'status');
  const instruction = document.createElement('p');
  instruction.setAttribute('aria-live', 'polite');
  section.append(title, checklist, pour, instruction);

  return {
    section,
    update(value) {
      const phase = value?.phase;
      section.hidden = !phase || phase === 'choose_bean' || value.choosing_bean === true;
      if (section.hidden) return;
      const next = value.next_action?.instruction ?? '';
      if (instruction.textContent !== next) instruction.textContent = next;
      instruction.hidden = !next;
      const current = {acquire: 'dripper', discard_rinse: 'rinse_discarded'}[phase] ?? phase;
      for (const {key, item, result} of items) {
        const evidence = evidenceLabels[value.observed_steps?.[key]];
        const isCurrent = current === key;
        item.dataset.confirmed = String(Boolean(evidence));
        if (isCurrent) item.setAttribute('aria-current', 'step');
        else item.removeAttribute('aria-current');
        const label = evidence ?? (isCurrent ? '进行中' : '待确认');
        if (result.textContent !== label) result.textContent = label;
      }
      const activeRound = phase === 'pouring'
        ? (Object.hasOwn(value, 'active_pour') ? value.active_pour : value.pours) : null;
      const completed = value.completed_pours ?? Math.max(0, value.pours - (phase === 'pouring' ? 1 : 0));
      pour.hidden = !Number.isInteger(value.target_pours) || !Number.isInteger(completed);
      if (pour.hidden) return;
      const count = `注水已完成 ${completed} / ${value.target_pours} 轮`;
      const text = Number.isInteger(activeRound) && activeRound > 0 ? `${count} · 第 ${activeRound} 轮进行中` : count;
      if (pour.textContent !== text) pour.textContent = text;
    },
  };
}

function bindPanelDrag(header, panel) {
  if (typeof header.addEventListener !== 'function') return;
  let drag = null;
  function place(x, y) {
    if (!panel.style) return;
    const rect = panel.getBoundingClientRect?.() || {};
    const width = rect.width || panel.offsetWidth || 0;
    const height = rect.height || panel.offsetHeight || 0;
    const viewW = Number(globalThis.innerWidth) || 0;
    const viewH = Number(globalThis.innerHeight) || 0;
    const maxX = Math.max(0, viewW - width);
    const maxY = Math.max(0, viewH - height);
    panel.style.left = `${Math.min(maxX, Math.max(0, x))}px`;
    panel.style.top = `${Math.min(maxY, Math.max(0, y))}px`;
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
    panel.dataset.userPosition = 'true';
  }
  header.addEventListener('pointerdown', event => {
    if (panel.dataset.open === 'false') return;
    if (event.button != null && event.button !== 0) return;
    if (event.target?.closest?.('[data-stage-panel-close]')) return;
    const rect = panel.getBoundingClientRect?.();
    if (!rect) return;
    drag = {id: event.pointerId, dx: event.clientX - rect.left, dy: event.clientY - rect.top};
    header.setPointerCapture?.(event.pointerId);
    event.preventDefault?.();
  });
  header.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return;
    place(event.clientX - drag.dx, event.clientY - drag.dy);
  });
  const end = event => {
    if (!drag || event.pointerId !== drag.id) return;
    drag = null;
  };
  header.addEventListener('pointerup', end);
  header.addEventListener('pointercancel', end);
  function clampPosition() {
    if (panel.dataset.userPosition !== 'true') return;
    const rect = panel.getBoundingClientRect();
    place(rect.left, rect.top);
  }
  globalThis.addEventListener?.('resize', clampPosition);
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(clampPosition);
    observer.observe(panel);
  }
}
