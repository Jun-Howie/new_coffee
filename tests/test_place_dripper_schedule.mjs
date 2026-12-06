import assert from 'node:assert/strict';
import {test} from 'node:test';
import {RTCVoice, RTC_PROTOCOL} from '../src/coffee_helper/static/rtc-voice.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const pageOpening = '好，今天选云南孟连卡蒂姆。你怕酸还是怕苦？先把玻璃分享壶放稳，再把白色滤杯稳稳架在壶口。';

function createRig({aiStatus = '就绪'} = {}) {
  let now = 1000;
  const sent = [], receipts = [], playbacks = [];
  const marker = {
    id: 'progress:1:dripper:0:place_dripper',
    session: 's1',
    epoch: 1,
    phase: 'dripper',
    phase_since: 0,
    label: '放上滤杯',
    fresh: true,
    revision: 2,
    instruction: '把分享壶放稳，再把滤杯架到壶口，让镜头看清杯内。',
    next_action: {key: 'place_dripper', instruction: '把分享壶放稳，再把滤杯架到壶口，让镜头看清杯内。'},
  };
  const state = {session: 's1', epoch: 1, phase: 'dripper', phase_since: 0, progress: marker};
  const rtc = new RTCVoice({
    monotonic: () => now,
    guidanceState: () => state,
    onGuidance: event => receipts.push(event),
    onPlayback: event => playbacks.push(event),
    request: async () => ({
      phase: 'dripper',
      epoch: 1,
      revision: 2,
      fresh: true,
      observation: {visible: 'clear', apparatus: 'carafe'},
      workflow: {progress: state.progress, pours: 0, next_action: marker.next_action, recipe: {bloom_seconds: 20}},
    }),
  });
  rtc.configure({enabled: true, provider: 'openplatform', endpoint: 'https://example.test', protocolId: RTC_PROTOCOL});
  const token = {
    session: 's1',
    connected: true,
    mediaReady: true,
    aiStatus,
    readySince: 0,
    inputAvailable: true,
    quietSince: 0,
    controller: new AbortController(),
    unsubscribe: [],
    client: {
      sendRawMessage: msg => sent.push(msg),
      sendPlatformText: msg => sent.push(msg),
      getPlaybackSnapshot: () => ({output: {}}),
    },
  };
  rtc.current = token;
  return {
    rtc,
    token,
    state,
    marker,
    sent,
    receipts,
    playbacks,
    advance: ms => {now += ms;},
  };
}

test('openplatform 待机 status unlocks user turn and settles proactive cue completion', async () => {
  const r = createRig({aiStatus: '正在倾听'});
  try {
    r.rtc.assistantChat(r.token, [{role: 'user', content: '你好'}]);
    assert.equal(r.token.awaitingUser, true);
    r.rtc.remoteStatus(r.token, {aiStatus: '动作中'});
    r.rtc.remoteStatus(r.token, {aiStatus: '待机'});
    assert.equal(r.token.awaitingUser, false, '待机 must be treated as idle status');

    r.advance(700);
    r.rtc.offerProgress(r.marker);
    await tick();
    assert.equal(r.sent.length, 1, 'cue submits when provider idle state is 待机');

    r.rtc.remoteStatus(r.token, {aiStatus: '平台侧指令'});
    r.rtc.playbackEvent(r.token, 'start', {playbackId: 'p1', generation: 1});
    r.rtc.assistantChat(r.token, [{role: 'assistant', content: '先把分享壶放稳，再把滤杯架到壶口。'}]);
    r.token.guidanceContext.audioEnded = true;
    r.token.guidanceContext.audioEndedAt = 1800;
    r.rtc.playbackEvent(r.token, 'end', {playbackId: 'p1', generation: 1, reason: 'completed'});
    r.rtc.remoteStatus(r.token, {aiStatus: '待机'});
    r.advance(700);
    r.rtc.flushGuidance();

    const completed = r.receipts.find(e => e.id === r.marker.id && e.stage === 'completed');
    assert.ok(completed, 'proactive cue settles to completed under 待机');
    assert.equal(typeof completed.wait_to_play_ms, 'number');
  } finally {
    r.rtc.stop();
  }
});

test('card selection replaces an unsent greeting and covers the dripper cue after it plays', async () => {
  const r = createRig();
  try {
    r.rtc.offerOpening('s1', '今天想喝什么咖啡啊？');
    r.rtc.noteBeanSelected({source: 'page', opening: pageOpening});
    r.rtc.offerProgress(r.marker);
    assert.deepEqual(r.sent, [{type: 'speak', kind: 'text', data: pageOpening}]);
    r.rtc.remoteStatus(r.token, {aiStatus: '平台侧指令'});
    r.rtc.playbackEvent(r.token, 'start', {playbackId: 'page-open', generation: 1});
    r.token.guidanceContext.audioEnded = true;
    r.token.guidanceContext.audioEndedAt = 1000;
    r.rtc.playbackEvent(r.token, 'end', {playbackId: 'page-open', generation: 1, reason: 'completed'});
    r.rtc.remoteStatus(r.token, {aiStatus: '待机'});
    r.advance(700);
    r.rtc.flushGuidance();
    r.rtc.flushGuidance();
    r.rtc.noteBeanSelected({source: 'page', opening: pageOpening});
    assert.equal(r.sent.length, 1);
    assert.ok(r.receipts.some(e => e.id === 'opening:s1:bean' && e.stage === 'completed'));
    assert.ok(r.receipts.some(e => e.id === r.marker.id && e.stage === 'covered'));
  } finally {
    r.rtc.stop();
  }
});

test('card opening waits for the greeting already playing and can yield to the dripper cue', async () => {
  const r = createRig();
  try {
    r.rtc.offerOpening('s1', '今天想喝什么咖啡啊？');
    r.rtc.flushGuidance();
    r.rtc.remoteStatus(r.token, {aiStatus: '平台侧指令'});
    r.rtc.playbackEvent(r.token, 'start', {playbackId: 'greeting', generation: 1});
    r.rtc.noteBeanSelected({source: 'page', opening: pageOpening});
    assert.equal(r.sent.length, 1);
    r.rtc.playbackEvent(r.token, 'end', {playbackId: 'greeting', generation: 1, reason: 'interrupted'});
    r.rtc.remoteStatus(r.token, {aiStatus: '待机'});
    r.advance(700);
    r.rtc.flushGuidance();
    assert.equal(r.sent[1].data, pageOpening);
    r.rtc.remoteStatus(r.token, {aiStatus: '平台侧指令'});
    r.rtc.playbackEvent(r.token, 'start', {playbackId: 'page-opening', generation: 1});
    r.rtc.offerProgress(r.marker);
    r.rtc.playbackEvent(r.token, 'end', {playbackId: 'page-opening', generation: 1, reason: 'interrupted'});
    r.rtc.remoteStatus(r.token, {aiStatus: '待机'});
    r.advance(700);
    r.rtc.flushGuidance();
    await tick();
    assert.ok(r.receipts.some(e => e.id === 'opening:s1:bean' && e.stage === 'interrupted'));
    assert.ok(r.receipts.some(e => e.id === r.marker.id && e.stage === 'submitted'));
  } finally {
    r.rtc.stop();
  }
});

test('place_dripper is marked covered without duplicate speech when bean selection opening finishes playing', async () => {
  const r = createRig({aiStatus: '动作中'});
  try {
    r.token.awaitingUser = true;
    r.token.userBusyObserved = true;
    r.token.userMessageAt = 900;
    r.rtc.noteBeanSelected({source: 'voice', covers_action: 'place_dripper'});
    r.rtc.captionMessage(r.token, {
      type: 'coffee.caption',
      data: {
        sequence: 1,
        turn: 1,
        role: 'assistant',
        content: '好，今天选云南孟连卡蒂姆。别管桌上其他家伙事儿，先把玻璃分享壶放稳，再把白色滤杯稳稳架在壶口，咱们马上开冲！',
      },
    });
    r.rtc.playbackEvent(r.token, 'start', {playbackId: 'bean-open', generation: 1});
    r.token.speaking = true;

    // Camera opens while bean-selection opening is still speaking
    r.rtc.offerProgress(r.marker);
    await tick();
    assert.equal(r.sent.length, 0);
    assert.ok(r.receipts.some(e => e.stage === 'held' && e.reason === 'awaiting_bean_reply'));
    r.advance(14000);
    r.rtc.flushGuidance();
    assert.equal(r.token.beanSelectionSpeech.settled, false, 'a long opening is still valid until playback ends');

    // Bean-selection speech completes -> user heard place_dripper!
    r.token.speaking = false;
    r.rtc.playbackEvent(r.token, 'end', {playbackId: 'bean-open', generation: 1, reason: 'completed', positionMs: 4200});
    assert.match(r.playbacks.at(-1).text, /白色滤杯稳稳架/);
    r.rtc.remoteStatus(r.token, {aiStatus: '待机'});
    r.advance(700);
    r.rtc.flushGuidance();
    await tick();

    assert.equal(r.sent.length, 0, 'covered place_dripper must not immediately double-announce');
    assert.ok(r.receipts.some(e => e.id === r.marker.id && e.stage === 'covered' && e.reason === 'bean_selection_opening'));
  } finally {
    r.rtc.stop();
  }
});

test('place_dripper replays when bean selection speech is interrupted and step is still applicable', async () => {
  const r = createRig({aiStatus: '动作中'});
  try {
    r.token.awaitingUser = true;
    r.token.userBusyObserved = true;
    r.token.userMessageAt = 900;
    r.rtc.noteBeanSelected({source: 'voice', covers_action: 'place_dripper'});
    r.rtc.playbackEvent(r.token, 'start', {playbackId: 'bean-open', generation: 1});
    r.rtc.offerProgress(r.marker);
    await tick();
    assert.equal(r.sent.length, 0);

    // Playback interrupted before completion -> user did not hear the instruction
    r.rtc.playbackEvent(r.token, 'end', {playbackId: 'bean-open', generation: 1, reason: 'interrupted'});
    r.rtc.remoteStatus(r.token, {aiStatus: '待机'});
    r.advance(700);
    r.rtc.flushGuidance();
    await tick();

    assert.equal(r.sent.length, 1, 'unheard place_dripper replays once channel settles');
    const submitted = r.receipts.find(e => e.id === r.marker.id && e.stage === 'submitted');
    assert.ok(submitted);
    assert.equal(submitted.reason, 'unheard_bean_opening');
    assert.equal(typeof submitted.wait_to_submit_ms, 'number');
  } finally {
    r.rtc.stop();
  }
});


test('idle scheduler keeps a deferred progress cue without treating null as guidance', () => {
  const r = createRig();
  try {
    r.state.progress = {...r.marker, auto_announce: false};
    r.token.guidanceContext = {kind: 'guidance', text: 'previous reminder'};

    assert.doesNotThrow(() => r.rtc.offerProgress(r.state.progress));
    assert.equal(r.rtc.progress.stage, 'queued');
    assert.equal(r.sent.length, 0);
    assert.equal(r.rtc.currentGuidance(null), false);
  } finally {
    r.rtc.stop();
  }
});

test('idle scheduler handles an old context when neither guidance nor progress exists', () => {
  const r = createRig();
  try {
    r.state.progress = null;
    r.token.guidanceContext = {kind: 'guidance', text: 'previous reminder'};

    assert.doesNotThrow(() => r.rtc.flushGuidance());
    assert.equal(r.sent.length, 0);
    assert.equal(r.rtc.progress, null);
    assert.equal(r.rtc.guidance, null);
  } finally {
    r.rtc.stop();
  }
});

test('bean_selected arriving while channel is 待机 waits for delayed TTS start before covering place_dripper', async () => {
  const r = createRig({aiStatus: '待机'});
  try {
    r.rtc.noteBeanSelected({source: 'voice', covers_action: 'place_dripper'});
    r.rtc.offerProgress(r.marker);
    await tick();
    assert.equal(r.sent.length, 0, 'must not double-announce during pre-TTS idle synthesis gap');
    assert.ok(r.receipts.some(e => e.id === r.marker.id && e.stage === 'held' && e.reason === 'awaiting_bean_reply'));

    r.advance(900);
    r.rtc.remoteStatus(r.token, {aiStatus: '动作中'});
    r.rtc.playbackEvent(r.token, 'start', {playbackId: 'delayed-bean-open', generation: 1});
    r.rtc.captionMessage(r.token, {
      type: 'coffee.caption',
      data: {sequence: 1, turn: 1, role: 'assistant', content: pageOpening},
    });
    r.rtc.playbackEvent(r.token, 'end', {playbackId: 'delayed-bean-open', generation: 1, reason: 'completed'});
    r.rtc.remoteStatus(r.token, {aiStatus: '待机'});
    r.advance(700);
    r.rtc.flushGuidance();
    await tick();

    assert.equal(r.sent.length, 0, 'delayed bean TTS still covers place_dripper without duplicate cue');
    assert.ok(r.receipts.some(e => e.id === r.marker.id && e.stage === 'covered' && e.reason === 'bean_selection_opening'));
  } finally {
    r.rtc.stop();
  }
});

test('bean_selected under 待机 replays place_dripper after grace window when no TTS ever starts', async () => {
  const r = createRig({aiStatus: '待机'});
  try {
    r.rtc.noteBeanSelected({source: 'voice', covers_action: 'place_dripper'});
    r.rtc.offerProgress(r.marker);
    await tick();
    assert.equal(r.sent.length, 0);

    r.advance(3600);
    r.rtc.flushGuidance();
    await tick();
    r.rtc.flushGuidance();

    assert.equal(r.sent.length, 1, 'unheard place_dripper submits after start grace window expires');
    const submitted = r.receipts.find(e => e.id === r.marker.id && e.stage === 'submitted');
    assert.equal(submitted?.reason, 'unheard_bean_opening');
  } finally {
    r.rtc.stop();
  }
});

test('pause and reconnect during camera startup preserve covered place_dripper within the same session', async () => {
  const r = createRig({aiStatus: '动作中'});
  try {
    r.rtc.guidanceSession = 's1';
    r.rtc.noteBeanSelected({session: 's1', source: 'voice', covers_action: 'place_dripper'});
    r.rtc.playbackEvent(r.token, 'start', {playbackId: 'bean-open', generation: 1});
    r.rtc.captionMessage(r.token, {
      type: 'coffee.caption',
      data: {sequence: 1, turn: 1, role: 'assistant', content: pageOpening},
    });
    r.rtc.playbackEvent(r.token, 'end', {playbackId: 'bean-open', generation: 1, reason: 'completed'});

    // Transient disconnect/visibility pause happens before camera finishes opening
    r.rtc.pause();
    const resumedToken = {
      session: 's1',
      connected: true,
      mediaReady: true,
      aiStatus: '待机',
      readySince: 0,
      inputAvailable: true,
      quietSince: 0,
      controller: new AbortController(),
      unsubscribe: [],
      client: r.token.client,
    };
    r.rtc.current = resumedToken;
    r.rtc.syncBeanState(resumedToken, 's1');
    r.advance(700);
    r.rtc.offerProgress(r.marker);
    await tick();

    assert.equal(r.sent.length, 0, 'covered action survives pause/resume in same session');
    assert.ok(r.receipts.some(e => e.id === r.marker.id && e.stage === 'covered'));
  } finally {
    r.rtc.stop();
  }
});

test('unsent initial greeting is cancelled on voice bean selection and pre-selection clarification interrupt is ignored', async () => {
  const r = createRig({aiStatus: '正在倾听'});
  try {
    r.token.readySince = null;
    r.rtc.offerOpening('s1', '今天想喝什么咖啡啊？');
    r.rtc.captionMessage(r.token, {
      type: 'coffee.caption',
      data: {sequence: 1, turn: 1, role: 'assistant', content: '你说的是云南孟连这支吗？'},
    });
    r.rtc.playbackEvent(r.token, 'start', {playbackId: 'clarify', generation: 1});
    r.advance(200);

    // User confirms bean while clarification playback has not emitted end yet
    r.rtc.noteBeanSelected({session: 's1', source: 'voice', covers_action: 'place_dripper'});
    assert.equal(r.rtc.opening, null, 'unsent initial greeting must be cleared on voice bean selection');
    assert.ok(r.receipts.some(e => e.id === 'opening:s1' && e.stage === 'interrupted'));

    // Late interrupted end from old clarification must NOT lock beanSelectionSpeech as unheard
    r.rtc.playbackEvent(r.token, 'end', {playbackId: 'clarify', generation: 1, reason: 'interrupted'});
    assert.equal(r.token.beanSelectionSpeech.settled, false);

    // Real bean-selection opening plays and covers place_dripper
    r.rtc.captionMessage(r.token, {
      type: 'coffee.caption',
      data: {sequence: 2, turn: 2, role: 'assistant', content: pageOpening},
    });
    r.rtc.playbackEvent(r.token, 'start', {playbackId: 'bean-commit', generation: 1});
    r.rtc.playbackEvent(r.token, 'end', {playbackId: 'bean-commit', generation: 1, reason: 'completed'});
    r.rtc.remoteStatus(r.token, {aiStatus: '待机'});
    r.advance(700);
    r.rtc.offerProgress(r.marker);
    await tick();

    assert.equal(r.sent.length, 0, 'neither stale greeting nor duplicate place_dripper should be sent');
    assert.ok(r.receipts.some(e => e.id === r.marker.id && e.stage === 'covered'));
  } finally {
    r.rtc.stop();
  }
});
