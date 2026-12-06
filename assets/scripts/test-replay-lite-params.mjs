import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('./replay-lite-params.mjs', import.meta.url));
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'qq-params-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const state = path.join(dir,'state'), roles = path.join(dir,'roles');
  fs.mkdirSync(state);
  fs.mkdirSync(roles);
  fs.writeFileSync(path.join(roles,'样本.md'), '# 旧单卡');
  fs.writeFileSync(path.join(roles,'样本.persona.md'), '# 身份\n人格分卡\n\n## 旧功能 〔一代〕\n不要送给模型');
  fs.writeFileSync(path.join(roles,'样本.voice.md'), '# 语气\n语气分卡\n');
  const base = {key:'group:101', reason:'atMention', role:'样本'};
  const turns = Array.from({length:21},(_,i)=>JSON.stringify({...base,t:i+1,ctx:'脱敏上下文 ' + i}));
  turns.push(JSON.stringify({...base,ctx:'不应包含：媒体',imgs:[{index:1}]}));
  turns.push(JSON.stringify({...base,key:'group:102',ctx:'不应包含：另一群'}));
  turns.push(JSON.stringify({...base,reason:'poke',ctx:'不应包含：不同唤醒'}));
  turns.push('{broken');
  fs.writeFileSync(path.join(state,'lite-turns.jsonl'), turns.join('\n'));
  const calls = [];
  const server = http.createServer(async (req,res)=>{
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    const body=JSON.parse(Buffer.concat(bytes).toString());
    calls.push({body, url:req.url, auth:req.headers.authorization});
    const raw = body.thinking?.type === 'enabled' ? '{"reply":"只输出正文"}'
      : body.temperature === 0.95 ? '{"reply":["基线答复"],"replyTo":"m1"}'
      : body.temperature === 0.85 ? '\x60\x60\x60json\n{"reply":[{"text":"降温答复","at":"123456"}]}\n\x60\x60\x60'
      : '不能解析，但这句原文仍可看';
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:raw,reasoning_content:'不应输出的模型推理'}}],
      usage:{prompt_tokens:100,completion_tokens:10}}));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise((r,reject)=>server.close(e=>e?reject(e):r())));
  const config=path.join(dir,'config.json'), env=path.join(dir,'.env');
  fs.writeFileSync(config,JSON.stringify({socialV2:{lite:{baseUrl:'http://127.0.0.1:'+server.address().port,model:'mock-lite',maxTokens:1200,apiKey:'不可用这个配置字段'}}}));
  fs.writeFileSync(env,'DEEPSEEK_API_KEY="fixture-only-key"\n');
  const common=['--state',state,'--config',config,'--roles-dir',roles,'--key','group:101','--reason','atMention'];
  const run=(args=[],key='')=>exec(process.execPath,[cli,...common,...args],{env:{...process.env,DEEPSEEK_API_KEY:key},timeout:20000});
  return { dir,state,env,calls,run };
}

test('预览走过滤与请求字节统计，无网络，不要求 key，缺件清楚', async t=>{
  const f=await fixture(t);
  const dry=await f.run(['--dry']);
  assert.match(dry.stdout,/20 条轮次 × 3 组参数 = 60 次调用/);
  assert.match(dry.stdout,/body 字节/);
  assert.match(dry.stdout,/跳过附图：1；忽略无效行：1/);
  assert.doesNotMatch(dry.stdout,/脱敏上下文|fixture-only-key/);
  assert.equal(f.calls.length,0);
  await assert.rejects(f.run(),err=>err.code===1 && /缺少 DEEPSEEK_API_KEY/.test(err.stderr));
  await assert.rejects(f.run(['--dry','--turns',path.join(f.dir,'missing.jsonl')]),err=>err.code===1 && /找不到历史轮次/.test(err.stderr));
  await assert.rejects(f.run(['--dry','--out',path.join(f.state,'forbidden.md')]),err=>err.code===1 && /不允许写入 state/.test(err.stderr));
  assert.equal(f.calls.length,0);
});

test('回环模拟 20×3 实际 POST，温度、解析率和字段填写率正确', async t=>{
  const f=await fixture(t);
  const namesBefore=fs.readdirSync(f.state);
  const out=path.join(f.dir,'compare.md');
  const live=await f.run(['--env-file',f.env,'--out',out]);
  assert.equal(live.stdout,'');
  const result=fs.readFileSync(out,'utf8');
  assert.match(result,/20 条轮次 × 3 组参数 = 60 次调用/);
  assert.match(result,/\| 温度 0\.95 \| 0 \| 20\/20 .* \| 20\/20 .* \| 20\/20 .* \| 20\/20 .* \| 0\/20 .* \| 2000 \| 200 \|/);
  assert.match(result,/\| 温度 0\.85 \| 0 \| 0\/20 .* \| 20\/20 .* \| 20\/20 .* \| 0\/20 .* \| 20\/20 /);
  assert.match(result,/\| 温度 0\.75 \| 0 \| 0\/20 .* \| 0\/20 .* \| 0\/20 /);
  assert.match(result,/不能解析，但这句原文仍可看/);
  assert.doesNotMatch(result,/不应输出的模型推理|fixture-only-key/);
  assert.equal(f.calls.length,60);
  assert.equal(f.calls[0].body.messages[1].content,'脱敏上下文 1');
  assert.equal(f.calls.at(-1).body.messages[1].content,'脱敏上下文 20');
  for(const {body,url,auth} of f.calls) {
    assert.equal(url,'/chat/completions');
    assert.equal(auth,'Bearer fixture-only-key');
    assert.equal(body.model,'mock-lite');
    assert.equal(body.max_tokens,1200);
    assert.equal(body.thinking.type,'disabled');
    assert.match(body.messages[0].content,/人格分卡[\s\S]*语气分卡/);
    assert.doesNotMatch(body.messages[0].content,/不要送给模型|旧单卡/);
    assert.doesNotMatch(body.messages[1].content,/不应包含/);
  }
  await assert.rejects(f.run(['--dry','--out',out]),err=>err.code===1 && /不覆盖/.test(err.stderr));
  assert.deepEqual(fs.readdirSync(f.state),namesBefore);
});

test('思考与现网参数都是独立对照；思考组不传温度',async t=>{
  const f=await fixture(t);
  const got=await f.run(['--limit','1','--temps','0.85','--thinking','--live-baseline'],'env-fixture');
  assert.match(got.stdout,/1 条轮次 × 3 组参数 = 3 次调用/);
  const bodies=f.calls.map(c=>c.body);
  assert.equal(bodies[0].temperature,0.85);
  assert.deepEqual(bodies[1].thinking,{type:'enabled'});
  assert.equal(bodies[1].reasoning_effort,'high');
  assert.ok(!Object.hasOwn(bodies[1],'temperature'));
  assert.equal(bodies[2].temperature,0.95);
  assert.ok(!Object.hasOwn(bodies[2],'thinking'));
  assert.ok(f.calls.every(c=>c.auth==='Bearer env-fixture'));
});
