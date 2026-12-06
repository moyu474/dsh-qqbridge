#!/usr/bin/env node
// 发布前脱敏自检：扫一遍将要发布的文件，找不该进仓库的东西。
//
// 扫什么：git 已跟踪的文件 + 未忽略的未跟踪文件（`git ls-files -co --exclude-standard`）。
// 不扫：二进制（png/jpg/zip…）、node_modules、本脚本自己。
//
// 用法：
//   node assets/scripts/privacy-scan.mjs              # 人读报告，有高危项 exit 1
//   node assets/scripts/privacy-scan.mjs --json       # 机器可读
//   node assets/scripts/privacy-scan.mjs --all        # 连低危也列出来（默认也列，只是分组不同）
//
// 退出码：0 干净 / 1 有高危命中 / 2 跑不起来（不在 git 仓库里）
//
// 设计口径：宁可多报不可漏报，所以规则偏严；命中后由人判断，别当成断言。
// 已知无害的东西写在 ALLOW 里并注明原因，别直接删规则。

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SELF = 'assets/scripts/privacy-scan.mjs';

const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.svgz',
  '.zip', '.gz', '.tgz', '.7z', '.rar', '.mp3', '.wav', '.ogg', '.m4a',
  '.mp4', '.webm', '.ttf', '.otf', '.woff', '.woff2', '.exe', '.dll', '.node',
]);

// 逐条规则：name / level / re / 说明
// level: high = 绝不能进仓库；low = 需要人看一眼
const RULES = [
  {
    name: 'private-key',
    level: 'high',
    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
    note: '私钥块',
  },
  {
    name: 'cloud-token',
    level: 'high',
    re: /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{16,})\b/,
    note: '云端 API Key / 访问令牌',
  },
  {
    name: 'secret-assign',
    level: 'high',
    re: /\b(?:api[_-]?key|apikey|secret|token|passwd|password|access[_-]?token|client[_-]?secret)\b\s*[:=]\s*['"`]([^'"`\s]{12,})['"`]/i,
    note: '形如 token = "很长的串" 的赋值（占位符和变量引用应被下面的 ALLOW 放掉）',
  },
  {
    name: 'bearer-literal',
    level: 'high',
    re: /Authorization\s*[:=]\s*['"`]Bearer\s+[A-Za-z0-9._-]{20,}/i,
    note: '写死的 Bearer 令牌',
  },
  {
    name: 'qq-number',
    level: 'high',
    re: /(?:\b(?:ownerQQ|ownerUin|botUin|selfId|self_id|user_id|groupId|group_id|uin|qq|QQ)\b["']?\s*[:=]\s*["']?)([1-9]\d{4,11})\b/,
    note: '疑似真实 QQ 号 / 群号（字段名 + 号码）',
  },
  {
    name: 'qq-in-text',
    level: 'low',
    re: /(?:QQ|qq|群号|QQ号|账号|小号)[^\d\r\n]{0,6}([1-9]\d{5,11})\b/,
    note: '正文里出现的疑似 QQ 号',
  },
  {
    name: 'phone-cn',
    level: 'high',
    re: /(?<![\d.])1[3-9]\d{9}(?![\d.])/,
    note: '疑似中国大陆手机号',
  },
  {
    name: 'email',
    level: 'low',
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
    note: '邮箱（注意 noreply / example 是允许的）',
  },
  {
    name: 'public-ip',
    level: 'low',
    re: /(?<![\d.])((?!10\.|127\.|0\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|255\.)\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})(?![\d.])/,
    note: '疑似公网 IP',
  },
  {
    name: 'windows-home-path',
    level: 'low',
    re: /[A-Za-z]:\\\\?Users\\\\?([^\\/\s"']+)/,
    note: '写死的 Windows 用户目录（别人机器上没有）',
  },
  {
    name: 'unix-home-path',
    level: 'low',
    re: /(?:\/root\/|\/home\/(?!user\b|\$\{)[a-z_][a-z0-9_-]{1,31}\/)/,
    note: '写死的 Linux 家目录',
  },
];

// 已知无害：规则命中但确认可以保留。写清楚为什么，别只写"白名单"。
// 每条可带 file（正则，匹配相对路径）；不带就是全仓库生效。
const ALLOW = [
  // 占位符与变量引用
  { rule: 'secret-assign', re: /['"`](?:\{\{[^}]*\}\}|__[A-Z_]+__|<[^>]+>|x{4,}|\*{4,}|changeme|your[-_a-z]*|REPLACE_ME|redacted)['"`]/i },
  { rule: 'secret-assign', re: /['"`](?:\$\{[^}]*\}|process\.env\.[A-Za-z_][A-Za-z0-9_]*|cfg\.[A-Za-z0-9_.]+)['"`]/ },
  // 测试脚本里的假号：0 开头或连续重复，明显是 fixture
  { rule: 'qq-number', file: /(?:^|\/)(?:test-|.*\.test\.mjs$)/, re: /\b(?:\d{5,})\b/, note: '测试 fixture 里的假号码' },
  // 本项目自己的 bot 号与公共示例号（README 贴图里已经公开）
  { rule: 'qq-number', re: /\b(?:1234567890|10000001|10001|10000|2761708826)\b/, note: '示例/占位/已公开的 bot 号' },
  { rule: 'qq-in-text', re: /\{\{OWNER_QQ\}\}|10000001|1234567890/, note: '占位符与 fixture' },
  { rule: 'email', re: /@(?:example\.(?:com|org|net)|noreply\.github\.com|users\.noreply\.github\.com)$/i },
  { rule: 'email', file: /^LICENSE-UPSTREAM$/, re: /motricseven@foxmail\.com/, note: '上游作者在自己 LICENSE 里公开的联系方式' },
  { rule: 'unix-home-path', file: /^(?:README|CHANGELOG)\.md$/, re: /\/root\/qq-bridge|\/root\/anchor-home/, note: '文档里说明默认部署目录' },
  { rule: 'unix-home-path', file: /^assets\/anchor-watchdog\.sh$/, re: /\/root\//, note: '注释里说明容器内约定' },
  { rule: 'windows-home-path', file: /^assets\/src\/bridge\.js$/, re: /Users\\x\\/, note: '注释里的通用示例路径' },
  { rule: 'unix-home-path', file: /^assets\/src\/bridge\.js$/, re: /\/root\/napcat\/|\/root\/\.\.\./, note: 'NapCat 容器内路径约定，不是某一台机器的家目录' },
];

function sh(cmd, args) {
  return execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

let files = [];
try {
  files = sh('git', ['ls-files', '-co', '--exclude-standard'])
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
} catch (error) {
  console.error('不在 git 仓库里，或 git 不可用：' + (error?.message ?? error));
  process.exit(2);
}

// 去重、去掉本脚本自身、去掉二进制
const seen = new Set();
const targets = [];
for (const rel of files) {
  if (seen.has(rel)) continue;
  seen.add(rel);
  if (rel === SELF) continue;
  if (BINARY_EXT.has(path.extname(rel).toLowerCase())) continue;
  const abs = path.join(ROOT, rel);
  let st;
  try { st = fs.statSync(abs); } catch { continue; }
  if (!st.isFile() || st.size > 4 * 1024 * 1024) continue;
  targets.push(rel);
}

function allowed(ruleName, line, rel) {
  return ALLOW.some((a) => {
    if (a.rule !== ruleName) return false;
    if (a.file && !a.file.test(rel)) return false;
    return a.re.test(line);
  });
}
function matchText(line, re) {
  const m = line.match(re);
  return m ? m[0] : line;
}

const findings = [];
for (const rel of targets) {
  let text;
  try {
    text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  } catch { continue; }
  if (text.includes('\u0000')) continue; // 二进制
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.length > 4000) continue;
    for (const rule of RULES) {
      const m = line.match(rule.re);
      if (!m) continue;
      if (allowed(rule.name, line, rel)) continue;
      findings.push({
        file: rel,
        line: i + 1,
        rule: rule.name,
        level: rule.level,
        note: rule.note,
        // 只留命中片段前后少量字符，避免把整行密钥打进报告
        excerpt: line.length > 160 ? line.slice(Math.max(0, m.index - 40), m.index + 120) : line.trim(),
      });
    }
  }
}

const high = findings.filter((f) => f.level === 'high');
const low = findings.filter((f) => f.level === 'low');

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ scanned: targets.length, high, low }, null, 2));
  process.exit(high.length ? 1 : 0);
}

console.log(`扫描 ${targets.length} 个文本文件\n`);

const print = (title, list) => {
  if (!list.length) {
    console.log(`${title}：无\n`);
    return;
  }
  console.log(`${title}：${list.length} 处`);
  for (const f of list) {
    console.log(`  ${f.file}:${f.line}  [${f.rule}] ${f.note}`);
    console.log(`    ${f.excerpt}`);
  }
  console.log('');
};

print('高危（必须处理）', high);
print('待确认（可能是误报）', low);

if (high.length) {
  console.log('有高危命中，先处理再发布。');
  process.exit(1);
}
if (low.length) {
  console.log('高危项为零。上面「待确认」需要人看一眼，确认无误即可发布。');
} else {
  console.log('干净。');
}
