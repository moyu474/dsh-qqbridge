import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { parseArgs, parseEnv } from 'node:util';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createLitePrompt } from '../src/lite-prompt.js';
import { createImageLibrary } from '../src/image-library.mjs';
import { loadStickerStore } from '../src/sticker-lib.js';
import { truncateText } from '../src/md-to-plain.js';
import { roleCardSource, readRoleCardParts, joinRoleCardParts, selectRoleText, GEN1_ROLE_LINE_RE } from '../src/role-card.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const usage = [
  '用法：node assets/scripts/replay-lite-params.mjs [--dry] [--key group:123] [--reason atMention]',
  '  [--limit 20] [--temps 0.95,0.85,0.75] [--thinking [--effort low|high|max]] [--live-baseline]',
  '  [--turns 历史.JSONL] [--state 状态目录] [--config 配置.JSON] [--roles-dir 人格目录]',
  '  [--include-media-text] [--env-file .env] [--out 新文件.md]',
  '温度组显式关闭思考；--thinking 单独追加一组（默认 high，不传温度）。--live-baseline 追加现有线上请求参数对照。',
  '默认跳过历史上确实附了图的行；--include-media-text 仅回放该轮文字，不伪造图片。',
  '实跑会把所选历史 ctx 发给配置的模型，不会向 QQ 发消息；--dry 无网络、只输出条数和请求大小。',
].join('\n');

function ownWrite(file, content) {
  fs.writeFileSync(file, content, { flag: 'wx', mode: 0o600 });
}
function within(base, sub) {
  const rel = path.relative(base, sub);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}
function verifyOut(file, state) {
  if (!file) return null;
  const abs = path.resolve(file);
  const parent = fs.realpathSync(path.dirname(abs));
  const real = path.join(parent, path.basename(abs));
  const statePath = fs.existsSync(state) ? fs.realpathSync(state) : path.resolve(state);
  if (within(statePath, real) || within(path.join(root, 'state'), real) ||
      path.dirname(real).split(path.sep).some(s => s.toLowerCase() === 'state')) {
    throw new Error('--out 不允许写入 state/');
  }
  if (fs.lstatSync(real, { throwIfNoEntry: false })) throw new Error('--out 目标已存在，不覆盖');
  return real;
}
function jsonFile(file, what, optional = false) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) {
    if (optional && error?.code === 'ENOENT') return null;
    throw new Error(what + '不可读或 JSON 无效：' + file);
  }
}

function plans(opts) {
  const raw = opts.temps.split(',').map(s => s.trim());
  if (!raw.length || raw.length > 10 || raw.some(s => !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(s) || Number(s) > 2)) {
    throw Error('--temps 列出 1–10 个 0 到 2 之间的温度');
  }
  const temps = [...new Set(raw.map(Number))];
  const groups = temps.map(temperature => ({ label: '温度 ' + temperature, overrides: { temperature, thinking: { type:'disabled' } } }));
  if (opts.effort && !opts.thinking) throw Error('--effort 必须和 --thinking 一起用');
  if (opts.thinking) {
    const effort = opts.effort ?? 'high';
    if (!['low','high','max'].includes(effort)) throw Error('--effort 只接受 low、high 或 max');
    groups.push({ label: '思考 ' + effort, overrides: { thinking: { type:'enabled' }, reasoning_effort: effort } });
  }
  if (opts['live-baseline']) groups.push({ label: '线上请求参数', overrides: { temperature: 0.95 } });
  return groups;
}

async function sample(turnFile, opts, limit) {
  const input = fs.createReadStream(turnFile, { encoding:'utf8' });
  try { await once(input, 'open'); }
  catch (error) {
    if (error?.code === 'ENOENT') throw Error('找不到历史轮次：' + turnFile + '；复制经授权的旧 lite-turns.jsonl，或用 --turns 指向脱敏样本。新 lite-trace.jsonl 不含 ctx，不能用来复跑模型。');
    throw Error('历史轮次文件不可读：' + turnFile);
  }
  const reader = createInterface({ input, crlfDelay: Infinity });
  const rows = [];
  let mediaSkipped = 0, invalid = 0;
  for await (const line of reader) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line.replace(/^\uFEFF/, '')); }
    catch { invalid++; continue; }
    if (!row || typeof row.ctx !== 'string' || !row.ctx.trim() || typeof row.key !== 'string') { invalid++; continue; }
    if (opts.key && row.key !== opts.key) continue;
    const reason = typeof row.reason === 'string' ? row.reason : '';
    if (opts.reason && reason !== opts.reason && !reason.startsWith(opts.reason + ':')) continue;
    const hadMedia = (Array.isArray(row.imgs) && row.imgs.length > 0) || /实际附图清单|本条有图实际附上|【本轮.*附图/u.test(row.ctx);
    if (hadMedia && !opts['include-media-text']) { mediaSkipped++; continue; }
    rows.push({ ...row, hadMedia, truncated: row.ctx.length >= 6000 });
    if (rows.length > limit) rows.shift();
  }
  if (!rows.length) throw Error('没有符合条件且含 ctx 的历史轮次（跳过附图 ' + mediaSkipped + '，无效 ' + invalid + '）');
  return { rows, mediaSkipped, invalid };
}

function capture(source, regex, title) {
  const m = source.match(regex);
  if (!m) throw Error('本地 bridge.js 找不到' + title + '，回放未发送请求');
  return m[1];
}
function between(source, start, end) {
  const i = source.indexOf(start), j = source.indexOf(end, i + start.length);
  if (i < 0 || j < 0) throw Error('本地 bridge.js 已更改，无法定位 ' + start.trim());
  return source.slice(i, j);
}
function makePromptBuilder(cfg, state, rolesDir) {
  const src = fs.readFileSync(path.join(root,'src','bridge.js'), 'utf8').replace(/\r\n/g, '\n');
  const LITE_SYSTEM_TEMPLATE = capture(src, /^  const LITE_SYSTEM_TEMPLATE = \x60([\s\S]*?)\x60;/m, 'Lite 模板');
  const ROLE_MAX_CHARS = Number(capture(src, /const ROLE_MAX_CHARS = (\d+);/, 'Lite 人格上限'));
  const fallbackLimit = Number(capture(src, /const ROLE_INJECT_MAX_CHARS_DEFAULT = (\d+);/, '人格默认上限'));
  const n = Number(cfg.role?.maxInjectChars ?? fallbackLimit);
  const roleInjectMaxChars = Number.isFinite(n) ? Math.min(20000, Math.max(1000, Math.round(n))) : fallbackLimit;
  const roleFunctions = between(src, '  function roleHintForMode(', '  // QQ 群成员名片');
  let roleParts = [];
  // 只复用本地的纯提示词函数，不导入会启动桥接的 bridge.js。
  const options = { timeout:100, contextCodeGeneration:{strings:false,wasm:false} };
  const currentRoleHintV2 = runInNewContext(roleFunctions + '\ncurrentRoleHintV2', {
    roleRawParts:()=>roleParts, joinRoleCardParts, selectRoleText, roleInjectMaxChars, truncateText, GEN1_ROLE_LINE_RE,
  }, options);
  const cleanForJson = runInNewContext(between(src,'  function cleanForJson(', '\n  /**') + '\ncleanForJson', {}, options);
  const songsFile = path.join(root,'audio','songs','songs.json');
  const songsHint = runInNewContext(between(src,'  function songsHint(', '  const litePrompt =') + '\nsongsHint', {
    ROOT:root, path, fs:{
      existsSync: file => file === songsFile && fs.existsSync(file),
      readFileSync: (file, enc) => { if (file !== songsFile) throw Error('not a song catalog'); return fs.readFileSync(file,enc); },
    },
  }, options);
  const stickers = loadStickerStore(path.join(state,'stickers.json'));
  const entries = createImageLibrary({ stateDir:state, cfg, getStickers:()=>stickers }).view();
  const lite = createLitePrompt({
    cfg, currentRoleHintV2, getStickerEntries:()=>entries, songsHint,
    ttsCfg:()=>({enabled:cfg.socialV2?.voice?.tts?.enabled === true && cfg.socialV2?.voice?.enabled !== false}),
    ROLE_MAX_CHARS, LITE_SYSTEM_TEMPLATE, log(){},
  });
  const roleState = jsonFile(path.join(state,'current-role.json'),'当前人格文件',true);
  const cache = new Map();
  return {
    lite, cleanForJson,
    system(row) {
      // 空字符串表示历史上未设置人格，不从当前状态套用一张不同的卡。
      const role = typeof row.role === 'string' ? row.role : (roleState?.role ?? '');
      if (cache.has(role)) return cache.get(role);
      if (!role) roleParts = [];
      else {
        const source = roleCardSource(rolesDir, role);
        if (!source) throw Error('历史样本对应的人格卡不存在，或角色名无效');
        roleParts = readRoleCardParts(source);
      }
      const value = cleanForJson(lite.buildLiteSystemPrompt());
      cache.set(role,value);
      return value;
    },
  };
}

const isObj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const nonempty = x => typeof x === 'string' ? Boolean(x.trim()) : (typeof x === 'number' && Number.isFinite(x));
function classify(raw, lite) {
  let strict = false;
  try { strict = isObj(JSON.parse(raw)); } catch {}
  const parsed = raw.trim() ? lite.parseLiteActions(raw) : null;
  const a = isObj(parsed) && !parsed.__degraded ? parsed : null;
  const parts = Array.isArray(a?.reply) ? a.reply : (typeof a?.reply === 'string' ? [a.reply] : []);
  return {
    strict, parseable: Boolean(a),
    reply: parts.some(p => typeof p === 'string' ? !!p.trim() : typeof p?.text === 'string' && !!p.text.trim()),
    replyTo: nonempty(a?.replyTo) || parts.some(p=>nonempty(p?.replyTo)),
    at: nonempty(a?.at) || parts.some(p=>nonempty(p?.at)),
  };
}

function requestBody(row, combo, context) {
  const { lc, build } = context;
  return {
    model:lc.model, messages:[{role:'system',content:build.system(row)}, {role:'user',content:build.cleanForJson(row.ctx)}],
    max_tokens:lc.maxTokens, ...combo.overrides, stream:false,
  };
}
function endpoint(url) {
  let dest;
  try { dest = new URL(url + '/chat/completions'); }
  catch { throw Error('Lite API 地址无效'); }
  if (dest.username || dest.password || dest.hash || dest.search ||
    !(dest.protocol === 'https:' || (dest.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(dest.hostname)))) {
    throw Error('Lite API 仅接受 HTTPS（回环模拟接口可使用 HTTP），不接受 URL 凭据或重定向');
  }
  return dest;
}
function apiKey(opts) {
  let key = String(process.env.DEEPSEEK_API_KEY || '').trim();
  if (!key && opts['env-file']) {
    try { key = String(parseEnv(fs.readFileSync(opts['env-file'],'utf8')).DEEPSEEK_API_KEY || '').trim(); }
    catch { throw Error('--env-file 无法读取'); }
  }
  if (!key) throw Error('缺少 DEEPSEEK_API_KEY：请设环境变量或用 --env-file 指定密钥文件；--dry 不需要密钥。');
  return key;
}
const tokens = val => Number.isSafeInteger(val) && val >= 0 ? val : null;
async function ask(body, context, key) {
  const t = performance.now();
  try {
    const res = await fetch(context.url, {
      method:'POST', redirect:'error', headers:{ 'Content-Type':'application/json', authorization:'Bearer ' + key },
      body:JSON.stringify(body), signal:AbortSignal.timeout(context.lc.timeoutMs),
    });
    if (!res.ok) return { error:'HTTP ' + res.status, ms:Math.round(performance.now()-t) };
    const json = await res.json();
    const c = json?.choices?.[0];
    if (!c || typeof c.message?.content !== 'string') return { error:'API 缺少正文', ms:Math.round(performance.now()-t) };
    const raw = c.message.content;
    return { raw, ...classify(raw, context.build.lite), ms:Math.round(performance.now()-t),
      prompt:tokens(json.usage?.prompt_tokens), completion:tokens(json.usage?.completion_tokens),
      returnedModel:typeof json.model === 'string' && /^[\w./:-]{1,100}$/.test(json.model) ? json.model : null,
      finish:['stop','length','content_filter','tool_calls','insufficient_system_resource'].includes(c.finish_reason) ? c.finish_reason : null };
  } catch (e) {
    return { error: e?.name === 'TimeoutError' ? '请求超时' : '网络或响应解析失败', ms:Math.round(performance.now()-t) };
  }
}

const cell = s => String(s ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  .replaceAll('|','&#124;').replace(/\r?\n/g,'<br>');
const table = (headers, rows) => [
  '| ' + headers.map(cell).join(' | ') + ' |',
  '| ' + headers.map(()=> '---').join(' | ') + ' |',
  ...rows.map(row=>'| ' + row.map(cell).join(' | ') + ' |'),
].join('\n');
const total = (list,key) => {
  const vals = list.map(r=>r[key]).filter(v=>v != null);
  return vals.length ? vals.reduce((a,b)=>a+b,0) + (vals.length < list.length ? '（' + vals.length + ' 次有上报）' : '') : '—';
};
const ratio = (list,key) => {
  const good = list.filter(r=>r[key]).length;
  return good + '/' + list.length + ' (' + (100*good/list.length).toFixed(1) + '%)';
};
const shape = '# Lite 参数回放（只比较单次生成，不执行回复或工具动作）';
function headline(count, groups) {
  return count + ' 条轮次 × ' + groups.length + ' 组参数 = ' + count * groups.length + ' 次调用';
}
function report(result, combos, rows, notes) {
  const summary = combos.map((g,i) => {
    const xs = result.map(r=>r[i]);
    return [g.label, xs.filter(x=>x.error).length, ratio(xs,'strict'), ratio(xs,'parseable'), ratio(xs,'reply'),
      ratio(xs,'replyTo'), ratio(xs,'at'), total(xs,'prompt'), total(xs,'completion'),
      Math.round(xs.reduce((sum,x)=>sum+x.ms,0)/xs.length)];
  });
  const actualModels = [...new Set(result.flat().map(r=>r.returnedModel).filter(Boolean))];
  const detail = result.map((cols,i)=> [
    '#' + (i+1) + ' ' + (typeof rows[i].reason === 'string' ? rows[i].reason.split(':')[0] : '')
      + (Number.isFinite(rows[i].t) && rows[i].t > 0 && rows[i].t <= 8640000000000000 ? ' ' + new Date(rows[i].t).toISOString() : '')
      + (rows[i].hadMedia ? '（仅文字）' : '') + (rows[i].truncated ? '（ctx 可能截断）' : ''),
    ...cols.map(r=>(r.error ?? r.raw) + '\n耗时 ' + r.ms + 'ms；token ' + (r.prompt ?? '—') + '/' + (r.completion ?? '—')
      + (r.finish ? '；' + r.finish : '')),
  ]);
  return [shape, headline(rows.length,combos), ...notes,
    'API 回传模型：' + (actualModels.length ? actualModels.join('、') : '未上报') + '。',
    '比率以计划调用数为分母；严格 JSON 是完整对象，桥接可解析包括线上容错。replyTo/at 是填写率，不代表填对；合理沉默也是合法结果。',
    table(['参数','请求失败','严格 JSON 率','桥接可解析率','reply 非空率','replyTo 填写率','at 填写率','prompt token 合计','completion token 合计','平均 ms'],summary),
    table(['轮次', ...combos.map(g=>g.label)],detail),
  ].join('\n\n') + '\n';
}

async function main() {
  const { values:opts } = parseArgs({ options:{
    help:{type:'boolean'}, dry:{type:'boolean'}, key:{type:'string'}, reason:{type:'string'},
    limit:{type:'string',default:'20'}, temps:{type:'string',default:'0.95,0.85,0.75'},
    thinking:{type:'boolean'}, effort:{type:'string'}, 'live-baseline':{type:'boolean'},
    'include-media-text':{type:'boolean'}, 'roles-dir':{type:'string'}, config:{type:'string'},
    turns:{type:'string'}, state:{type:'string'}, 'env-file':{type:'string'}, out:{type:'string'},
  } });
  if (opts.help) { console.log(usage); return; }
  const limit = Number(opts.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw Error('--limit 必须是 1–200 的整数');
  if (opts.key && !/^(group|private):[1-9]\d*$/.test(opts.key)) throw Error('--key 形如 group:123 或 private:123');
  const combos = plans(opts);
  const state = path.resolve(opts.state ?? path.join(root,'state'));
  const turnFile = path.resolve(opts.turns ?? path.join(state,'lite-turns.jsonl'));
  const out = verifyOut(opts.out, state);
  const { rows, mediaSkipped, invalid } = await sample(turnFile, opts, limit);
  const cfgPath = path.resolve(opts.config ?? path.join(root,'config.json'));
  const cfg = jsonFile(cfgPath, 'Lite 配置');
  if (!isObj(cfg)) throw Error('Lite 配置必须是 JSON 对象');
  const key = opts.dry ? '' : apiKey(opts);
  const build = makePromptBuilder(cfg, state, path.resolve(opts['roles-dir'] ?? path.join(root,'roles')));
  const lc = build.lite.liteConfig();
  const context = { lc, build, url:endpoint(lc.baseUrl) };
  // 先完整准备一遍，卡片缺失时不留下半批已计费请求。
  const payloads = rows.map(row=>combos.map(combo=>requestBody(row,combo,context)));
  const notes = [
    '请求模型：' + lc.model + '；max_tokens：' + lc.maxTokens + '。',
    '使用当前人格、配置与模型，用户上下文来自历史留存；不保证与历史线上逐字相同。没有图片字节、后续查阅结果或历史完整 system。可能截断的 ctx：' + rows.filter(r=>r.truncated).length + '；跳过附图：' + mediaSkipped + '；忽略无效行：' + invalid + '。',
  ];
  let content;
  if (opts.dry) {
    content = [headline(rows.length,combos), '预览：不发请求。', ...notes,
      table(['参数','请求数','每条 body 字节（最小–最大）','合计字节'],combos.map((g,i)=>{
        const sizes = payloads.map(p=>Buffer.byteLength(JSON.stringify(p[i])));
        return [g.label,sizes.length,Math.min(...sizes)+'–'+Math.max(...sizes),sizes.reduce((a,b)=>a+b,0)];
      }))].join('\n\n')+'\n';
  } else {
    console.error(headline(rows.length,combos) + '；仅调用模型，不向 QQ 发送。');
    const result = [];
    for (const [i,bodies] of payloads.entries()) {
      const r = [];
      for (let j=0;j<combos.length;j++) {
        const k=(i+j)%combos.length; // 各候选轮流首发，减少固定顺序的偏差。
        r[k] = await ask(bodies[k],context,key);
      }
      result.push(r);
    }
    content = report(result,combos,rows,notes);
    if (result.every(row=>row.every(r=>r.error))) process.exitCode=1;
  }
  if (out) ownWrite(out,content);
  else process.stdout.write(content);
}

try { await main(); }
catch (error) {
  console.error('[lite-replay] ' + (error?.message ?? error));
  process.exitCode=1;
}
