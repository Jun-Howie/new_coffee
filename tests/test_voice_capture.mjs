import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {PCMResampler} from '../src/coffee_helper/static/voice-capture-processor.js';
import {VoiceDetector, encodeWav} from '../src/coffee_helper/static/voice-qa.js';

const frame = value => new Float32Array(320).fill(value);
for (const rate of [16000, 44100, 48000, 96000]) {
  const converter = new PCMResampler(rate), frames = [];
  for (let i = 0; i < rate; i += 128) {
    const length = Math.min(128, rate - i);
    converter.push([new Float32Array(length).fill(.6), new Float32Array(length).fill(.2)], samples => frames.push(samples));
  }
  assert.equal(frames.length, 50, `sample count at ${rate}`);
  assert.ok(frames.every(samples => samples.every(value => Math.abs(value - .4) < 1e-6)));
  converter.reset(); assert.equal(converter.frame.length, 0);
}
{
  const converter = new PCMResampler(48000), output = [];
  const source = Float32Array.from({length: 48000}, (_, i) => .5 * Math.sin(2 * Math.PI * 440 * i / 48000));
  for (let i = 0; i < source.length; i += 128) converter.push([source.subarray(i, i + 128)], samples => output.push(...samples));
  const crossings = output.slice(1).reduce((count, value, i) => count + (output[i] <= 0 && value > 0 ? 1 : 0), 0);
  assert.ok(Math.abs(crossings - 440) <= 1);
}
{
  const vad = new VoiceDetector();
  for (let i = 0; i < 10000; i++) assert.equal(vad.push(frame(i % 2 ? .005 : 0)), null);
  assert.equal(vad.active, false); assert.equal(vad.pre.length, 10); assert.equal(vad.frames.length, 0);
  vad.push(frame(.03));
  assert.equal(vad.active, false); assert.equal(vad.onset, 320, 'reserve a question on its first 20ms frame');
  vad.push(frame(0)); assert.equal(vad.onset, 0, 'false onset releases the reservation');
  for (let i = 0; i < 3; i++) vad.push(frame(.03));
  assert.equal(vad.active, true);
  for (let i = 0; i < 24; i++) assert.equal(vad.push(frame(0)), null);
  assert.equal(vad.active, false);
  let result;
  for (let i = 0; i < 15; i++) vad.push(frame(.03));
  for (let i = 0; i < 15; i++) assert.equal(vad.push(frame(0)), null);
  assert.equal(vad.active, true, '300ms mid-question pause does not cut the question');
  for (let i = 0; i < 10; i++) assert.equal(vad.push(frame(.03)), null);
  for (let i = 0; i < 23; i++) assert.equal(vad.push(frame(0)), null);
  assert.equal(vad.active, true, '460ms silence keeps the turn open');
  result = vad.push(frame(0)); assert.ok(result.length >= 64 * 320); assert.equal(vad.active, false, '480ms silence ends the question');
  for (let i = 0; i < 1000; i++) { result = vad.push(frame(.03)); if (result) break; }
  assert.equal(result.length, 16000 * 12); assert.equal(vad.frames.length, 0);
  const wav = await encodeWav(Float32Array.from([-2, -1, 0, .5, 1, 2])).arrayBuffer(), view = new DataView(wav);
  assert.equal(new TextDecoder().decode(wav.slice(0, 4)), 'RIFF');
  assert.equal(view.getUint16(20, true), 1); assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint32(24, true), 16000); assert.equal(view.getUint16(34, true), 16);
  assert.equal(view.getUint32(40, true), 12); assert.equal(view.getInt16(44, true), -32768);
  assert.equal(view.getInt16(54, true), 32767);
}
{
  let Processor;
  const context = vm.createContext({AudioWorkletProcessor: class {constructor() {this.port = {postMessage: message => messages.push(message)};}},
    sampleRate: 48000, registerProcessor: (name, value) => {assert.equal(name, 'voice-capture'); Processor = value;}});
  const messages = [];
  vm.runInContext(readFileSync(new URL('../src/coffee_helper/static/voice-capture-processor.js', import.meta.url), 'utf8').replace('export class', 'class'), context);
  const processor = new Processor(), output = [new Float32Array(128).fill(1)];
  processor.port.onmessage({data: {enabled: true, epoch: 5}});
  for (let i = 0; i < 8; i++) processor.process([[new Float32Array(128).fill(.4)]], [output]);
  assert.ok(output[0].every(value => value === 0)); assert.equal(messages.length, 1); assert.equal(messages[0].epoch, 5);
  processor.port.onmessage({data: {enabled: false, epoch: 6}});
  for (let i = 0; i < 8; i++) processor.process([[new Float32Array(128).fill(.4)]], [output]);
  assert.equal(messages.length, 1); assert.equal(processor.converter.frame.length, 0);
  processor.port.onmessage({data: {stop: true}});
  assert.equal(processor.process([[]], [output]), false);
}
console.log('Voice capture: mono resampling, silent worklet, VAD bounds/idle/hysteresis, PCM16 WAV passed');
