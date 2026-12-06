import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { matchMaterial, materialLabels } from '../src/image-library.mjs';

const script = fileURLToPath(new URL('./backfill-sticker-tags.mjs', import.meta.url));
test('离线补标可预览、保留已有标签、列待人工，重复执行不写入', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-backfill-stickers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'image-library.json');
  const original = JSON.stringify({
    version: 1, keepExtra: 'unchanged', images: [
      { sha256: 'a'.repeat(64), file: 'aaaaaaaaaaaaaaaa.gif', originalFilename: 'clap_001.gif', tags: [] },
      { sha256: 'b'.repeat(64), file: 'bbbbbbbbbbbbbbbb.png', sourceKey: 'group:101', desc: '路边一张图' },
      { sha256: 'c'.repeat(64), file: 'cccccccccccccccc.png', desc: '晚安', tags: ['手工标签'] },
    ],
    stickers: { wave: { desc: '挥手。' }, conflict: { desc: '挥手', file: 'facepalm.png', tags: [] }, alreadyTagged: {} },
  });
  fs.writeFileSync(file, original);
  const rawStore = path.join(dir, 'stickers.json');
  const raw = JSON.stringify([{ id: 'alreadyTagged', desc: '点赞', tags: ['原库已有标签'] }]);
  fs.writeFileSync(rawStore, raw);
  const run = (...args) => execFileSync(process.execPath, [script, '--state', dir, ...args], { encoding: 'utf8' });
  const preview = run('--dry');
  assert.match(preview, /总数=6 拟补=4 待人工=2/);
  assert.match(preview, /group:101/);
  assert.match(preview, /拟补 .*"tag":"鼓掌"/);
  assert.match(preview, /sticker:conflict/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['image-library.json', 'stickers.json']);

  assert.match(run(), /总数=6 已补=4 待人工=2/);
  const updated = fs.readFileSync(file, 'utf8');
  const saved = JSON.parse(updated);
  assert.deepEqual(saved.images.map(e => e.tags), [['鼓掌'], ['未命名'], ['手工标签']]);
  assert.deepEqual(saved.stickers.wave.tags, ['挥手']);
  assert.deepEqual(saved.stickers.conflict.tags, ['未命名']);
  assert.equal(saved.keepExtra, 'unchanged');
  const backups = fs.readdirSync(dir).filter(n => n.startsWith('image-library.json.bak-'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), original);
  assert.match(run(), /总数=6 已补=0 待人工=2/);
  assert.equal(fs.readFileSync(file, 'utf8'), updated);
  assert.equal(fs.readdirSync(dir).length, 3);
  assert.deepEqual(saved.stickers.alreadyTagged, {});
  assert.equal(fs.readFileSync(rawStore, 'utf8'), raw);
  assert.ok(!materialLabels(saved.images).includes('未命名'));
  assert.equal(matchMaterial(saved.images, '未命名'), null);
});
