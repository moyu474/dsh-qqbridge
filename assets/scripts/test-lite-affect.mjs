import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createLitePrompt, createLiteReplyLookup, stripLiteInnerMonologue } from '../src/lite-prompt.js';
import { endChatDurationMs, endChatWakeDelayMs, liteAffectStateFields, readLiteControl } from '../src/lite-affect.mjs';

const src = fs.readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const GROUP = 'group:101', PRIVATE = 'private:202', MIN = 60000, DAY = 1440 * MIN;
const section = (from, to) => {
  const a = src.indexOf(from), b = src.indexOf(to, a + from.length);
  assert.ok(a >= 0 && b > a);
  return src.slice(a, b);
};

function fixture(cfg = { socialV2: { lite: { enabled: true } } }) {
  let clock = Date.UTC(2026, 10, 24, 5);
  class FakeDate extends Date { static now() { return clock; } }
  const state = () => ({ wakeConfig: {}, wakeTimes: [], recentMessages: [], unread: [{ seq: 4 }], lastUnreadSeq: 4, lastReadThroughSeq: 2 });
  const states = { [GROUP]: state(), [PRIVATE]: state() };
  const get = key => states[key];
  const litePrompt = createLitePrompt({
    cfg, now: () => clock, random: () => 0.5, getSocialV2State: get, log() {},
    likingData: () => ({ 201: { score: 81 }, 202: { score: 51 } }),
    detectThread: () => ({ active: false }), triggerWantsRecall: () => false,
    recallColdStorage: () => ({ block: '' }), getStickerEntries: () => [], ttsCfg: () => ({}),
    currentRoleHintV2: () => '匿名角色', songsHint: () => '', LITE_SYSTEM_TEMPLATE: '{{ROLE}}', ROLE_MAX_CHARS: 100,
  });
  const sent = [], wakes = [], finishes = [], timers = [], logs = [];
  let budgetCalls = 0;
  const funcs = vm.runInNewContext([
    section('  async function applyLiteActionsV2(', '\n  // ── 每日人民币额度'),
    section('  async function sendWakePromptV2(', '\n  function cancelReplyCheckV2'),
    section('  function scheduleWakeV2(', '\n  /**\n   * 回合结束后补发'),
    section('  function setupSleepTimerV2(', '\n  // ── 掉线自检'),
    '({ applyLiteActionsV2, sendWakePromptV2, scheduleWakeV2 })',
  ].join('\n'), {
    Date: FakeDate, cfg, litePrompt, createLiteReplyLookup, stripLiteInnerMonologue,
    endChatWakeDelayMs: (key, reason, st, config, now = clock) => endChatWakeDelayMs(key, reason, st, config, now),
    currentMode: 'reserved2', socialV2: { paused: false }, getSocialV2State: get, isSessionAllowedInCurrentMode: () => true,
    isConversationBusyV2: () => false, cancelReplyCheckV2() {}, startPokeVarietyV2() {},
    pendingWakeKeys: new Set(), armPendingWakeLease() {}, disarmPendingWakeLease() {},
    budgetStateV2: () => { budgetCalls++; return { ok: true }; }, buildWakePromptV2: () => 'fixture',
    collectWakeMediaV2: () => [], deliverPrompt: async (key, _, opts) => { wakes.push([key, opts.wakeReason]); return { ok: true }; },
    SENSITIVE_RE: /不会命中/, computeGapsV2: () => [], saveSocialV2State() {}, recordSentMessagesV2() {}, markPresenceV2() {},
    bumpLiking: () => null, ruleDelta: () => 0,
    sendMessagesV2: async (key, texts) => { sent.push({ key, texts: Array.from(texts), untilBeforeSend: get(key).coolDownUntil }); return texts; },
    applySendFinishV2: async (_key, _st, options) => { finishes.push(options); return {}; },
    setTimeout: (fn, delay) => { const timer = { fn, delay, unref() {} }; timers.push(timer); return timer; },
    clearTimeout: timer => { timer.cleared = true; },
    dumpLiteTurn() {}, log: (...args) => logs.push(args.join(' ')),
  });
  let seq = 0;
  return {
    cfg, get, sent, wakes, finishes, timers, logs, litePrompt,
    now: () => clock, advance: ms => { clock += ms; }, budgetCalls: () => budgetCalls,
    apply: (json, key = GROUP) => funcs.applyLiteActionsV2(key, get(key), litePrompt.parseLiteActions(json), undefined, undefined, { messages: [{ seq: ++seq }] }),
    wake: (reason, key = GROUP) => funcs.sendWakePromptV2(key, reason, '201'),
    schedule: funcs.scheduleWakeV2,
    user: key => litePrompt.buildLiteUserMessage(key || GROUP, 'atMention', null),
  };
}

test('收尾照常发送，冷却不投递主动轮次，点名和私聊照旧，到期放行', async () => {
  const f = fixture(), st = f.get(GROUP);
  const result = await f.apply('{"reply":["这段先聊到这"],"endChat":true,"markThrough":4}');
  assert.equal(result.sent, 1);
  assert.equal(result.errors.length, 0);
  assert.deepEqual(f.sent, [{ key: GROUP, texts: ['这段先聊到这'], untilBeforeSend: undefined }]);
  assert.equal(f.finishes[0].markThrough, 4);
  const until = st.coolDownUntil;
  assert.equal(until, f.now() + 90 * MIN);
  f.get(PRIVATE).coolDownUntil = until; // 即便旧数据里有这个字段，私聊也不受影响。
  const sentinel = {};
  st.sleepTimer = sentinel;
  f.schedule(GROUP, 'presence', '201');
  assert.equal(st.sleepTimer, sentinel);
  assert.equal(f.timers.length, 0);
  for (const reason of ['presence', 'proactiveCheck', 'probability']) await f.wake(reason);
  assert.equal(f.budgetCalls(), 0);
  assert.deepEqual(f.wakes, []);
  assert.equal(st.wakeTimes.length, 0);
  assert.equal(st.lastReadThroughSeq, 2);

  f.advance(89 * MIN);
  const priorSleep = new Date(f.now() - 1000).toISOString();
  st.wakeConfig.sleepUntil = priorSleep;
  await f.wake('timeout');
  assert.equal(f.wakes.length, 0);
  assert.equal(st.sleepTimer.delay, MIN);
  assert.equal(st.wakeConfig.sleepUntil, priorSleep);

  for (const reason of ['atMention', 'nameMention', 'keyword:测试', 'poke']) await f.wake(reason);
  await f.wake('private', PRIVATE);
  assert.deepEqual(f.wakes, [
    [GROUP, 'atMention'], [GROUP, 'nameMention'], [GROUP, 'keyword:测试'], [GROUP, 'poke'], [PRIVATE, 'private'],
  ]);
  assert.equal(st.coolDownUntil, until);
  f.advance(MIN);
  await f.wake('presence');
  assert.deepEqual(f.wakes.at(-1), [GROUP, 'presence']);

  const timerRun = fixture(), pending = timerRun.get(GROUP);
  pending.coolDownUntil = timerRun.now() + MIN;
  pending.wakeConfig.sleepUntil = new Date(timerRun.now() - 1000).toISOString();
  await timerRun.wake('timeout');
  timerRun.advance(MIN);
  pending.sleepTimer.fn();
  assert.deepEqual(timerRun.wakes, [[GROUP, 'timeout']]);
});

test('冷却以实际失望和冻结唤醒者的好感档计时，先夹取再抖动', async () => {
  assert.equal(endChatDurationMs(0, 0, 0.5), 90 * MIN);
  assert.equal(endChatDurationMs(0.3, 50, 0.5), 135 * MIN);
  assert.equal(endChatDurationMs(0.3, 51, 0.5), 125 * MIN);
  assert.equal(endChatDurationMs(0.3, 81, 0.5), 115 * MIN);
  assert.equal(endChatDurationMs(0.3, 81, 0), 92 * MIN);
  assert.equal(endChatDurationMs(0.3, 81, 1), 138 * MIN);
  const f = fixture({ socialV2: { lite: { enabled: true }, emotion: { disappoint: true } } });
  const st = f.get(GROUP);
  st.wakeActorId = '201';
  st.lastWakeUserId = '202';
  await f.apply('{"endChat":true,"disappointLevel":"mid"}');
  assert.equal(st.coolDownUntil - f.now(), 115 * MIN);
  assert.equal(liteAffectStateFields(JSON.parse(JSON.stringify(st)), f.cfg, f.now()).coolDownUntil, st.coolDownUntil);
  st.wakeActorId = null;
  await f.apply('{"endChat":true}');
  assert.equal(st.coolDownUntil - f.now(), 135 * MIN);
  await f.apply('{"endChat":true}', PRIVATE);
  assert.equal(f.get(PRIVATE).coolDownUntil, undefined);
  await f.apply('{"endChat":true}');
  const cappedUntil = st.coolDownUntil;
  f.advance(MIN);
  const fourth = await f.apply('{"reply":["第四轮仍然回"],"endChat":true}');
  assert.equal(fourth.sent, 1);
  assert.equal(st.coolDownUntil, cappedUntil);
  assert.equal(st.endChatCount, 3);
});

test('控制感低于 0.25 才加气氛；道歉、整日恢复及上下限可复现', async () => {
  const f = fixture(), st = f.get(GROUP);
  assert.equal(liteAffectStateFields(undefined, f.cfg).control, 1);
  for (let i = 0; i < 5; i++) await f.apply('{"pushed":true}');
  assert.equal(st.control, 0.25);
  assert.doesNotMatch(f.user(), /没什么底气/);
  await f.apply('{"pushed":true}');
  assert.equal(st.control, 0.1);
  assert.match(f.user(), /【气氛】你现在没什么底气.*被明确找你时仍照常回一句/);
  assert.doesNotMatch(f.user(PRIVATE), /没什么底气/);
  await f.apply('{"apologized":"true"}');
  assert.equal(st.control, 0.1);
  await f.apply('{"apologized":true}');
  assert.equal(st.control, 0.18);
  f.advance(3 * DAY);
  assert.equal(readLiteControl(st, f.now()), 0.24);
  assert.match(f.user(), /没什么底气/);
  f.advance(DAY);
  assert.equal(readLiteControl(st, f.now()), 0.26);
  assert.doesNotMatch(f.user(), /没什么底气/);
  assert.equal(readLiteControl(st, f.now() + 365 * DAY), 1);
  await f.apply('{"pushed":true}');
  await f.apply('{"pushed":true}');
  assert.equal(st.control, 0);
});

test('开关关闭时照收字段但不更新、不加提示，已有冷却也不拦截', async () => {
  const cfg = { socialV2: { lite: { enabled: true }, endChat: false, selfRepeatGuard: false, emotion: { control: false } } };
  const f = fixture(cfg), st = f.get(GROUP);
  assert.deepEqual(liteAffectStateFields(undefined, cfg), {});
  Object.assign(st, { control: 0.1, controlUpdatedAt: f.now(), coolDownUntil: f.now() + 30 * MIN });
  const before = liteAffectStateFields(st, cfg, f.now());
  assert.equal(f.litePrompt.buildLiteSystemPrompt(), '匿名角色');
  assert.equal(f.litePrompt.parseLiteActions('{"endChat":true}').endChat, true);
  const result = await f.apply('{"reply":["照常"],"endChat":true,"pushed":true,"apologized":true}');
  assert.equal(result.sent, 1);
  assert.doesNotMatch(f.user(), /没什么底气/);
  assert.deepEqual(liteAffectStateFields(st, cfg, f.now()), before);
  await f.wake('presence');
  assert.deepEqual(f.wakes, [[GROUP, 'presence']]);
});
