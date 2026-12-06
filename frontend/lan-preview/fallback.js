const groups = [
  ['连续播放', [['lesson','完整手冲教学'], ['all','三段注水连播'], ['guidance','中途指导与答疑']]],
  ['准备', [['dripper','摆好器具'], ['paper','放入滤纸'], ['rinse','润湿滤纸'], ['paper_check','检查湿滤纸'], ['discard','倒掉润纸水'], ['assembly_check','检查壶口复位'], ['grounds','加入咖啡粉'], ['gear_return','器具归位']]],
  ['冲煮', [['1','第一段注水'], ['bloom','等待闷蒸'], ['2','第二段注水'], ['answer','第二段注水与答疑'], ['wait','观察水位回落'], ['3','第三段注水'], ['drawdown','滴滤与出杯']]],
];
const names = new Map(groups.flatMap(([, entries]) => entries));

function selectionFromURL() {
  const query = new URLSearchParams(location.search);
  const lesson = query.get('lesson');
  const requested = lesson ?? query.get('round');
  if (lesson === 'all' || !names.has(requested)) return 'lesson';
  return requested;
}

function urlFor(id) {
  const url = new URL(location.href);
  url.searchParams.delete('lesson');
  url.searchParams.delete('round');
  // Both selectors use “all”, for the whole lesson and the three pours respectively.
  if (id === 'all' || ['1', '2', '3'].includes(id)) url.searchParams.set('round', id);
  else url.searchParams.set('lesson', id === 'lesson' ? 'all' : id);
  return url;
}

const link = document.createElement('link');
link.rel = 'stylesheet';
link.href = '/fallback.css';
document.head.append(link);
document.documentElement.classList.add('coffee-film-page');
const app = document.getElementById('root') || document.body.appendChild(document.createElement('div'));
app.innerHTML = `
  <main class="coffee-film" aria-label="小熊手冲教学视频">
    <header class="coffee-film__heading">
      <div><p class="coffee-film__type">视频预览</p><h1>小熊手冲教学</h1></div>
      <label for="film-chapter">教学段落<select id="film-chapter"></select></label>
    </header>
    <div class="coffee-film__picture"><video controls playsinline muted preload="metadata" aria-label="手冲教学视频"></video></div>
    <footer class="coffee-film__foot"><p class="coffee-film__chapter" hidden></p><p class="coffee-film__note" hidden></p></footer>
    <div class="coffee-film__feedback"><span role="status"></span><button type="button" hidden></button></div>
  </main>`;
const player = app.querySelector('video');
const picker = app.querySelector('select');
const chapter = app.querySelector('.coffee-film__chapter');
const note = app.querySelector('.coffee-film__note');
const status = app.querySelector('[role="status"]');
const action = app.querySelector('button');
for (const [group, entries] of groups) {
  const options = document.createElement('optgroup');
  options.label = group;
  for (const [id, name] of entries) options.append(new Option(name, id));
  picker.append(options);
}

// This bonus clip is available when the published media set includes it.
const returnOption = Array.from(picker.options).find(option => option.value === 'gear_return');
returnOption.hidden = true;

let selected;
let manifest;
let generation = 0;
let retryLoad = false;

function showStatus(message = '', button = '') {
  status.textContent = message;
  action.textContent = button;
  action.hidden = !button;
}
function renderChapter() {
  const parts = manifest?.[selected]?.segments;
  const part = parts?.length > 1 ? parts.find(item => player.currentTime < item.end) || parts[parts.length - 1] : null;
  const name = part && names.get(part.id);
  chapter.hidden = !name;
  if (name && chapter.textContent !== name) chapter.textContent = name;
}
function annotateQuery() {
  const query = new URLSearchParams(location.search);
  const messages = [];
  if (query.has('shot') && query.get('shot') !== 'film') messages.push('视频使用录制时的镜头。');
  if (query.get('paperPhysics') === 'cloth' && ['paper','lesson'].includes(selected)) messages.push('本片演示刚体版滤纸。');
  note.textContent = messages.join(' ');
  note.hidden = !messages.length;
}
function onFailure() {
  retryLoad = true;
  showStatus('视频暂时无法加载。', '重新加载');
}
function play() {
  const current = generation;
  player.play()?.catch(error => {
    if (current !== generation || error.name === 'AbortError') return;
    if (error.name === 'NotAllowedError') showStatus('点按即可开始播放。', '播放视频');
    else onFailure();
  });
}
function select(id, autoplay = true) {
  generation++;
  retryLoad = false;
  selected = id;
  picker.value = id;
  player.setAttribute('aria-label', names.get(id));
  player.src = `/media/${id}.mp4`;
  player.muted = true;
  document.title = `${names.get(id)} · 小熊手冲教学`;
  annotateQuery();
  showStatus();
  renderChapter();
  player.load();
  if (autoplay) play();
}
picker.addEventListener('change', () => {
  const autoplay = !player.paused || player.ended || !!player.error;
  history.pushState(null, '', urlFor(picker.value));
  select(picker.value, autoplay);
});
window.addEventListener('popstate', () => select(selectionFromURL(), !player.paused || player.ended));
player.addEventListener('error', onFailure);
player.addEventListener('playing', () => showStatus());
player.addEventListener('timeupdate', renderChapter);
player.addEventListener('seeked', renderChapter);
action.addEventListener('click', () => retryLoad ? select(selected) : play());
select(selectionFromURL());

// Native playback works independently while the optional chapter markers load.
fetch('/media/manifest.json').then(response => response.ok ? response.json() : null)
  .then(data => { manifest = data?.programs; returnOption.hidden = !manifest?.gear_return; renderChapter(); }).catch(() => {});
