import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const source = (await readFile(new URL('../src/coffee_helper/static/brew-guide.js', import.meta.url), 'utf8'))
  .replace(/import[\s\S]*?from '[^']+';/g, '');
const {guideBlock} = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const lost = {status:'lost', reason:'judgment_unavailable'};
const early = {phase:'first_pour', voice_preparation_pending:true, visual_health:lost,
  voice_confirmation:{source:'user',phase:'first_pour'},pending_actions:[]};
assert.equal(guideBlock(early).label, '已按语音记录加粉');
assert.match(guideBlock(early).instruction, /再开始注水/);
assert.equal(guideBlock({...early,connection_gap:true}).label, '需要你确认');
assert.equal(guideBlock(early,true).label, '连接恢复中');
const confirmed = {phase:'first_pour', visual_health:lost,
  voice_confirmation:{source:'user',phase:'first_pour'}, pending_actions:[]};
assert.equal(guideBlock(confirmed), null);
assert.equal(guideBlock({...confirmed,voice_confirmation:{source:'user',phase:'grounds'}}).label,'请调整画面');
assert.equal(guideBlock({...confirmed,voice_confirmation:{source:'visual',phase:'first_pour'}}).label,'请调整画面');
assert.equal(guideBlock({...confirmed,pending_actions:['paper_checked']}).label,'等待你的确认');
console.log('Spoken stage guide preserves preparation and connection checks, while current user confirmation permits guidance with stale vision.');
