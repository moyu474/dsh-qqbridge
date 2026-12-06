import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createLitePrompt } from '../src/lite-prompt.js';
import { recallColdStorage, triggerWantsRecall } from '../src/lite-recall.mjs';
import { authorizeLiteAffect, liteAffectStateFields } from '../src/lite-affect.mjs';
import { createLiteTrace } from '../src/lite-trace.mjs';

const temp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-lite-guards-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
test('组装实际 Lite 上下文时，三个同词档案只返回本会话', t => {
  const dir = temp(t);
  let state;
  const p = createLitePrompt({
    cfg: {}, STATE_DIR: dir, log() {}, getSocialV2State: () => state,
    detectThread: () => ({ active: false }), recallColdStorage, triggerWantsRecall
  });
  const examples = [['group:101', '群甲原文'], ['group:202', '群乙原文'], ['private:303', '私聊丙原文']];
  for (const [key, label] of examples) {
    const f = path.join(dir, 'memory', key.replace(':', '_'));
    fs.mkdirSync(f, { recursive: true });
    const rows = Array.from({ length: 24 }, (_, i) => ({ date:'2010-01-01', hms:'12:00:' + String(i).padStart(2,'0'),
      text:i === 10 ? '天文望远镜 ' + label : '闲话' + i, who:'匿名' }));
    fs.writeFileSync(path.join(f, 'chat-2010-01-01-sample.jsonl'), rows.map(x => JSON.stringify(x)).join('\n'));
  }
  for (const [key, label] of examples) {
    state = { recentMessages:[{ seq:1, text:'还记得天文望远镜吗' }] };
    const out = p.buildLiteUserMessage(key, 'atMention', { messages: state.recentMessages });
    assert.ok(out.includes(label));
    for (const [, other] of examples) if (other !== label) assert.ok(!out.includes(other));
  }
});

test('同一证据按情绪轴去重，重启不重复，三次收尾后只忽略收尾', () => {
  const cfg = { socialV2:{ emotion:{ disappoint:true } } };
  const key = 'group:101', now = new Date(2026, 10, 25, 12).getTime();
  const fresh = { messages:[{ seq:4 }, { seq:7 }, { seq:8, isSelf:true }, { seq:9, kind:'poke' }] };
  let st = {};
  const accept = (a, s = fresh, t = now) => authorizeLiteAffect(st, key, a, s, cfg, t);
  assert.deepEqual(accept({ pushed:true }), {});
  assert.deepEqual(accept({ pushed:true, emotionSeq:8 }), {});
  assert.deepEqual(accept({ pushed:true, emotionSeq:9 }), {});
  assert.deepEqual(accept({ pushed:true, emotionSeq:4 }, null), {});
  assert.deepEqual(accept({ pushed:true, emotionSeq:4 }), { pushed:true, emotionSeq:4 });
  st = liteAffectStateFields(JSON.parse(JSON.stringify(st)), cfg, now);
  assert.deepEqual(accept({ apologized:true, disappointLevel:'mid', emotionSeq:4 }), { disappointLevel:'mid', emotionSeq:4 });
  assert.deepEqual(accept({ repair:true, emotionSeq:4 }), {});
  assert.deepEqual(accept({ pushed:true }, { messages:[{ seq:7 }] }), { pushed:true, emotionSeq:7 });
  for (let i=0;i<3;i++) assert.equal(accept({endChat:true}).endChat,true);
  st = liteAffectStateFields(JSON.parse(JSON.stringify(st)), cfg, now);
  assert.deepEqual(accept({endChat:true, reply:['这句照发']}), {});
  assert.equal(accept({endChat:true}, null, new Date(2026,10,26,12).getTime()).endChat,true);

  for (let seq=10;seq<275;seq++) accept({pushed:true}, {messages:[{seq}]});
  assert.equal(Object.keys(st.emotionReceipts).length,256);
  assert.deepEqual(accept({pushed:true}, {messages:[{seq:4}]}), {});
});

test('轮次记录可查询、只含结构化元数据，不含正文、原始错误或令牌', t => {
  const state = temp(t), agentToken = 'example-token-private-abc';
  const row = createLiteTrace({ agentToken }, 'keyword:私密词', {
    snapshot:{ messages:[{seq:2,text:'私聊正文'},{seq:3,isSelf:true}] },
    actions:{ reply:['原文不应出现'], research:'搜索原文', disappointLevel:'任意文本' },
    report:{ textAttempted:2, sent:1, errors:['私有 URL'] },
    calls:2,
  });
  const encoded = JSON.stringify(row);
  assert.doesNotMatch(encoded,/私聊正文|原文|任意文本|私有 URL|私密词|example-token/);
  assert.equal(row.modelCalls,2);
  assert.deepEqual(row.freshSeqs,[2]);
  assert.deepEqual(row.freshSelfSeqs,[3]);
  const skipped = createLiteTrace({ agentToken }, 'presence', { status:'cooldown' });
  fs.writeFileSync(path.join(state,'social-v2.json'), JSON.stringify({ conversations:{'group:101':{agentToken}} }));
  fs.writeFileSync(path.join(state,'lite-trace.jsonl'), [encoded, JSON.stringify(skipped)].join('\n'));
  const cli = fileURLToPath(new URL('./replay-lite-trace.mjs', import.meta.url));
  const got = execFileSync(process.execPath,[cli,'--state',state,'--key','group:101'],{encoding:'utf8'});
  assert.deepEqual(JSON.parse(got),[row,skipped]);
});
