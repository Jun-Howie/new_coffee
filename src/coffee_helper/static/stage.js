const host = document.getElementById('stage');
const recipe = {grams: 20, rounds: 3, bloomSeconds: 20};
let current = null;

function pause(seconds, signal) {
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, seconds * 1000);
    signal.addEventListener('abort', finish, {once: true});
    if (signal.aborted) finish();
  });
}

async function playDisplay(run) {
  const {createBrewStage} = await import('./stage-webgpu/index.js');
  if (run.controller.signal.aborted) return;
  run.stage = createBrewStage(host, {fitViewport: true, recipe});
  const {stage, controller} = run;
  const {signal} = controller;
  await stage.ready;
  if (signal.aborted) return;
  // Keep the poster until the ready scene has reached the browser's paint cycle.
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
  if (signal.aborted) return;
  host.dataset.status = 'ready';
  await pause(2, signal);

  async function step(id, options = {}, holdSeconds = 0) {
    if (signal.aborted) return;
    host.dataset.stage = id;
    const completed = stage.enterStage(id, {...recipe, ...options});
    if (holdSeconds) {
      // These waiting poses intentionally continue until the next stage.
      await Promise.race([completed, pause(holdSeconds, signal)]);
    } else {
      await completed;
    }
  }

  while (!signal.aborted) {
    await step('place_dripper');
    await step('place_paper');
    await step('rinse');
    await step('discard_rinse');
    await step('add_grounds');
    await step('pour', {round: 1});
    await step('bloom', {}, recipe.bloomSeconds);
    await step('pour', {round: 2});
    await step('wait_level', {round: 3}, 12);
    await step('pour', {round: 3});
    await step('drawdown', {}, 20);
    await step('serve');
    await pause(8, signal);
    if (signal.aborted) return;
    await stage.reset();
    await pause(2, signal);
  }
}

function start() {
  if (current) return;
  host.dataset.status = 'loading';
  if (!navigator.gpu) {
    host.dataset.status = 'unavailable';
    return;
  }
  const run = {
    stage: null,
    controller: new AbortController(),
  };
  current = run;
  void playDisplay(run).catch(error => {
    if (run.controller.signal.aborted) return;
    console.error('Unable to load the brew stage', error);
    host.dataset.status = 'error';
    stop();
  });
}

function stop() {
  if (!current) return;
  current.controller.abort();
  current.stage?.dispose();
  current = null;
}

window.addEventListener('pagehide', stop);
window.addEventListener('pageshow', event => {
  if (event.persisted) start();
});
start();
