import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { createLitePrompt, disappointmentStateFields, readLiteDisappointment } from '../src/lite-prompt.js';
import { liteAffectStateFields } from '../src/lite-affect.mjs';

const bridge = fs.readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8');
const day = 24 * 60 * 60 * 1000;
const group = 'group:101', peer = 'private:202';

function section(from, until) {
  const a = bridge.indexOf(from), b = bridge.indexOf(until, a + from.length);
  assert.ok(a >= 0 && b > a);
  return bridge.slice(a, b);
}

function fixture(t, cfg) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-disappointment-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'social-v2.json');
  const states = { conversations: new Map(), paused: false };
  let clock = Date.UTC(2026, 10, 22, 1);
  let runtime;
  const finishes = [], logLines = [];
  const lite = createLitePrompt({
    cfg, now: () => clock, log: msg => logLines.push(msg), STATE_DIR: dir,
    getSocialV2State: key => runtime.getSocialV2State(key),
    getStickerEntries: () => [], currentRoleHintV2: () => '匿名角色', ttsCfg: () => ({}),
    LITE_SYSTEM_TEMPLATE: '角色：{{ROLE}}', ROLE_MAX_CHARS: 200,
    songsHint: () => '', detectThread: () => ({ active: false }),
    recallColdStorage: () => ({}), triggerWantsRecall: () => false,
  });
  // 运行实际状态加载、原子替换和最终动作函数；外部服务、唤醒计时器与网络均不启动。
  runtime = vm.runInNewContext([
    section('function renameWithRetry(', '// 原子写文本文件。'),
    section('  function getSocialV2State(', '  // ── 二代仿真：操作者预写的'),
    section('  async function applyLiteActionsV2(', '  // ── 每日人民币额度'),
    '({ getSocialV2State, loadSocialV2State, saveSocialV2State, applyLiteActionsV2 })',
  ].join('\n'), {
    fs, path, crypto, process, cfg, litePrompt: lite,
    disappointmentStateFields: (raw, config) => disappointmentStateFields(raw, config, clock),
    liteAffectStateFields: (raw, config) => liteAffectStateFields(raw, config, clock),
    SOCIAL_V2_FILE: file, socialV2: states, seenForwardIds: new Map(),
    defaultWakeConfigV2: () => ({ triggers: {} }), pickWakeTriggersV2: (v, base) => ({ ...base, ...v }),
    canonicalV2Key: key => key, normalizeSpeakerIdsV2: () => [], ensureWakeableV2() {},
    refreshDefaultWakeConfigV2() {}, rememberAgentToken() {}, scheduleProactiveCheckV2() {}, setupSleepTimerV2() {},
    readJsonSafe: f => fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null,
    applySendFinishV2: async (_key, _st, options) => { finishes.push(options); return {}; },
    log: (...args) => logLines.push(args.join(' ')),
  });
  let seq = 0;
  const inspect = () => JSON.parse(fs.readFileSync(file, 'utf8')).conversations;
  return {
    file, dir, lite, get: runtime.getSocialV2State, save: runtime.saveSocialV2State, inspect,
    load: () => { states.conversations.clear(); runtime.loadSocialV2State(); },
    apply: (key, json) => runtime.applyLiteActionsV2(key, runtime.getSocialV2State(key), lite.parseLiteActions(json), undefined, undefined, { messages: [{ seq: ++seq }] }),
    user: key => lite.buildLiteUserMessage(key, 'atMention', null),
    tick: ms => { clock += ms; }, time: () => clock, finishes, logLines,
  };
}

test('small 三次从 0 到 0.30 才注入；兑现扣回，七天按 0.95 衰减并跨重启', async t => {
  const f = fixture(t, { socialV2: { emotion: { disappoint: true } } });
  const st = f.get(group);
  assert.equal(st.disappoint, 0);
  st.lastUnreadSeq = 10;
  st.lastReadThroughSeq = 4;
  assert.match(f.lite.buildLiteSystemPrompt(), /disappointLevel.*repair/s);
  assert.doesNotMatch(f.user(group), /【气氛】/);
  await f.apply(group, '{"markThrough":5}'); // 老格式，仍可收尾。
  assert.equal(st.disappoint, 0);
  assert.equal(f.finishes.at(-1).markThrough, 5);
  for (const expected of [0.1, 0.2, 0.3]) {
    f.tick(80);
    await f.apply(group, '{"disappointLevel":"small"}');
    assert.equal(st.disappoint, expected);
    assert.equal(f.user(group).includes('【气氛】'), expected >= 0.3);
  }
  assert.match(f.user(group), /【气氛】你现在有点失望（0\.30\/1）.*别翻旧账/);
  assert.equal(f.get(peer).disappoint, 0);
  assert.doesNotMatch(f.user(peer), /【气氛】/);

  f.tick(1000);
  await f.apply(group, '{"repair":true}');
  assert.equal(st.disappoint, 0.2);
  assert.doesNotMatch(f.user(group), /【气氛】/);
  const at = st.disappointUpdatedAt;
  await f.apply(group, '{"repair":"true","disappointLevel":"constructor"}');
  assert.equal(st.disappointUpdatedAt, at); // 非法字段不会刷新衰减。
  assert.equal(f.inspect()[group].lastReadThroughSeq, 4);
  assert.equal(f.inspect()[group].disappoint, 0.2);
  assert.deepEqual(fs.readdirSync(f.dir), ['social-v2.json']);

  f.tick(7 * day);
  const expected = 0.2 * 0.95 ** 7;
  f.load();
  for (let i = 0; i < 2; i++) assert.ok(Math.abs(readLiteDisappointment(f.get(group), f.time()) - expected) < 1e-12);
  assert.equal(f.get(group).disappointUpdatedAt, at);
  assert.equal(f.inspect()[group].disappoint, 0.2);
  await f.apply(peer, '{"disappointLevel":"mid"}');
  assert.match(f.user(peer), /【气氛】.*0\.30\/1/);
  assert.doesNotMatch(f.user(group), /【气氛】/);
  await f.apply(peer, '{"disappointLevel":"big"}');
  assert.equal(f.inspect()[peer].disappoint, 0.9);
  await f.apply(peer, '{"disappointLevel":"big"}');
  assert.equal(f.inspect()[peer].disappoint, 1);
  for (let i = 0; i < 2; i++) await f.apply(group, '{"repair":true}');
  assert.equal(f.inspect()[group].disappoint, 0);
  await f.apply(group, '{"endChat":true,"pushed":true}');
  const until = f.inspect()[group].coolDownUntil;
  assert.ok(until > f.time());
  assert.equal(f.inspect()[group].control, 0.85);
  f.load();
  assert.equal(f.get(group).coolDownUntil, until);
  assert.equal(f.get(group).control, 0.85);
  assert.deepEqual(f.logLines, []);
});

test('默认或显式关闭时继续解析旧/新 JSON，不加分、不注入、不添状态字段', async t => {
  const cfg = { socialV2: { selfRepeatGuard: false, endChat: false, emotion: { control: false } } };
  const f = fixture(t, cfg);
  f.get(group).lastReadThroughSeq = 2;
  f.save();
  const before = fs.readFileSync(f.file, 'utf8');
  assert.equal(f.lite.buildLiteSystemPrompt(), '角色：匿名角色');
  assert.equal(f.lite.parseLiteActions('{"disappointLevel":"big","repair":true}').disappointLevel, 'big');
  await f.apply(group, '{"disappointLevel":"big","repair":true}');
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  assert.equal(Object.hasOwn(f.inspect()[group], 'disappoint'), false);

  cfg.socialV2.emotion.disappoint = false;
  const persisted = JSON.parse(before);
  Object.assign(persisted.conversations[group], { disappoint: 0.8, disappointUpdatedAt: f.time() });
  fs.writeFileSync(f.file, JSON.stringify(persisted));
  f.load();
  await f.apply(group, '{"disappointLevel":"big","repair":true}');
  assert.equal(f.inspect()[group].disappoint, 0.8);
  assert.equal(f.inspect()[group].disappointUpdatedAt, f.time());
  assert.equal(f.lite.buildLiteSystemPrompt(), '角色：匿名角色');
  assert.doesNotMatch(f.user(group), /【气氛】/);
  assert.deepEqual(f.logLines, []);
});
