import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { parseRoleSections, roleSplitPaths } from '../src/role-card.js';

const ROLES = ['大肥鱼', '大肥鱼-萝莉', '大肥鱼-galgame'];
const PERSONA = /^(你是谁|你的脾气|性格|白饭就是 token|这个群|红线)$/u;
const VOICE = /^(群聊说话铁律[：:]去 AI 味|说话方式|说话的样子|节奏与消息习惯|听得懂的词|AI 味黑名单[：:]出现即失败|回复示例|示例|绝对不要)$/u;
const nonblank = value => value.split(/\r?\n/u).filter(line => line.trim());

export function planRoleSplit(raw) {
  const lines = raw.split(/\r?\n/u);
  const targets = lines.map(() => 'persona');
  const heads = [];
  for (const [i, line] of lines.entries()) {
    if (!/^##\s+/u.test(line)) continue;
    const { heading, mode } = parseRoleSections(line)[0];
    const title = heading.replace(/^[一二三四五六七八九十]+、\s*/u, '');
    if (!PERSONA.test(title) && !VOICE.test(title)) throw Error('未分类的章节（行 ' + (i + 1) + '）');
    heads.push({ i, title, mode });
  }
  if (!heads.length) throw Error('没有识别到原卡结构');

  for (const [index, chapter] of heads.entries()) {
    const { i, title, mode } = chapter;
    const end = heads[index + 1]?.i ?? lines.length;
    targets.fill(PERSONA.test(title) ? 'persona' : 'voice', i, end);
    // 用章节和公开段首找语义边界，不按昵称、群号、占位符或固定行号匹配。
    const move = (part, start, { until = null, onlyLine = false, paragraph = false } = {}) => {
      const first = lines.findIndex((line, j) => j > i && j < end && start.test(line));
      if (first === -1) return;
      if (mode !== 'all') throw Error('带代际标记的混合章节需人工拆分（行 ' + (i + 1) + '）');
      let stop = end;
      if (onlyLine) stop = first + 1;
      else if (until || paragraph) {
        const boundary = lines.findIndex((line, j) => j > first && j < end
          && (until ? until.test(line) : !line.trim()));
        if (boundary !== -1) stop = boundary;
        else if (until) throw Error('未找到混合段的结束边界（行 ' + (first + 1) + '）');
      }
      targets.fill(part, first, stop);
    };
    if (title === '你是谁') {
      move('voice', /^\*\*(?:看图先接画面|群友发的图，先别急着认自己)/u, { until: /^\*\*核心[：:]/u });
    } else if (/^说话(?:方式|的样子)$/u.test(title)) {
      move('persona', /^\*\*(?:发散可以，别编自己的过去|不许编自己的过去)/u);
    } else if (title === '你的脾气') {
      move('voice', /^\*\*香香软软怎么做/u, { until: /^\*\*只有.*攻击性模式/u });
      move('voice', /^\*\*会反问\*\*/u);
      move('voice', /^- \*\*别追着问同一件事/u, { onlyLine: true });
      move('voice', /^- 一个话题说两三轮就到头/u, { onlyLine: true });
    } else if (title === '这个群') {
      move('voice', /^- 要鱼籽/u, { paragraph: true });
      move('voice', /^\*\*不想接就回/u, { onlyLine: true });
      move('voice', /^- 但别喊「主人」/u, { onlyLine: true });
      move('voice', /^- \*\*别追着问同一件事/u, { onlyLine: true });
      move('voice', /^- 一个话题说两三轮就到头/u, { onlyLine: true });
    } else if (title === '听得懂的词') {
      move('persona', /^\*\*别拿["“]我的过去["”]当素材/u);
    } else if (title === '红线') {
      move('voice', /^\*\*像真人一样漏看、迟到、离场/u);
    }
  }

  const chunks = [];
  let from = 0;
  for (let end = 1; end <= lines.length; end++) {
    if (targets[end] === targets[from]) continue;
    let lo = from, hi = end;
    while (lo < hi && !lines[lo].trim()) lo++;
    while (lo < hi && !lines[hi - 1].trim()) hi--;
    if (hi > lo) chunks.push({ part: targets[from], from: lo + 1, to: hi, text: lines.slice(lo, hi).join('\n') });
    from = end;
  }
  const forPart = part => chunks.filter(chunk => chunk.part === part).map(chunk => chunk.text).join('\n\n') + '\n';
  if (!chunks.some(x => x.part === 'voice') || !chunks.some(x => x.part === 'persona')) throw Error('拆分结果缺一部分');
  return { chunks, persona: forPart('persona'), voice: forPart('voice') };
}

export function auditRoleSplit(raw, plan, persona, voice) {
  const original = nonblank(raw), rebuilt = nonblank(persona + '\n' + voice);
  const counts = new Map();
  for (const line of original) counts.set(line, (counts.get(line) || 0) + 1);
  for (const line of rebuilt) counts.set(line, (counts.get(line) || 0) - 1);
  let missing = 0, extra = 0;
  for (const n of counts.values()) if (n > 0) missing += n; else extra -= n;
  const order = chunks => chunks.map(ch => ch.from);
  const grouped = [...plan.chunks.filter(ch => ch.part === 'persona'), ...plan.chunks.filter(ch => ch.part === 'voice')];
  const moved = order(grouped).filter((start, i) => start !== plan.chunks[i].from).length;
  const ordered = JSON.stringify(nonblank(persona)) === JSON.stringify(nonblank(plan.persona))
    && JSON.stringify(nonblank(voice)) === JSON.stringify(nonblank(plan.voice));
  return { missing, extra, moved, ordered, lines: original.length };
}

function existingFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw Error('预期普通文件：' + file);
  return Boolean(stat);
}

function writePair(files, content, force) {
  const had = files.map(existingFile);
  const temporary = files.map(file => file + '.' + randomUUID() + '.tmp');
  const created = [];
  const backups = new Map();
  try {
    for (let i = 0; i < files.length; i++) {
      fs.writeFileSync(temporary[i], content[i], { flag: 'wx' });
      if (had[i]) {
        if (!force) throw Error('目标已存在：' + files[i]);
        const prefix = files[i] + '.bak-20261122f';
        const backup = fs.existsSync(prefix) ? files[i] + '.' + randomUUID() + '.bak-20261122f' : prefix;
        fs.copyFileSync(files[i], backup, fs.constants.COPYFILE_EXCL);
        backups.set(i, backup);
      }
    }
    for (let i = 0; i < files.length; i++) {
      if (had[i]) fs.renameSync(temporary[i], files[i]);
      else fs.linkSync(temporary[i], files[i]); // 原子发布，拒绝覆盖恰在此时创建的目标。
      created.push(i);
    }
  } catch (error) {
    for (const i of created.reverse()) {
      try { if (backups.has(i)) fs.copyFileSync(backups.get(i), files[i]); else fs.unlinkSync(files[i]); }
      catch { throw Error('发布失败且回滚未完成；备份：' + [...backups.values()].join('、'), { cause: error }); }
    }
    throw error;
  } finally {
    for (const file of temporary) try { fs.unlinkSync(file); } catch {}
  }
}

function main(args) {
  let dir = fileURLToPath(new URL('../roles/', import.meta.url));
  let force = false, check = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--force') force = true;
    else if (args[i] === '--check') check = true;
    else if (args[i] === '--roles-dir' && args[i + 1] && !args[i + 1].startsWith('--')) dir = path.resolve(args[++i]);
    else if (args[i] === '--help') {
      console.log('用法：node assets/scripts/split-role-card.mjs [--force | --check] [--roles-dir 目录]');
      return;
    } else throw Error('未知或缺少参数：' + args[i]);
  }
  if (check && force) throw Error('--check 与 --force 不能一起使用');

  // 三张原卡都能完整映射后才开始写；原 .md 永不改动。
  const plans = ROLES.map(name => {
    const file = path.join(dir, name + '.md');
    if (!existingFile(file)) throw Error('原卡不存在：' + file);
    const raw = fs.readFileSync(file, 'utf8');
    return { name, raw, plan: planRoleSplit(raw), files: roleSplitPaths(dir, name) };
  });
  let failed = false;
  for (const { name, raw, plan, files } of plans) {
    const had = files.map(existingFile);
    if (!check && (force || !had.some(Boolean))) writePair(files, [plan.persona, plan.voice], force);
    else if (!check) console.log(name + '：目标已有内容，未覆盖（--force 可重建两份）');
    if (!files.every(existingFile)) {
      console.error(name + '：缺 persona 或 voice，无法核对');
      failed = true;
      continue;
    }
    const [persona, voice] = files.map(file => fs.readFileSync(file, 'utf8'));
    const report = auditRoleSplit(raw, plan, persona, voice);
    const span = part => plan.chunks.filter(chunk => chunk.part === part)
      .map(chunk => chunk.from === chunk.to ? String(chunk.from) : chunk.from + '–' + chunk.to).join('、');
    console.log(name + '：原文非空行 ' + report.lines + '，缺 ' + report.missing
      + '，多 ' + report.extra + '，段落移位 ' + report.moved + '，拆分顺序' + (report.ordered ? '一致' : '有偏差'));
    console.log('  persona 原文行：' + span('persona'));
    console.log('  voice   原文行：' + span('voice'));
    if (report.missing || report.extra || !report.ordered) failed = true;
  }
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error('[split-role-card] ' + (error?.message ?? error)); process.exitCode = 1; }
}
