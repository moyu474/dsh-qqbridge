// 只读查看结构化轮次，不加载旧版 lite-turns.jsonl，不重发请求。
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { liteTraceTag } from '../src/lite-trace.mjs';

const usage = '用法：node assets/scripts/replay-lite-trace.mjs --key group:123 [--state 目录] [--limit 20]；可用 --tag 查看旧会话。';
try {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean' }, key: { type: 'string' }, tag: { type: 'string' },
    limit: { type: 'string', default: '20' },
    state: { type: 'string', default: fileURLToPath(new URL('../state/', import.meta.url)) },
  } });
  if (values.help) { console.log(usage); }
  else {
    const limit = Number(values.limit);
    if (!!values.key === !!values.tag || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw Error(usage);
    let tag = values.tag;
    if (values.key) {
      if (!/^(group|private):[1-9]\d*$/.test(values.key)) throw Error('无效会话标识');
      let state;
      try { state = JSON.parse(fs.readFileSync(path.join(values.state, 'social-v2.json'), 'utf8')); }
      catch { throw Error('social-v2.json 不可读'); }
      tag = liteTraceTag(state?.conversations?.[values.key]?.agentToken);
    }
    if (!/^[a-f0-9]{24}$/.test(tag || '')) throw Error('无效轮次标识，或会话不存在');
    let text = '';
    try { text = fs.readFileSync(path.join(values.state, 'lite-trace.jsonl'), 'utf8'); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
    const found = [];
    for (const line of text.split('\n')) {
      try {
        const row = JSON.parse(line);
        if (row?.v === 1 && row.conversation === tag) found.push(row);
      } catch {}
    }
    console.log(JSON.stringify(found.slice(-limit), null, 2));
  }
} catch (error) {
  console.error('[lite-trace] ' + (error?.message || '未知错误'));
  process.exitCode = 1;
}
