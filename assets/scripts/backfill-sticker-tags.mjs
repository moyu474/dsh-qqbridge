// 只写 image-library.json；收藏原库（如存在）只读，用来防止覆盖有效标签。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { cleanLabel, UNNAMED_STICKER_TAG } from '../src/image-library.mjs';
import { loadStickerStore } from '../src/sticker-lib.js';

const usage = '用法：node assets/scripts/backfill-sticker-tags.mjs [--dry] [--state <目录>]\n'
  + '默认读取脚本上一级的 state。--dry 只预览；写入前先停桥接及其他素材库写入进程。';
const labels = new Map([
  ['点头', '点头'], ['nod', '点头'], ['摇头', '摇头'], ['shakehead', '摇头'],
  ['挥手', '挥手'], ['wave', '挥手'], ['鼓掌', '鼓掌'], ['clap', '鼓掌'],
  ['捂脸', '捂脸'], ['facepalm', '捂脸'], ['点赞', '点赞'], ['thumbsup', '点赞'],
  ['晚安', '晚安'], ['goodnight', '晚安'], ['早安', '早安'], ['goodmorning', '早安'],
  ['大笑', '大笑'], ['laugh', '大笑'], ['疑惑', '疑惑'], ['confused', '疑惑'],
]);

function inferTag(entry) {
  // 只认整个短描述或明确的文件名；不从自由描述的子串或群号猜表情情绪。
  const desc = cleanLabel(entry.desc, 120).replace(/[。！!]+$/u, '').toLowerCase();
  const hits = new Set();
  if (labels.has(desc)) hits.add(labels.get(desc));
  for (const raw of [entry.file, entry.filename, entry.originalFilename]) {
    if (typeof raw !== 'string') continue;
    const name = raw.split(/[\\/]/u).at(-1).replace(/\.[a-z0-9]{1,8}$/iu, '')
      .replace(/[_ -]+\d+$/u, '').trim().toLowerCase();
    if (labels.has(name)) hits.add(labels.get(name));
  }
  return hits.size === 1 ? [...hits][0] : UNNAMED_STICKER_TAG;
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function run(args) {
  if (args.includes('--help')) { console.log(usage); return; }
  let stateDir = fileURLToPath(new URL('../state/', import.meta.url));
  let dry = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dry') dry = true;
    else if (arg === '--state' && args[i + 1] && !args[i + 1].startsWith('--')) stateDir = path.resolve(args[++i]);
    else throw new Error('无法识别或缺少参数：' + arg + '\n' + usage);
  }

  const file = path.join(stateDir, 'image-library.json');
  if (!fs.lstatSync(file).isFile()) throw new Error('素材库必须是普通文件');
  const before = fs.readFileSync(file);
  const data = JSON.parse(before.toString('utf8').replace(/^\uFEFF/, ''));
  if (data?.version !== 1 || !Array.isArray(data.images) || !record(data.stickers)) {
    throw new Error('素材库格式无效，未写入');
  }

  const baseFile = path.join(stateDir, 'stickers.json');
  const baseStat = fs.lstatSync(baseFile, { throwIfNoEntry: false });
  if (baseStat && !baseStat.isFile()) throw new Error('收藏原库必须是普通文件');
  const base = new Map((baseStat ? loadStickerStore(baseFile) : []).map(item => [item.id, item]));
  const rows = [
    ...data.images.map((entry, i) => ({ key: 'image:' + (entry?.sha256 || i + 1), entry })),
    ...Object.entries(data.stickers).map(([id, entry]) => ({ key: 'sticker:' + id, entry, original: base.get(id) })),
  ];
  if (rows.some(({ entry }) => !record(entry) || (entry.tags !== undefined
    && (!Array.isArray(entry.tags) || entry.tags.some(tag => typeof tag !== 'string'))))) {
    throw new Error('素材条目或 tags 格式无效，未写入');
  }
  const planned = [];
  const manual = [];
  for (const { key, entry, original } of rows) {
    if (!entry.tags?.length && !original?.tags.length) {
      const tag = inferTag({ ...entry, desc: entry.desc || original?.desc });
      entry.tags = [tag];
      planned.push({ key, tag });
    }
    if (entry.tags?.length === 1 && entry.tags[0] === UNNAMED_STICKER_TAG) {
      // 来源群只用于人工回查，不转为机器人可选素材名。
      const source = typeof entry.sourceKey === 'string' ? entry.sourceKey.trim() : '';
      manual.push(/^group:\d+$/.test(source) ? { key, source } : { key });
    }
  }
  if (!dry && planned.length) {
    const backup = file + '.bak-' + randomUUID();
    const tmp = file + '.' + randomUUID() + '.tmp';
    fs.writeFileSync(backup, before, { flag: 'wx', mode: 0o600 });
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      if (!fs.readFileSync(file).equals(before)) throw new Error('素材库在运行期间已变化，未替换');
      fs.renameSync(tmp, file);
    } finally {
      try { fs.unlinkSync(tmp); } catch {}
    }
    console.log('备份：' + backup);
  }
  console.log((dry ? '预览 ' : '') + '总数=' + rows.length + ' ' + (dry ? '拟补=' : '已补=') + planned.length + ' 待人工=' + manual.length);
  if (dry) for (const item of planned) console.log('拟补 ' + JSON.stringify(item));
  for (const item of manual) console.log('待人工 ' + JSON.stringify(item));
}

try { run(process.argv.slice(2)); }
catch (error) {
  console.error('[backfill-sticker-tags] ' + (error?.message ?? error));
  process.exitCode = 1;
}
