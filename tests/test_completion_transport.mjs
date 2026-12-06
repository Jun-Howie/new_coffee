import assert from 'node:assert/strict';
import {HttpTransport} from '../src/coffee_helper/static/http-transport.js';

const calls=[];
const timing={bean_id:'ethiopia_74110',seconds:240,source:'camera'};
const original=globalThis.fetch;
globalThis.fetch=(url,options)=>{
  calls.push({url,options});
  if(options.method==='DELETE')return Promise.resolve({ok:true,json:async()=>({ok:true})});
  return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true}));
};
try {
  const transport=new HttpTransport('csrf');
  await new Promise(resolve=>queueMicrotask(resolve));
  transport.id='session';
  transport.send(JSON.stringify({type:'brew_timing',...timing}));
  transport.send(JSON.stringify({type:'stop',brew_timing:timing}));
  transport.close();
  await new Promise(resolve=>setTimeout(resolve,0));
  const deletion=calls.find(call=>call.options.method==='DELETE');
  assert.ok(deletion);
  assert.equal(deletion.options.keepalive,true);
  assert.equal(deletion.options.signal,undefined);
  assert.deepEqual(JSON.parse(deletion.options.body),{brew_timing:timing});
  assert.equal(transport.readyState,3);

  const empty=new HttpTransport('csrf');
  await new Promise(resolve=>queueMicrotask(resolve));
  empty.id='old-session';
  empty.close();
  const last=calls.at(-1);
  assert.equal(last.options.method,'DELETE');
  assert.equal(last.options.body,undefined);
  console.log('Completion timing survives immediate HTTP close and legacy empty close.');
} finally {
  globalThis.fetch=original;
}
