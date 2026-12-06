// 只读查询某个会话的蛰伏摘要；复用桥接的开关、匹配和日期边界。
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { searchDormantMemories } from '../src/lite-recency.mjs';

try {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean' }, key: { type: 'string' }, query: { type: 'string' },
    state: { type: 'string', default: fileURLToPath(new URL('../state/', import.meta.url)) },
    config: { type: 'string', default: fileURLToPath(new URL('../config.json', import.meta.url)) },
  } });
  const usage = '用法：node assets/scripts/search-dormant-memory.mjs --key group:123 --query "羽毛球" [--state 目录] [--config 文件]';
  if (values.help) console.log(usage);
  else {
    if (!/^(?:group|private):[1-9]\d*$/.test(values.key ?? '') || !values.query?.trim()) throw new Error(usage);
    let cfg;
    try { cfg = JSON.parse(fs.readFileSync(values.config, 'utf8').replace(/^\uFEFF/, '')); }
    catch { throw new Error('配置文件不可读或 JSON 无效'); }
    if (cfg?.socialV2?.recency?.typedRetention !== true || cfg.socialV2.recency.dormant === false) {
      throw new Error('分类保留或蛰伏未开启');
    }
    const rows = searchDormantMemories({ stateDir: values.state, key: values.key, cfg, queries: [values.query], limit: 10 });
    console.log(JSON.stringify(rows, null, 2));
  }
} catch (error) {
  console.error('[dormant-memory] ' + (error?.message ?? error));
  process.exitCode = 1;
}
