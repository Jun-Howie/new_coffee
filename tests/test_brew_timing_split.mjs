import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const source = await readFile(new URL('../src/coffee_helper/static/brew-timing.js', import.meta.url),'utf8');
const {completionTiming} = await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
const base={selectionAt:1000,startAt:21000,now:251000,source:'camera',firstPourSourceTime:12};
assert.deepEqual(completionTiming(base),{seconds:250,source:'camera',preparation_seconds:32,brewing_seconds:218});
// Late receipt of the observation cannot change the source anchor.
assert.equal(completionTiming({...base,now:271000}).preparation_seconds,32);
for (const change of [
  {source:'replay'}, {firstPourSourceTime:undefined}, {firstPourSourceTime:null},
  {firstPourSourceTime:-1},{firstPourSourceTime:NaN},{firstPourSourceTime:300},
  {startAt:500}
]) {
  const result=completionTiming({...base,...change});
  assert.equal(result.preparation_seconds,undefined);
  assert.ok(Number.isFinite(result.seconds));
}
console.log('Camera source-time split and replay/missing-evidence exclusions passed');
