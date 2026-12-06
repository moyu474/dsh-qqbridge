import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDailySummary, buildRecentCard, getRecentContext, RECENCY_SUMMARY_PROMPT } from '../src/lite-recency.mjs';

const ymd = d => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(x => String(x).padStart(2, '0')).join('-');
test('只用既有摘要调用，约定保留 30 天、事实 14 天、日常或未知类型 5 天', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-typed-retention-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const key = 'group:101';
  const dir = path.join(stateDir, 'memory', 'group_101');
  fs.mkdirSync(dir, { recursive: true });
  const base = new Date();
  const cfg = { socialV2: { lite: { apiKey: 'dummy' }, recency: { typedRetention: true } } };
  const read = () => getRecentContext({ stateDir, key, cfg });
  assert.equal(read(), '');
  const samples = [
    [20, '约定', '二十天前约好打球', true],
    [29, '约定', '二十九天前的约定', true],
    [30, '约定', '三十天前的约定', false],
    [13, '事实', '十三天前的固定设置', true],
    [14, '事实', '十四天前的固定设置', false],
    [4, '日常', '四天前吃了面', true],
    [6, '日常', '六天前吃了面', false],
    [1, '其他', '未知类型按日常', true],
    [5, '', '没有类型的旧话', false],
  ];
  let calls = 0;
  const api = async (_url, options) => {
    calls++;
    const req = JSON.parse(options.body);
    assert.match(req.messages[0].content, /〔约定〕.*〔事实〕.*〔日常〕/);
    const lines = req.messages[1].content.split('\n').map(line => {
      const sample = samples.find(([, , text]) => line.endsWith(text));
      assert.ok(sample);
      return line + (sample[1] ? '〔' + sample[1] + '〕' : '');
    });
    return { ok: true, json: async () => ({ choices: [{ message: { content: lines.join('\n') } }] }) };
  };
  for (const [age, type, text] of samples) {
    const date = ymd(new Date(base.getFullYear(), base.getMonth(), base.getDate() - age));
    fs.writeFileSync(path.join(dir, 'chat-' + date + '-fixture.jsonl'), JSON.stringify({ date, hms: '01:00', who: '匿名', text }));
    const daily = await buildDailySummary({ stateDir, key, date, api, cfg });
    assert.deepEqual(daily.entries, [{ date, type: ['约定', '事实'].includes(type) ? type : '日常', line: date.slice(5) + ' 01:00 匿名：' + text }]);
    assert.doesNotMatch(daily.content, /〔|〕/);
  }
  assert.equal(calls, samples.length);
  const card = await buildRecentCard({ stateDir, key, api, cfg });
  assert.equal(calls, samples.length + 1);
  assert.ok(card.entries.some(({ type }) => type === '日常'));
  const text = read();
  for (const [, , item, keep] of samples) assert.equal(text.includes(item), keep, item);
  assert.equal(text.split('四天前吃了面').length, 2);
  assert.equal(getRecentContext({ stateDir, key: 'group:102', cfg }), '');
  assert.equal(calls, samples.length + 1);
  assert.match(getRecentContext({ stateDir, key }), /近 7 天近况[\s\S]*六天前吃了面/);
  assert.doesNotMatch(getRecentContext({ stateDir, key }), /二十天前约好打球/);

  const legacy = await buildRecentCard({
    stateDir, key, cfg: { lite: { apiKey: 'dummy' } },
    api: async (_url, options) => {
      const req = JSON.parse(options.body);
      assert.equal(req.messages[0].content, RECENCY_SUMMARY_PROMPT);
      return { ok: true, json: async () => ({ choices: [{ message: { content: req.messages[1].content } }] }) };
    },
  });
  assert.equal(Object.hasOwn(legacy, 'entries'), false);
  assert.match(getRecentContext({ stateDir, key }), /六天前吃了面/);
});
