import assert from 'node:assert/strict';
import {test} from 'node:test';
import {RTCVoice} from '../src/coffee_helper/static/rtc-voice.js';

test('playback duration uses the browser clock and stops at interruption', () => {
  let now = 100;
  const events = [];
  const rtc = new RTCVoice({request: async () => {}, monotonic: () => now,
    onPlayback: event => events.push(event)});
  rtc.valid = () => true;
  rtc.completePreview = () => {};
  rtc.flushGuidance = () => {};
  const token = {};
  const playback = {playbackId: 'audio-1', generation: 1};
  rtc.playbackEvent(token, 'start', playback);
  now = 740;
  rtc.playbackEvent(token, 'end', {...playback, reason: 'interrupted'});
  now = 1000;
  rtc.playbackEvent(token, 'end', {...playback, reason: 'completed'});
  assert.equal(events.length, 2);
  assert.equal(events[1].playbackDurationMs, 640);
  assert.equal(events[1].reason, 'interrupted');
});

test('callback caption arrives before provider text without clearing the answer twice', () => {
  const events = [];
  const rtc = new RTCVoice({request: async () => {}, onCaption: event => events.push(event)});
  rtc.valid = () => true;
  rtc.config = {provider: 'openplatform'};
  rtc.current = {session: 'live'};
  rtc.callbackCaption({session: 'live', sequence: 1, text: '选哪款'});
  rtc.emitCaption({role: 'assistant', text: '我推荐这款'});
  rtc.captionMessage(rtc.current, {type: 'coffee.caption', data: {
    turn: 1, sequence: 1, role: 'user', content: '选哪款',
  }});
  rtc.callbackCaption({session: 'other', sequence: 2, text: '错误会话'});
  rtc.callbackCaption({session: 'live', sequence: 1, text: '重复'});
  assert.equal(events.filter(event => event.clearAnswer).length, 1);
  assert.equal(events.at(-1).role, 'assistant');
});

test('late partial transcript cannot overwrite a full callback caption', () => {
  const events = [];
  const rtc = new RTCVoice({request: async () => {}, onCaption: event => events.push(event)});
  rtc.valid = () => true;
  rtc.config = {provider: 'openplatform'};
  rtc.current = {session: 'live'};
  rtc.callbackCaption({session: 'live', sequence: 1, text: '选第一款咖啡'});
  for(const [sequence, content] of [[1, '选第一'], [2, '选第一款咖啡']]){
    rtc.captionMessage(rtc.current, {type: 'coffee.caption', data: {
      turn: 1, sequence, role: 'user', content,
    }});
  }
  assert.equal(events.length, 1);
  rtc.captionMessage(rtc.current, {type: 'coffee.caption', data: {
    turn: 2, sequence: 3, role: 'user', content: '选第一款咖啡',
  }});
  assert.equal(events.length, 2);
  assert.equal(events[1].clearAnswer, true);
});
