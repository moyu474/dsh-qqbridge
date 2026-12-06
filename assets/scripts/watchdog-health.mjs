// Read-only consumer; bridge is the sole writer of health.json. Also works when bridge is down.
import fs from 'node:fs';
import path from 'node:path';
import { probeLogin, snapshotProblems } from '../src/connection-health.mjs';
const base = process.argv[2];
let snapshot;
try { snapshot = JSON.parse(fs.readFileSync(path.join(base,'state','health.json'),'utf8')); } catch {}
try {
  const cfg = JSON.parse(fs.readFileSync(path.join(base,'config.json'),'utf8').replace(/^\uFEFF/,''));
  const { problems, notes } = snapshotProblems(snapshot, await probeLogin(cfg));
  for (const note of notes) console.log('NOTE ' + note);
  for (const problem of problems) console.log('FAIL ' + problem);
  process.exitCode = problems.length ? 1 : 0;
} catch { console.log('FAIL 无法读取或解析 config.json'); process.exitCode = 1; }
