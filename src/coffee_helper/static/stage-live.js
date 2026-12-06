export function createStageLiveView(document, location) {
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
  const byId = id => document.getElementById(id);
  function adopt(parent, ...ids) {
    const nodes = ids.map(byId).filter(Boolean);
    if (nodes.length) parent.append(...nodes);
  }
  adopt(preview, 'video', 'empty');
  adopt(status, 'liveBadge', 'phase', 'timer', 'beanSelection');
  adopt(actions, 'stop', 'voiceMute');
  adopt(subtitles, 'voiceQuestion', 'voiceAnswer');
  const beans = byId('beanOptions');
  const manual = byId('manual');
  panel.append(header, preview, status, ...(beans ? [beans] : []), actions, subtitles, ...(manual ? [manual] : []));
  shell.append(host, poster, controls, toggle, panel);
  document.body.append(shell);
  document.getElementById('saveData').checked = false;
  document.getElementById('recordMic').checked = false;
  document.getElementById('source').value = 'camera';

  let state = {canStart: false, active: false, starting: false};
  let message = '';
  let voiceStatus = 'idle';
  let panelOpen = true;
  let wasActive = false;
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
    const ready = host.dataset.modelStatus === 'ready';
    shell.dataset.ready = String(ready);
    const running = state.active || state.starting;
    const paused = state.active && state.workflowPaused && !needsRecovery();
    controls.hidden = running && !needsRecovery() && !paused;
    button.hidden = paused;
    button.disabled = needsRecovery() ? !ready : !state.canStart || !ready || running;
    button.textContent = needsRecovery() ? '重新连接语音' : ready ? '开启语音和摄像头' : '正在准备小熊…';
    notice.textContent = paused ? '视觉引导已暂停，进度已保留。可对小熊说“重新开始”。' : ready
      ? message || '开启后直接和小熊说话，摄像头用于观察你的冲煮。'
      : message || '正在加载手冲舞台，请稍候。';
    if (state.active && !wasActive) panelOpen = true;
    wasActive = !!state.active;
    applyPanel();
  }
  const observer = new MutationObserver(render);
  observer.observe(host, {attributes: true, attributeFilter: ['data-model-status']});
  render();
  return {
    render(next) { state = next; render(); },
    notice(text) { message = text; render(); },
    voiceStatus(value) { voiceStatus = value; render(); },
    needsRecovery,
    ready: () => host.dataset.modelStatus === 'ready',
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
  if (typeof window !== 'undefined') {
    window.addEventListener?.('resize', () => {
      if (panel.dataset.userPosition !== 'true' || typeof panel.getBoundingClientRect !== 'function') return;
      const rect = panel.getBoundingClientRect();
      place(rect.left, rect.top);
    });
  }
}
