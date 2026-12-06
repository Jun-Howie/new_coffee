import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const text=(await readFile(new URL('../src/coffee_helper/static/brew-guide.js',import.meta.url),'utf8')).replace(/import[\s\S]*?from '[^']+';/g,'');
const {guideBlock}=await import('data:text/javascript;base64,'+Buffer.from(text).toString('base64'));
for(const phase of ['rinse','discard_rinse']){
 const block=guideBlock({phase,pending_actions:['paper_checked'],visual_health:{status:'lost',reason:'judgment_unavailable'}});
 assert.equal(block.label,'完成冲煮准备');
 assert.match(block.instruction,/润湿.*倒掉.*放回/);
 assert.match(block.check,/滤纸润湿贴好了，润纸水倒掉了，滤杯放回去了/);
}
assert.equal(guideBlock({phase:'rinse',connection_gap:true}).label,'需要你确认');
assert.equal(guideBlock({phase:'rinse'},true).label,'连接恢复中');
assert.equal(guideBlock({phase:'first_pour',voice_preparation_pending:true}).label,'已按语音记录加粉');
console.log('Combined prep guidance preserves connection and early-grounds checks.');
