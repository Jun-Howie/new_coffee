import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sampleFirstPour, POUR_STREAM_ONSET } from '../src/stage-webgpu/scene/first-pour.js';
import { FIRST_PAPER_CONTACT, paperRinseAim, paperRinseArrival, paperWetAt } from '../src/stage-webgpu/scene/paper-rinse.js';
import { LOOP_WINDOWS } from '../src/stage-webgpu/scene/stage-interactions.js';

test('the rinse repeats on the same paper fibres at the same angular speed', () => {
  const {loopStart,loopEnd} = LOOP_WINDOWS.rinse;
  const start = paperRinseAim(loopStart), end = paperRinseAim(loopEnd);
  assert.ok(Math.hypot(start.u-end.u,start.h-end.h) < 1e-6);
  const speed = t => (paperRinseAim(t+.001).u-paperRinseAim(t-.001).u)/.002;
  assert.ok(Math.abs(speed(loopStart)-speed(loopEnd)) < 1e-6);
});

test('rinse wets the point of contact first, runs down its side and leaves the opposite side dry', () => {
  assert.ok(Math.abs(FIRST_PAPER_CONTACT-POUR_STREAM_ONSET-sampleFirstPour(FIRST_PAPER_CONTACT).flight)<1e-8);
  const {u,h}=paperRinseAim(FIRST_PAPER_CONTACT);
  const contact=paperRinseArrival(u,h), below=paperRinseArrival(u,h-.30);
  const rim=paperRinseArrival(u,1), opposite=paperRinseArrival((u+.5)%1,h);
  assert.equal(contact,FIRST_PAPER_CONTACT);
  assert.equal(paperWetAt(contact-.001,contact),0);
  assert.ok(below>contact && below<contact+.45);
  assert.ok(rim>below+.5);
  assert.ok(opposite>contact+1.5);
  assert.equal(paperWetAt(below+.34,below),1);
  assert.equal(paperWetAt(below+.34,opposite),0);
});

test('the moving upper-wall pour, seam and tip share one reproducible wetting field', () => {
  for (let t=FIRST_PAPER_CONTACT; t<8.91; t+=.025) {
    const {u,h}=paperRinseAim(t);
    assert.ok(h>.73 && h<.86);
    assert.ok(paperRinseArrival(u,h)<t+.018,'wet front must reach the actual jet footprint');
  }
  const tip=paperRinseArrival(0,0);
  for (let j=0; j<=32; j++) {
    const p=j/32;
    assert.equal(paperRinseArrival(p,0),tip);
    assert.equal(paperRinseArrival(0,p),paperRinseArrival(1,p));
    for (let i=0; i<64; i++) {
      const arrival=paperRinseArrival(i/64,p);
      assert.ok(arrival>=FIRST_PAPER_CONTACT);
      assert.equal(paperWetAt(12.5,arrival),1);
    }
  }
});
