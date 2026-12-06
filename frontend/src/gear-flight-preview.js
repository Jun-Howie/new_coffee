const stage = document.getElementById('stage');
const controls = document.querySelector('aside');
const playback = controls.querySelector('button');
const slider = controls.querySelector('input');
const status = document.getElementById('status');
const context = {preview: true, gearFlight: true, round: 1, rounds: 3, grams: 20};

async function startFlight() {
  const {createRiggedBearista} = await import('./stage-webgpu/index.js');
  const rig = await createRiggedBearista(stage, {fitViewport: true});
  const duration = rig.actionDurationMs('gear_return', context) / 1000;
  let elapsed = 0, frame = null, previous;
  let playing = true;
  function draw() {
    rig.setBrewFrame('gear_return', elapsed / duration, context);
    slider.value = String(elapsed);
  }
  function tick(now) {
    const delta = previous === undefined ? 0 : (now - previous) / 1000;
    previous = now;
    elapsed = (elapsed + delta) % duration;
    draw();
    frame = requestAnimationFrame(tick);
  }
  function schedule() {
    cancelAnimationFrame(frame);
    previous = undefined;
    if (playing && !document.hidden) frame = requestAnimationFrame(tick);
    playback.textContent = playing ? '暂停' : '播放';
  }
  playback.onclick = () => { playing = !playing; schedule(); };
  slider.oninput = () => {
    playing = false;
    schedule();
    elapsed = Number(slider.value);
    draw();
  };
  document.addEventListener('visibilitychange', schedule);
  slider.max = String(duration);
  status.hidden = true;
  draw();
  controls.hidden = false;
  schedule();
}

function showRecording() {
  stage.hidden = controls.hidden = status.hidden = true;
  const film = document.getElementById('film');
  film.hidden = false;
  film.onerror = () => {
    film.hidden = true;
    const fallback = document.getElementById('fallback');
    fallback.onerror = () => {
      fallback.hidden = true;
      status.textContent = '演示暂时无法加载，请刷新重试。';
      status.hidden = false;
    };
    fallback.src = './gear-flight.gif';
    fallback.hidden = false;
  };
  film.src = './gear-flight.mp4';
  film.play().catch(() => {}); // A tap on the native controls resumes when autoplay is unavailable.
}

if (window.isSecureContext && navigator.gpu) startFlight().catch(showRecording);
else showRecording();
