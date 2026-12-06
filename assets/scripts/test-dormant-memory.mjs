import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createLitePrompt } from '../src/lite-prompt.js';
import { triggerWantsRecall } from '../src/lite-recall.mjs';
import { getRecentContext, searchDormantMemories } from '../src/lite-recency.mjs';

function makePrompt(cfg, state, extras = {}) {
  return createLitePrompt({
    cfg, getSocialV2State: () => state, log() {}, detectThread: () => ({ active: false }),
    triggerWantsRecall, recallColdStorage: () => ({ block: '' }), getStickerEntries: () => [],
    currentRoleHintV2: () => '匿名角色', songsHint: () => '', ttsCfg: () => ({}),
    LITE_SYSTEM_TEMPLATE: '{{ROLE}}', ROLE_MAX_CHARS: 100, ...extras,
  });
}

test('只在主动群聊列最近五条自己的话，滤纯称呼、截取约二十字，默认开启', () => {
  const messages = ['旧话零号应被预算省掉', '鱼尾一', '鱼尾二', '鱼尾三', '鱼尾四', '慢'.repeat(24), '主人——', '@某甲！']
    .map(text => ({ isSelf: true, text }));
  messages.push({ sender: '路人甲', text: '这不是机器人的话' }, { isSelf: true, text: '路人甲？' });
  const cfg = { socialV2: {} };
  const p = makePrompt(cfg, { recentMessages: messages });
  const show = (reason, key = 'group:101') => p.buildLiteUserMessage(key, reason, null);
  for (const reason of ['proactiveCheck', 'timeout']) {
    const block = show(reason).split('【你刚说过的】')[1]?.split('\n\n')[0] || '';
    assert.match(block, /换说法再说一遍也不行，也别顺着接下去/);
    assert.deepEqual(block.split('\n').slice(1), ['- ' + '慢'.repeat(20), '- 鱼尾四', '- 鱼尾三', '- 鱼尾二', '- 鱼尾一']);
  }
  for (const reason of ['atMention', 'nameMention', 'poke', 'presence', 'keyword:测试', 'replyCheck', 'bootstrap']) {
    assert.doesNotMatch(show(reason), /【你刚说过的】/);
  }
  assert.doesNotMatch(show('timeout', 'private:101'), /【你刚说过的】/);
  assert.match(p.buildLiteSystemPrompt(), /优先找新东西/);
  cfg.socialV2.selfRepeatGuard = false;
  assert.doesNotMatch(show('proactiveCheck'), /【你刚说过的】/);
  assert.doesNotMatch(p.buildLiteSystemPrompt(), /优先找新东西/);
});

test('蛰伏不进近况；明确提及可捞回；超过保留期十四天不返回，不删存档', t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-dormant-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const key = 'group:101';
  const cfg = { socialV2: { recency: { typedRetention: true } } };
  const dateNow = new Date();
  const ymd = d => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(x => String(x).padStart(2, '0')).join('-');
  function dayCard(age, type, text, conv = 'group_101') {
    const d = new Date(dateNow.getFullYear(), dateNow.getMonth(), dateNow.getDate() - age);
    const date = ymd(d), dir = path.join(stateDir, 'memory', conv, 'daily');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, date + '.json'), line = date.slice(5) + ' 10:00 匿名：' + text;
    fs.writeFileSync(file, JSON.stringify({ date, content: line, entries: [{ date, type, line }] }));
    return file;
  }
  dayCard(4, '日常', '橘子汽水还在近况');
  dayCard(5, '日常', '周末去打羽毛球');
  dayCard(19, '日常', '羽毛球馆更换地板');
  const expired = dayCard(20, '日常', '羽毛球人少旧记录');
  dayCard(28, '事实', '咖啡机菜单有拿铁');
  dayCard(29, '事实', '咖啡机停电过期记录');
  dayCard(44, '约定', '滑雪板下次归还');
  dayCard(45, '约定', '滑雪板确认过期');
  dayCard(8, '日常', '羽毛球其他群秘密', 'group_102');

  const opts = { stateDir, key, cfg };
  const active = getRecentContext(opts);
  assert.match(active, /橘子汽水/);
  assert.doesNotMatch(active, /羽毛球|咖啡机|滑雪板/);
  const search = term => searchDormantMemories({ ...opts, queries: [term], now: dateNow });
  assert.deepEqual(search('羽毛球').map(r => r.overdueDays), [0, 14]);
  assert.ok(search('羽毛球').every(r => r.state === 'dormant'));
  assert.equal(search('咖啡机').length, 1);
  assert.equal(search('滑雪板').length, 1);
  assert.equal(search('过期记录').length, 0);
  assert.deepEqual(searchDormantMemories({ ...opts, key: '../外面', queries: ['羽毛球'] }), []);
  assert.deepEqual(search(''), []);

  const build = makePrompt(cfg, { recentMessages: [] }, { STATE_DIR: stateDir, getRecentContext, searchDormantMemories });
  assert.doesNotMatch(build.buildLiteUserMessage(key, 'presence', { messages: [{ seq: 1, text: '我在喝茶' }] }), /【这次提起的旧事】/);
  assert.doesNotMatch(build.buildLiteUserMessage(key, 'presence', { messages: [{ seq: 1, isSelf: true, text: '还记得羽毛球吗' }] }), /【这次提起的旧事】/);
  assert.doesNotMatch(build.buildLiteUserMessage(key, 'presence', { messages: [{ seq: 1, text: '[引用 匿名：还记得羽毛球吗] 我在喝茶' }] }), /【这次提起的旧事】/);
  const fresh = { messages: [{ seq: 1, text: '还记得上次羽毛球的事吗？' }] };
  assert.doesNotMatch(build.buildLiteUserMessage(key, 'proactiveCheck', fresh), /【这次提起的旧事】/);
  const prompted = build.buildLiteUserMessage(key, 'atMention', fresh);
  assert.match(prompted, /【这次提起的旧事】[\s\S]*周末去打羽毛球/);
  assert.doesNotMatch(prompted, /过期|其他群秘密|人少旧记录/);
  const configPath = path.join(stateDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(cfg));
  const cli = fileURLToPath(new URL('./search-dormant-memory.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [cli, '--state', stateDir, '--config', configPath, '--key', key, '--query', '羽毛球'], { encoding: 'utf8' });
  assert.equal(JSON.parse(output).length, 2);
  assert.equal(fs.existsSync(expired), true);
  cfg.socialV2.recency.dormant = false;
  assert.deepEqual(search('羽毛球'), []);
  assert.doesNotMatch(build.buildLiteUserMessage(key, 'atMention', fresh), /【这次提起的旧事】/);
  assert.match(getRecentContext(opts), /橘子汽水/);
});
