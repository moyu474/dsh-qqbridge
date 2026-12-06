import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { planRoleSplit, auditRoleSplit } from './split-role-card.mjs';
import { listRoleCardNames, roleCardSource, roleSplitPaths, readRoleCardParts, joinRoleCardParts, selectRoleText } from '../src/role-card.js';
import { truncateText } from '../src/md-to-plain.js';

const roles = ['大肥鱼', '大肥鱼-萝莉', '大肥鱼-galgame'];
const fixture = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-role-split-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const root = fileURLToPath(new URL('../roles/', import.meta.url));
const script = fileURLToPath(new URL('./split-role-card.mjs', import.meta.url));
const raw = name => fs.readFileSync(path.join(root, name + '.md'), 'utf8');
const run = (dir, ...args) => spawnSync(process.execPath, [script, '--roles-dir', dir, ...args], { encoding: 'utf8' });

test('三套已生成卡的每个非空行无遗漏、无重复，归位后与原卡一致', () => {
  const names = listRoleCardNames(root);
  for (const name of roles) {
    assert.ok(names.includes(name));
    const original = raw(name), plan = planRoleSplit(original);
    const source = roleCardSource(root, name);
    assert.equal(source.split, true);
    const [persona, voice] = readRoleCardParts(source);
    const audit = auditRoleSplit(original, plan, persona, voice);
    assert.equal(audit.missing, 0);
    assert.equal(audit.extra, 0);
    assert.ok(audit.ordered && audit.moved > 0);
    assert.match(persona, /## 一、你是谁/);
    assert.match(voice, /\*\*(?:看图先接画面|群友发的图)/);
    assert.ok(!names.includes(name + '.persona') && !names.includes(name + '.voice'));
    assert.equal(joinRoleCardParts([persona, voice]), persona.trim() + '\n\n' + voice.trim());
  }
});

test('脚本可处理替换后的真实称呼形状；不带 --force 不覆盖，强制会备份', t => {
  const dir = fixture(t);
  for (const name of roles) {
    const replaced = raw(name).replaceAll('{{OWNER_NAME}}', '匿名甲🪴')
      .replaceAll('{{OWNER_QQ}}', '10000001').replaceAll('{{GROUP_NAME}}', '匿名群');
    fs.writeFileSync(path.join(dir, name + '.md'), replaced);
  }
  const before = roles.map(name => fs.readFileSync(path.join(dir, name + '.md'), 'utf8'));
  const generated = run(dir);
  assert.equal(generated.status, 0, generated.stderr);
  assert.equal((generated.stdout.match(/缺 0，多 0/g) || []).length, 3);
  assert.equal(run(dir, '--check').status, 0);
  const name = roles[0];
  const [persona, voice] = roleSplitPaths(dir, name);
  assert.match(fs.readFileSync(persona, 'utf8'), /匿名甲🪴/);
  const changed = fs.readFileSync(voice, 'utf8') + '\n本地自定义\n';
  fs.writeFileSync(voice, changed);
  const skipped = run(dir);
  assert.equal(skipped.status, 1);
  assert.match(skipped.stdout, /未覆盖/);
  assert.equal(fs.readFileSync(voice, 'utf8'), changed);
  const forced = run(dir, '--force');
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(fs.readFileSync(voice + '.bak-20261122f', 'utf8'), changed);
  assert.doesNotMatch(fs.readFileSync(voice, 'utf8'), /本地自定义/);
  assert.deepEqual(roles.map(role => fs.readFileSync(path.join(dir, role + '.md'), 'utf8')), before);
});

test('桥接读完整组合，语气文件变更击穿缓存，缺一份回退，沿用注入上限', t => {
  const dir = fixture(t);
  const state = path.join(dir, 'current-role.json');
  const bridge = fs.readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8');
  const start = bridge.indexOf("  let roleHintCache = { key: '', parts: [] };");
  const end = bridge.indexOf('  // 二代仿真模式专用角色提示', start);
  assert.ok(start >= 0 && end > start);
  const sandbox = {
    fs, roleCardSource, readRoleCardParts, joinRoleCardParts, selectRoleText, truncateText,
    readRoleState: () => JSON.parse(fs.readFileSync(state, 'utf8')),
    sanitizeRoleName: name => String(name).replace(/[^\w\u4e00-\u9fff-]/g, ''),
    ROLE_STATE_FILE: state, ROLES_DIR: dir, roleInjectMaxChars: 12000,
  };
  const hint = vm.runInNewContext(bridge.slice(start, end) + '\nroleHintForMode', sandbox);
  const name = '测试角色';
  fs.writeFileSync(state, JSON.stringify({ role: name, mode: 'active' }));
  fs.writeFileSync(path.join(dir, name + '.md'), '# 旧卡\n原文');
  fs.writeFileSync(path.join(dir, '只有半份.voice.md'), '无效孤件');
  const [persona, voice] = roleSplitPaths(dir, name);
  fs.writeFileSync(persona, '## 身份\n甲');
  assert.equal(hint('v2'), '# 旧卡\n原文');
  assert.deepEqual(listRoleCardNames(dir), [name]);
  fs.writeFileSync(voice, '口气甲\n## 此段仅一代 〔一代〕\n乙');
  assert.equal(hint('v2'), '## 身份\n甲\n\n口气甲');
  assert.match(hint('v1'), /口气甲\n## 此段仅一代\n乙$/);
  const tmp = voice + '.tmp';
  fs.writeFileSync(tmp, '口气乙\n## 此段仅一代 〔一代〕\n乙');
  fs.renameSync(tmp, voice);
  assert.equal(hint('v2'), '## 身份\n甲\n\n口气乙');
  fs.writeFileSync(voice, '语气'.repeat(7000));
  assert.equal(hint('v2').length, 12000);
  fs.unlinkSync(voice);
  assert.equal(hint('v2'), '# 旧卡\n原文');
  assert.equal(roleCardSource(dir, '../外面'), null);
});
