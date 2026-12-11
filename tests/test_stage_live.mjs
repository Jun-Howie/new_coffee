import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {createStageLiveView} from '../src/coffee_helper/static/stage-live.js';
import {createStageCompositeCapture} from '../src/coffee_helper/static/recording.js';

function fixture(pathname = '/stage', hostname = 'example.com') {
  let changed;
  globalThis.MutationObserver = class {
    constructor(callback) { changed = callback; }
    observe() {}
  };
  const elements = new Map();
  function element() {
    const listeners = {};
    const classes = new Set();
    const node = {
      dataset: {},
      children: [],
      checked: true,
      style: {},
      attributes: {},
      classList: {
        toggle(name, force) {
          const on = force === undefined ? !classes.has(name) : !!force;
          if (on) classes.add(name);
          else classes.delete(name);
          return on;
        },
        contains: name => classes.has(name),
      },
      append(...nodes) { for (const child of nodes) this.insertBefore(child, null); },
      insertBefore(child, anchor) {
        if (child.parentNode) child.parentNode.children.splice(child.parentNode.children.indexOf(child), 1);
        this.children.splice(anchor ? this.children.indexOf(anchor) : this.children.length, 0, child);
        child.parentNode = this;
      },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null; },
      removeAttribute(name) { delete this.attributes[name]; },
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      dispatchEvent(event) { for (const fn of listeners[event.type] || []) fn(event); },
    };
    node.click = () => node.dispatchEvent({type: 'click', target: node});
    node.closest = selector => selector === '[data-stage-panel-close]' && node.getAttribute('data-stage-panel-close') != null ? node : null;
    return node;
  }
  const document = {
    body: element(),
    createElement: element,
    querySelector(selector) {
      return selector === '.brew-confirmation' ? this.getElementById('brewConfirmation') : null;
    },
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
  };
  return {view: createStageLiveView(document, {pathname, hostname, search: ''}), document, elements,
    modelStatus(status) {elements.get('brewDemo').dataset.modelStatus = status; changed();},
    ready() {this.modelStatus('ready');}};
}

for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
  test(`loopback stage auto archive records both voices on ${host}`, () => {
    const f = fixture('/stage', host);
    const save = f.elements.get('saveData');
    assert.equal(f.view.autoArchive, true);
    assert.equal(save.checked, true);
    assert.equal(f.elements.get('recordMic').checked, true);
    assert.match(save.parentNode.children[1].textContent, /你的语音和小熊播报/);
  });
}

test('fullscreen can start media while the 3D stage prewarms in the background', () => {
  const f = fixture();
  f.view.render({canStart: true, active: false, starting: false});
  const button = f.elements.get('start');
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, '开启语音和摄像头');
  assert.match(f.elements.get('notice').textContent, /后台加载/);
  assert.equal(f.elements.get('saveData').checked, false);
  assert.equal(f.elements.get('recordMic').checked, false);
  assert.equal(f.elements.get('source').value, 'camera');
  f.ready();
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, '开启语音和摄像头');
  assert.match(f.elements.get('notice').textContent, /直接和小熊说话/);
  const shell = f.document.body.children[0];
  assert.equal(shell.children[0], f.elements.get('brewDemo'));
  assert.equal(shell.children[2].children[0], button);
  f.view.render({canStart: true, active: true, starting: false});
  assert.equal(shell.children[2].hidden, true);
  f.view.voiceStatus('failed');
  assert.equal(shell.children[2].hidden, false);
  assert.equal(button.disabled, false);
  assert.equal(f.view.needsRecovery(), true);
  f.view.voiceStatus('connected');
  assert.equal(shell.children[2].hidden, true);
  f.view.render({canStart: true, active: true, starting: false, workflowPaused: true});
  assert.equal(shell.children[2].hidden, false);
  assert.equal(button.hidden, true);
  assert.match(f.elements.get('notice').textContent, /进度已保留/);
});

test('a failed WebGPU stage keeps the poster and never blocks voice startup', () => {
  const f = fixture();
  f.view.render({canStart: true, active: false, starting: false});
  const shell = f.document.body.children[0];
  const button = f.elements.get('start');
  f.modelStatus('unavailable');
  assert.equal(shell.dataset.ready, 'false');
  assert.equal(shell.dataset.modelStatus, 'unavailable');
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, '开启语音和摄像头');
  assert.match(f.elements.get('notice').textContent, /3D 舞台暂不可用/);
  assert.match(f.elements.get('notice').textContent, /语音和摄像头仍可正常使用/);
});

test('the live start path does not gate transport on 3D model readiness', () => {
  const source = readFileSync(new URL('../src/coffee_helper/static/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /stageLive\s*&&\s*!stageLive\.ready\(\)/);
  assert.match(source, /guide\?\.prepareStageForStart\?\.\(\);/);
});

test('ordinary live page keeps its own layout and recording preferences', () => {
  const f = fixture('/');
  assert.equal(f.view, null);
  assert.equal(f.document.body.children.length, 0);
  assert.equal(f.elements.size, 0);
});

test('loaded bean cards float before media starts, through the greeting and again for the next cup', () => {
  const f = fixture();
  const [, , , , panel, menu] = f.document.body.children[0].children;
  const beans = f.elements.get('beanOptions');
  assert.equal(menu.hidden, true);
  assert.equal(beans.parentNode, panel);
  beans.append(...Array.from({length: 3}, () => f.document.createElement('button')));
  f.view.render({canStart: true, active: false, starting: false});
  assert.equal(menu.hidden, false);
  assert.equal(beans.parentNode, menu);
  f.view.render({active: false, starting: true});
  assert.equal(beans.parentNode, menu);
  f.view.render({active: true, starting: true, choosingBean: true});
  assert.equal(menu.hidden, false);
  assert.equal(beans.parentNode, menu);
  f.view.render({active: true, choosingBean: false});
  assert.equal(menu.hidden, true);
  assert.equal(beans.parentNode, panel);
  f.view.render({active: false, starting: false});
  assert.equal(menu.hidden, false);
  assert.equal(beans.parentNode, menu);
});

function contains(root, node) {
  if (root === node) return true;
  return (root.children || []).some(child => contains(child, node));
}

test('floating panel toggles and keeps the live camera controls mounted', () => {
  const f = fixture();
  const shell = f.document.body.children[0];
  const toggle = shell.children[3];
  const panel = shell.children[4];
  assert.equal(shell.children[0], f.elements.get('brewDemo'));
  assert.equal(shell.children[1].className, 'stage-live-poster');
  assert.equal(shell.children[2].id, 'stageLiveControls');
  assert.equal(shell.children[2].children[0], f.elements.get('start'));
  assert.equal(toggle.id, 'stagePanelToggle');
  assert.equal(panel.id, 'stageFloatingPanel');
  assert.equal(toggle.getAttribute('aria-controls'), 'stageFloatingPanel');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(toggle.textContent, '收起面板');
  assert.equal(panel.getAttribute('role'), 'complementary');
  assert.equal(panel.dataset.open, 'true');
  assert.equal(panel.hidden, false);
  assert.equal(panel.classList.contains('is-collapsed'), false);
  for (const id of ['video', 'empty', 'roiPicker', 'roiControls', 'stop', 'voiceMute', 'beanOptions', 'phase', 'timer', 'liveBadge', 'beanSelection', 'voiceQuestion', 'voiceAnswer', 'manual', 'visualHealth', 'brewConfirmation'])
    assert.equal(contains(panel, f.elements.get(id)), true, id);
  assert.equal(f.elements.get('roiControls').hidden, true);
  toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(toggle.textContent, '控制面板');
  assert.equal(panel.dataset.open, 'false');
  assert.equal(panel.classList.contains('is-collapsed'), true);
  assert.equal(panel.hidden, false, 'collapsing must not display:none the live camera');
  assert.equal(contains(panel, f.elements.get('video')), true);
  toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(panel.dataset.open, 'true');
  assert.equal(panel.classList.contains('is-collapsed'), false);
  panel.children[0].children[1].click();
  assert.equal(panel.dataset.open, 'false');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  f.view.render({canStart: true, active: true, starting: false});
  assert.equal(panel.dataset.open, 'true', 'entering the live session shows the panel');
  assert.equal(f.elements.get('roiControls').hidden, false);
  toggle.click();
  f.view.render({canStart: true, active: true, starting: false});
  assert.equal(panel.dataset.open, 'false', 'a later render keeps a collapsed panel collapsed');
});

test('fullscreen shows preparation evidence and completed pours after choosing a bean', () => {
  const f = fixture();
  const panel = f.document.body.children[0].children[4];
  const progress = panel.children.find(node => node.id === 'stageBrewProgress');
  const [, steps, count, instruction] = progress.children;
  const live = {canStart: true, active: true, starting: false};
  const labels = () => steps.children.map(node => node.children[1].textContent);
  assert.equal(progress.hidden, true);
  f.view.progress({phase: 'paper'});
  assert.equal(progress.hidden, true);
  f.view.render(live);
  f.view.progress({phase: 'choose_bean'});
  assert.equal(progress.hidden, true);
  f.view.progress({phase: 'acquire', completed_pours: 0, target_pours: 3});
  assert.equal(progress.hidden, false);
  assert.equal(steps.children[0].getAttribute('aria-current'), 'step');
  assert.deepEqual(labels(), ['进行中', '待确认', '待确认', '待确认', '待确认']);
  assert.equal(count.textContent, '注水已完成 0 / 3 轮');

  const evidence = {observed_steps: {dripper: 'observed', paper: 'user_confirmed', rinse: 'observed'}};
  f.view.progress({phase: 'discard_rinse', ...evidence, completed_pours: 0, target_pours: 3,
    next_action: {key: 'discard', instruction: '倒掉分享壶里的润纸水，再把滤杯放回去。'}});
  assert.equal(instruction.textContent, '倒掉分享壶里的润纸水，再把滤杯放回去。');
  assert.equal(steps.children[0].getAttribute('aria-current'), null);
  assert.equal(steps.children[3].getAttribute('aria-current'), 'step');
  assert.deepEqual(labels(), ['视觉确认', '用户确认', '视觉确认', '进行中', '待确认']);

  f.view.progress({phase: 'pouring', ...evidence, pours: 2, completed_pours: 1, active_pour: 2, target_pours: 3});
  assert.equal(count.textContent, '注水已完成 1 / 3 轮 · 第 2 轮进行中');
  f.view.progress({phase: 'intermediate_wait', pours: 2, target_pours: 3});
  assert.equal(count.textContent, '注水已完成 2 / 3 轮');
  f.view.progress({phase: 'pouring', pours: 3, target_pours: 3});
  assert.equal(count.textContent, '注水已完成 2 / 3 轮 · 第 3 轮进行中');

  f.view.progress(null);
  assert.equal(progress.hidden, true);
  f.view.progress({phase: 'done', completed_pours: 3, target_pours: 3});
  assert.equal(count.textContent, '注水已完成 3 / 3 轮');
  f.view.render({...live, active: false});
  assert.equal(progress.hidden, true);
  f.view.render(live);
  assert.equal(progress.hidden, true);
});

test('floating panel stays in the viewport when dragged or resized', t => {
  let resize;
  const originalResizeObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(callback) { resize = callback; }
    observe() {}
  };
  t.after(() => {
    if (originalResizeObserver === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = originalResizeObserver;
  });
  const {document} = fixture();
  const panel = document.body.children[0].children[4];
  const header = panel.children[0];
  const close = header.children[1];
  let height = 200;
  panel.getBoundingClientRect = () => ({
    left: parseFloat(panel.style.left ?? '100px'),
    top: parseFloat(panel.style.top ?? '80px'), width: 320, height,
  });
  const previous = {innerWidth: globalThis.innerWidth, innerHeight: globalThis.innerHeight};
  globalThis.innerWidth = 800;
  globalThis.innerHeight = 600;
  try {
    header.dispatchEvent({type: 'pointerdown', button: 0, pointerId: 1, clientX: 110, clientY: 90, target: close});
    header.dispatchEvent({type: 'pointermove', pointerId: 1, clientX: 400, clientY: 300});
    assert.equal(panel.style.left, undefined);
    header.dispatchEvent({type: 'pointerdown', button: 0, pointerId: 2, clientX: 120, clientY: 90, target: header});
    header.dispatchEvent({type: 'pointermove', pointerId: 2, clientX: 700, clientY: 500});
    assert.equal(panel.style.left, '480px');
    assert.equal(panel.style.top, '400px');
    assert.equal(panel.style.right, 'auto');
    height = 360;
    resize();
    assert.equal(panel.style.top, '240px');
    header.dispatchEvent({type: 'pointermove', pointerId: 2, clientX: -40, clientY: -30});
    assert.equal(panel.style.left, '0px');
    assert.equal(panel.style.top, '0px');
    header.dispatchEvent({type: 'pointerup', pointerId: 2});
  } finally {
    globalThis.innerWidth = previous.innerWidth;
    globalThis.innerHeight = previous.innerHeight;
  }
});

test('stage composite capture records 3D stage, camera ROI, brew progress, and subtitles', () => {
  const drawn = [];
  const texts = [];
  let stoppedMirror = false;
  let stoppedOut = false;
  let clearedTimer = false;

  const fakeCtx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textBaseline: 'top',
    fillRect() {},
    beginPath() {},
    roundRect() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    closePath() {},
    fill() {},
    stroke() {},
    clip() {},
    save() {},
    restore() {},
    measureText: s => ({width: String(s).length * 12}),
    drawImage(el, ...rest) { drawn.push({el, rest}); },
    fillText(str) { texts.push(str); },
  };

  const stageCanvas = {
    width: 1920,
    height: 1080,
    captureStream: () => ({getTracks: () => [{stop() { stoppedMirror = true; }}]}),
  };
  const roiCanvas = {width: 640, height: 360};
  const cameraVideo = {videoWidth: 1280, videoHeight: 720, readyState: 4};
  const progressItems = [
    {children: [{textContent: '架好滤杯'}, {textContent: '视觉确认'}]},
    {children: [{textContent: '放入滤纸'}, {textContent: '用户确认'}]},
  ];
  const progressEl = {
    hidden: false,
    querySelectorAll: sel => sel.includes('checklist') ? progressItems : [],
    querySelector: sel => sel.includes('pour-progress')
      ? {textContent: '注水已完成 2 / 3 轮'}
      : {textContent: '开始第三段注水，累计到240克停水。'},
  };
  const byId = {
    stageFloatingPanel: {
      dataset: {open: 'true'},
      getBoundingClientRect: () => ({left: 900, top: 48, width: 340, height: 500}),
    },
    roiPicker: roiCanvas,
    liveBadge: {textContent: '● 正在观察'},
    beanSelection: {textContent: '已选 柑橘绿茶'},
    phase: {textContent: '等待下一轮注水'},
    timer: {hidden: true, textContent: ''},
    stageBrewProgress: progressEl,
    voiceQuestion: {textContent: '好，我也完成第二轮注水了。'},
    voiceAnswer: {textContent: '现在开始第三段注水，累计到两百四十克时停水。'},
  };
  const stageRoot = {
    getBoundingClientRect: () => ({left: 0, top: 0, width: 1280, height: 720}),
    querySelector: sel => sel === '#brewDemo canvas' ? stageCanvas : null,
  };
  const doc = {
    getElementById: id => byId[id] || null,
    createElement(tag) {
      if (tag === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext: () => fakeCtx,
          captureStream: () => ({getVideoTracks: () => [{stop() { stoppedOut = true; }}], getTracks: () => [{stop() { stoppedOut = true; }}]}),
        };
      }
      if (tag === 'video') {
        return {readyState: 0, play: () => Promise.resolve(), pause() {}};
      }
      return {};
    },
  };

  const cap = createStageCompositeCapture({
    stageRoot,
    video: cameraVideo,
    document: doc,
    setIntervalFn: () => 42,
    clearIntervalFn: id => { if (id === 42) clearedTimer = true; },
  });
  assert.ok(cap);
  assert.equal(cap.videoSource, 'stage_display_composite_1280x720');
  assert.equal(cap.width, 1280);
  assert.equal(cap.height, 720);
  assert.ok(drawn.some(d => d.el === stageCanvas), 'draws 3D stage canvas');
  assert.ok(drawn.some(d => d.el === cameraVideo), 'draws camera video');
  assert.ok(drawn.some(d => d.el === roiCanvas), 'draws green ROI overlay');
  assert.ok(texts.some(t => t.includes('注水已完成 2 / 3 轮')), 'draws pour progress');
  assert.ok(texts.some(t => t.includes('你：好，我也完成第二轮注水了。')), 'draws user subtitle');
  assert.ok(texts.some(t => t.includes('小熊：现在开始第三段注水')), 'draws Bearista subtitle');
  cap.stop();
  assert.equal(clearedTimer, true);
  assert.equal(stoppedMirror, true);
  assert.equal(stoppedOut, true);
});
