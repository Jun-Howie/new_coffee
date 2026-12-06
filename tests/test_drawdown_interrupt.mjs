import assert from 'node:assert/strict';
import {RTCVoice, RTC_PROTOCOL} from '../src/coffee_helper/static/rtc-voice.js';

const turn = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  let now = 1000;
  let proofReads = 0;
  const sent = [], receipts = [];
  const marker = {
    id: 'last-drip', session: 'cup', epoch: 1, phase: 'drawdown', phase_since: 20,
    label: '检查最后几滴', fresh: true, revision: 1,
    instruction: '最后一滴落完后，请确认完成。',
    next_action: {key: 'check_last_drip', instruction: '最后一滴落完后，请确认完成。'},
  };
  const state = {session: 'cup', epoch: 1, phase: 'drawdown', phase_since: 20, progress: marker};
  const rtc = new RTCVoice({
    monotonic: () => now,
    guidanceState: () => state,
    onGuidance: event => receipts.push(event),
    request: async () => {
      proofReads++;
      return {phase: state.phase, epoch: state.epoch, revision: marker.revision, fresh: true,
        observation: {flow: 'no'}, workflow: {progress: state.progress, next_action: marker.next_action}};
    },
  });
  rtc.configure({enabled: true, provider: 'openplatform', endpoint: 'https://example.test', protocolId: RTC_PROTOCOL});
  const token = {
    session: 'cup', connected: true, mediaReady: true, aiStatus: '就绪', readySince: 0,
    inputAvailable: true, quietSince: 0, controller: new AbortController(), unsubscribe: [],
    client: {sendPlatformText: text => sent.push(text), getPlaybackSnapshot: () => ({output: {}})},
  };
  rtc.current = token;
  const status = aiStatus => rtc.remoteStatus(token, {aiStatus});
  const playback = (type, id, reason) => rtc.playbackEvent(token, type,
    {playbackId: id, generation: 1, ...(reason ? {reason} : {})});
  return {rtc, token, state, marker, sent, receipts, status, playback,
    advance: milliseconds => {now += milliseconds;}, get proofReads() {return proofReads;}};
}

async function interruptedCue(f) {
  f.rtc.offerProgress(f.marker);
  await turn();
  assert.equal(f.sent.length, 1, 'initial drip reminder is submitted');
  f.status('平台侧指令');
  f.playback('start', 'drip-reminder');
  f.rtc.assistantChat(f.token, [{role: 'assistant', content: '最后一滴落完后，请确认完成。'}]);
  f.status('正在倾听');
  f.playback('end', 'drip-reminder', 'interrupted');
  f.rtc.assistantChat(f.token, [{role: 'user', id: 'question', content: '咖啡豆应该怎么保存？'}]);
  assert.equal(f.rtc.progress.userDeferred, true);
  assert.ok(f.receipts.some(event => event.stage === 'interrupted'));
  assert.equal(f.receipts.some(event => event.stage === 'completed'), false,
    'interrupted first utterance cannot complete the milestone');
}

async function finishAnswer(f) {
  f.status('思考中');
  f.rtc.assistantChat(f.token, [{role: 'assistant', id: 'answer', content: '密封避光保存。'}]);
  f.playback('start', 'knowledge-answer');
  f.advance(1800);
  f.rtc.flushGuidance();
  await turn();
  assert.equal(f.sent.length, 1, 'queued drip reminder waits for the entire user answer');
  f.playback('end', 'knowledge-answer', 'completed');
  f.status('就绪');
  f.advance(700);
  f.rtc.flushGuidance();
  await turn();
}

{
  const f = fixture();
  try {
    await interruptedCue(f);
    await finishAnswer(f);
    assert.equal(f.sent.length, 2, 'still-current drip reminder resumes after the answer');
    assert.equal(f.proofReads, 2, 'recovery validates a new observation');
    assert.ok(f.sent[1].includes(f.marker.instruction));
    assert.equal(f.rtc.progress.userDeferred, true);
    f.status('平台侧指令');
    f.playback('start', 'drip-recovery');
    f.rtc.assistantChat(f.token, [{role: 'assistant', content: '最后几滴落完了吗？滴完后可以确认完成。'}]);
    const pending = f.token.guidanceContext;
    pending.audioEnded = true;
    pending.audioEndedAt = 3500;
    f.playback('end', 'drip-recovery', 'completed');
    f.status('就绪');
    f.advance(700);
    f.rtc.flushGuidance();
    assert.ok(f.receipts.some(event => event.id === f.marker.id && event.stage === 'completed'));
    f.rtc.flushGuidance();
    await turn();
    assert.equal(f.sent.length, 2, 'completed reminder is not repeated');
  } finally {f.rtc.stop();}
}

{
  const f = fixture();
  try {
    await interruptedCue(f);
    f.state.phase = 'done';
    f.state.phase_since = 25;
    f.state.progress = null;
    await finishAnswer(f);
    f.advance(5000);
    f.rtc.flushGuidance();
    await turn();
    assert.equal(f.sent.length, 1, 'finished brew drops the obsolete drip reminder');
    assert.equal(f.proofReads, 1, 'obsolete reminder is never revalidated or submitted');
    assert.equal(f.receipts.some(event => event.id === f.marker.id && event.stage === 'completed'), false);
  } finally {f.rtc.stop();}
}
console.log('Interrupted drip cue waits for the answer, revalidates current progress, and drops obsolete milestones.');
