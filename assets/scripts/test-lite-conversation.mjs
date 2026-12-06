// 脱敏唤醒快照与网关桩；无需真实 QQ、模型或 DSH。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createLitePrompt, createLiteReplyLookup, stripLiteInnerMonologue } from '../src/lite-prompt.js';

test('未读点名只数本轮去重标记，2 条全接，3 条只点名 2 条', () => {
  const msgs = Array.from({ length: 4 }, (_, i) => ({ seq: i + 1, sender: '匿名甲', text: '样本 ' + (i + 1) }));
  const state = { recentMessages: msgs };
  const lite = createLitePrompt({
    cfg: { socialV2: { lite: { recentLimit: 2 } } },
    log() {}, getSocialV2State: () => state,
    // 话头可能同时带回一条未读，但旧消息副本不应被重复计算。
    detectThread: () => ({ active: true, count: 1, rows: [{ type: 'msg', m: msgs[0] }] }),
    triggerWantsRecall: () => false,
  });
  const build = (messages) => lite.buildLiteUserMessage('group:1', 'atMention', { messages });
  const count = (s) => (s.match(/← 刚到的$/gm) || []).length;
  const two = build([msgs[0], msgs[0], msgs[2]]);
  assert.equal(count(two), 2);
  assert.match(two, /那几条就是你这轮要回的/);
  assert.doesNotMatch(two, /只点名/);
  const three = build([msgs[0], msgs[2], msgs[3]]);
  assert.equal(count(three), 3);
  assert.match(three, /只点名最要紧的 2 条，其余一句带过/);
  assert.doesNotMatch(build([]), /只点名|那几条就是/);
});

test('过旧引用正常发正文：顶层和逐条都降级，同一目标只记一次', async () => {
  // 隔离运行实际执行函数，不启动 bridge，也不接触真实 OneBot。
  const src = fs.readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8');
  const start = src.indexOf('  async function applyLiteActionsV2(');
  const end = src.indexOf('\n  // ── 每日人民币额度', start);
  assert.ok(start >= 0 && end > start);
  const logs = [];
  const lookups = [];
  const sends = [];
  const litePrompt = createLitePrompt({});
  const apply = vm.runInNewContext(src.slice(start, end) + '\napplyLiteActionsV2', {
    litePrompt, createLiteReplyLookup, stripLiteInnerMonologue,
    cfg: {}, SENSITIVE_RE: /永远不匹配样本/, fs: { appendFileSync() {} }, TOOL_LOG_FILE: 'mock',
    log: (line) => logs.push(line),
    resolveReplyInfo: async (_kind, _id, mid) => {
      lookups.push(mid);
      if (mid === '11') throw new Error('消息不在了');
      return mid === '12' ? null : { sender: '匿名' };
    },
    computeGapsV2: () => [],
    sendMessagesV2: async (_key, texts, _delays, replyTo, _at, routes) => {
      sends.push(...texts.map((text, i) => [text, (routes[i] ? routes[i].replyTo : i === 0 && replyTo) || null]));
      return texts;
    },
    recordSentMessagesV2() {}, markPresenceV2() {}, saveSocialV2State() {},
    applySendFinishV2: async () => null,
  });
  const targets = new Map([['m1', { messageId: '11' }], ['m2', { messageId: '12' }], ['m3', { messageId: '13' }]]);
  const st = { recentMessages: [] };
  const result = await apply('group:1', st, {
    replyTo: 'm1', reply: ['（笑）正文一', { text: '<OS>多行\n内心戏</OS>（小声）正文二', replyTo: 'm1' }, { text: '正文三', replyTo: 'm2' }],
  }, targets);
  assert.equal(result.sent, 3);
  assert.equal(result.errors.length, 0);
  assert.deepEqual(sends, [['（笑）正文一', null], ['（小声）正文二', null], ['正文三', null]]);
  assert.deepEqual(lookups, ['11', '12']);
  assert.equal(logs.filter((s) => s.includes('降级为不带引用')).length, 2);
  const ok = await apply('group:1', st, { reply: [{ text: '正文四', replyTo: 'm3' }] }, targets);
  assert.equal(ok.sent, 1);
  assert.deepEqual(sends.at(-1), ['正文四', '13']);
});
