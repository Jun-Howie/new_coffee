import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createStageLiveView} from '../src/coffee_helper/static/stage-live.js';

function fixture(pathname = '/stage') {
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
      append(...nodes) { this.children.push(...nodes); },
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
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
  };
  return {view: createStageLiveView(document, {pathname, search: ''}), document, elements,
    ready() {elements.get('brewDemo').dataset.modelStatus = 'ready'; changed();}};
}

test('fullscreen reuses the live stage and waits for prewarm before enabling media', () => {
  const f = fixture();
  f.view.render({canStart: true, active: false, starting: false});
  const button = f.elements.get('start');
  assert.equal(button.disabled, true);
  assert.equal(f.elements.get('saveData').checked, false);
  assert.equal(f.elements.get('recordMic').checked, false);
  assert.equal(f.elements.get('source').value, 'camera');
  f.ready();
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, '开启语音和摄像头');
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

test('ordinary live page keeps its own layout and recording preferences', () => {
  const f = fixture('/');
  assert.equal(f.view, null);
  assert.equal(f.document.body.children.length, 0);
  assert.equal(f.elements.size, 0);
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
  for (const id of ['video', 'empty', 'stop', 'voiceMute', 'beanOptions', 'phase', 'timer', 'liveBadge', 'beanSelection', 'voiceQuestion', 'voiceAnswer', 'manual'])
    assert.equal(contains(panel, f.elements.get(id)), true, id);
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
  toggle.click();
  f.view.render({canStart: true, active: true, starting: false});
  assert.equal(panel.dataset.open, 'false', 'a later render keeps a collapsed panel collapsed');
});

test('floating panel header drags inside the viewport', () => {
  const f = fixture();
  const panel = f.document.body.children[0].children[4];
  const header = panel.children[0];
  const close = header.children[1];
  panel.getBoundingClientRect = () => ({left: 100, top: 80, width: 320, height: 200, right: 420, bottom: 280});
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
    header.dispatchEvent({type: 'pointermove', pointerId: 2, clientX: -40, clientY: -30});
    assert.equal(panel.style.left, '0px');
    assert.equal(panel.style.top, '0px');
    header.dispatchEvent({type: 'pointerup', pointerId: 2});
  } finally {
    globalThis.innerWidth = previous.innerWidth;
    globalThis.innerHeight = previous.innerHeight;
  }
});
