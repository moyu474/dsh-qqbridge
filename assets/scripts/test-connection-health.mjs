// Run with: node --test assets/scripts/test-connection-health.mjs (no real QQ, DSH or credentials).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { layer, unknown, assessLogin, assessWs, assessPreset, observeGuard, makeGrayTipFilter,
  fixedEndpoint, configuredGuardOff, freshSnapshot, snapshotProblems, isUnknown, isAcceptedOff } from '../src/connection-health.mjs';

const assets = fileURLToPath(new URL('../',import.meta.url));
const script = await fs.readFile(path.join(assets,'src','bridge.js'),'utf8');
const run = promisify(execFile);
const cfg = {snowluma:{followDiscoveredEndpoint:false,expectedUserId:'10001'}};
const reply = {status:'ok',retcode:0,data:{user_id:10001}};
const login = assessLogin(true,reply,'10001');
const makeLayers = () => ({...login, ws:assessWs(true,true,false,false),dshPreset:assessPreset(true,['qq-chat'],'qq-chat'),
  contentGuard:observeGuard(unknown('待确认'),{status:'failed',retcode:200,message:'广告内容被拦：合成规则样本'})});
const snapshot = () => ({updatedAt:Date.now(),layers:makeLayers()});
test('HTTP 可用但账号不符，只报告 account，不报掉线',()=>{
  const wrong=assessLogin(true,reply,'10002');
  assert.equal(wrong.onebot.ok,true);
  assert.equal(wrong.account.ok,false);
  assert.deepEqual(snapshotProblems(snapshot(),wrong).problems,['account：接口可用，但登录账号与配置不符']);
  assert.equal(assessLogin(true,{status:'failed',retcode:200},'10001').onebot.ok,false);
  assert.equal(assessLogin(false,reply,'10001').onebot.ok,false);
  assert.equal(assessLogin(true,{retcode:0,data:{}},'10001').account.ok,false);
});
test('未配置小号只看 retcode，并记无法核对；ownerQQ 不作为小号',()=>{
  const live=assessLogin(true,{retcode:0},'');
  const report=snapshotProblems(snapshot(),live);
  assert.deepEqual(report.problems,[]);
  assert.match(report.notes[0],/无法核对账号/);
});
test('固定后端假离线不误报；真正 WS 断开和自动模式 good=false 仍告警',()=>{
  assert.equal(assessWs(true,true,false,true).ok,true);
  assert.equal(assessWs(false,true,true,false).ok,false);
  assert.equal(assessWs(true,false,false,false).ok,false);
  assert.equal(assessWs(true,false,true,true).ok,false);
});
test('连续灰条：按群隔离，保留第一条，普通消息重置，不吞明确点名/私聊',()=>{
  const check=makeGrayTipFilter();
  const t=(text)=>[{type:'text',data:{text}}], tip=t('[提示]');
  const same=(id,msg)=>check('group',id,msg,undefined,10001);
  assert.equal(same(1,tip),false);
  assert.equal(same(2,tip),false);
  assert.equal(same(1,tip),true);
  assert.equal(check('group',1,tip,()=>true,10001),false);
  assert.equal(check('private',1,tip,undefined,10001),false);
  assert.equal(check('private',1,tip,undefined,10001),false);
  assert.equal(same(1,tip),false);
  assert.equal(check('group',1,tip,undefined,10002),false);
  assert.equal(check('group',1,tip,undefined,'10002'),true);
  assert.equal(check('group',1,tip),false);
  assert.equal(check('group',1,tip),false);
  for(const msg of [t('[提示] 用户留言'),t('小号在吗'),[...tip,{type:'at',data:{qq:'10001'}}],[...tip,{type:'image'}], [{type:'reply'},...tip]]) {
    assert.equal(same(1,msg),false);
    assert.equal(same(1,tip),false);
    assert.equal(same(1,tip),true);
  }
});
test('正常五层、预设缺失、审核错误和过期快照分别可辨',()=>{
  const s=snapshot(); assert.deepEqual(snapshotProblems(s,login),{problems:[],notes:[]});
  s.layers.dshPreset=assessPreset(true,[],'qq-chat');
  s.layers.contentGuard=observeGuard(s.layers.contentGuard,{status:'failed',retcode:200,wording:'内容审核模块不可用，按策略拒绝发送'});
  assert.deepEqual(snapshotProblems(s,login).problems.map(s=>s.split('：')[0]),['dshPreset','contentGuard']);
  const pending=unknown('待确认');
  assert.equal(observeGuard(pending,{status:'ok',retcode:0}),pending);
  assert.equal(freshSnapshot({...s,updatedAt:1}),false);
  assert.equal(freshSnapshot({updatedAt:Date.now(),layers:{}}),false);
});
test('只读识别锚的审核关闭配置；普通 OneBot 不读面板',async()=>{
  const calls=[];
  const fetcher=async (url,opt)=>{
    calls.push([new URL(url).pathname,opt.method]); assert.equal(opt.redirect,'error');
    return {ok:true,json:async()=>url.endsWith('/config')?{ok:true,values:{'contentGuard.mode':'off'}}:{retcode:0,data:{app_name:'anchor'}}};
  };
  assert.equal(await configuredGuardOff(cfg,fetcher),true);
  assert.deepEqual(calls,[['/get_version_info','POST'],['/config','GET']]);
  assert.equal(await configuredGuardOff({snowluma:{}},()=>assert.fail()),false);
});
// Run the actual private handlers with a synthetic closure, without executing the production entrypoint.
function handler(name,bindings){
  const m=new RegExp('^  (?:async )?function '+name+'\\([^\\n]*\\) \\{[\\s\\S]*?^  \\}', 'm').exec(script);
  assert.ok(m,'handler not found: '+name);
  return Function(...Object.keys(bindings),'return ('+m[0]+')')(...Object.values(bindings));
}
test('固定模式不调用发现或写回；自动模式仍调用',async()=>{
  let discovery=0, healed=0;
  const deps={cfg,fixedEndpoint,tokenHealAt:0,log(){},discoverSnowLumaConnection:async()=>{discovery++;return {ok:true}},
    applyHealedTokens:async()=>{healed++}};
  await handler('healTokenIfStale',deps)('close');
  assert.deepEqual([discovery,healed],[0,0]);
  assert.equal(await handler('applyHealedTokens',{cfg,fixedEndpoint})({}),false);
  assert.match(script,/if \(!fixedEndpoint\(cfg\)\) void syncTokenToFile\(\)/);
  await handler('healTokenIfStale',{...deps,cfg:{snowluma:{followDiscoveredEndpoint:true}}})('close');
  assert.deepEqual([discovery,healed],[1,1]);
});
test('实际快照写入路径：旧 ok 不覆盖五层，待核实不装作通过',()=>{
  let written;
  const deps={healthDetails:{},snowlumaHealthSnapshot:()=>({connected:true,good:false,silent:true}),cfg:{...cfg,agentPreset:'qq-chat'},
    currentMode:'chat',loginLayers:login,guardOff:false,guardLayer:makeLayers().contentGuard,dshReady:true,presetListKnown:true,
    dshPresetIds:['qq-chat'],assessWs,fixedEndpoint,assessPreset,isUnknown,isAcceptedOff,layer,HEALTH_FILE:'health.json',
    atomicWriteJson:(file,obj)=>{assert.equal(file,'health.json');written=obj},log:assert.fail};
  handler('writeHealth',deps)({ok:false});
  assert.equal(written.status,'ok');assert.deepEqual(written.layers,makeLayers());
  handler('writeHealth',{...deps,guardLayer:unknown('待确认')})({ok:true});assert.equal(written.status,'unconfirmed');
  handler('writeHealth',{...deps,guardOff:true})({ok:true});assert.equal(written.status,'ok','按配置关掉审核不应把整体判成 degraded');
  handler('writeHealth',{...deps,guardLayer:layer(false,'上游内容审核模块不可用')})({ok:true});assert.equal(written.status,'degraded','上游真的禁用审核仍算故障');
});
test('真实 watchdog 子进程：读取配置端点和快照，区分无账号、错账号及失效快照',async(t)=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'qq-health-test-'));
  t.after(async()=>{
    if(path.dirname(path.resolve(dir))!==path.resolve(os.tmpdir()) || !path.basename(dir).startsWith('qq-health-test-')) throw Error('unexpected temp path');
    await fs.rm(dir,{recursive:true,force:true});
  });
  await fs.mkdir(path.join(dir,'state'));
  const health=path.join(dir,'state','health.json');
  await fs.writeFile(health,JSON.stringify(snapshot()));
  const server=http.createServer((req,res)=>{
    if(req.method!=='POST'||req.url!=='/get_login_info'||req.headers.authorization!=='Bearer fixture'){
      res.writeHead(403);return res.end();
    }
    res.setHeader('content-type','application/json');res.end(JSON.stringify(reply));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const probe=async(expected)=>{
    await fs.writeFile(path.join(dir,'config.json'),JSON.stringify({ownerQQ:'20002',snowluma:{
      expectedUserId:expected,httpUrl:'http://127.0.0.1:'+server.address().port,accessToken:'fixture'}}));
    try {const {stdout}=await run(process.execPath,[path.join(assets,'scripts','watchdog-health.mjs'),dir]);return {code:0,stdout};}
    catch(e){return {code:e.code,stdout:e.stdout};}
  };
  assert.deepEqual(await probe('10001'),{code:0,stdout:''});
  const wrong=await probe('10002');assert.equal(wrong.code,1);assert.match(wrong.stdout,/FAIL account：/);
  assert.doesNotMatch(wrong.stdout,/10002|fixture|掉线/);
  const empty=await probe('');assert.equal(empty.code,0);assert.match(empty.stdout,/NOTE account：.*无法核对账号/);
  // Exercise the real shell reader and historic alert-mute behavior; never call systemd or email.
  const bash=process.env.BASH_BIN || (process.platform==='win32'
    ? path.join(process.env.ProgramFiles || 'C:/Program Files','Git','bin','bash.exe') : '/bin/bash');
  await fs.access(bash);
  for(const sub of ['src','scripts']) await fs.mkdir(path.join(dir,sub));
  for(const rel of ['watchdog.sh','src/connection-health.mjs','scripts/watchdog-health.mjs'])
    await fs.copyFile(path.join(assets,rel),path.join(dir,rel));
  await fs.writeFile(path.join(dir,'state','alert-mute'),'');
  await probe('10002');
  await run(bash,['-c','systemctl(){ return 0; }; export -f systemctl; exec bash ./watchdog.sh'],{
    cwd:dir,env:{...process.env,NODE_BIN:process.execPath.replaceAll('\\','/')},timeout:20000
  });
  const logs=await fs.readFile(path.join(dir,'state','watchdog.log'),'utf8');
  assert.match(logs,/异常：account：接口可用，但登录账号与配置不符/);
  assert.match(logs,/告警已静默/);
  assert.doesNotMatch(logs,/OneBot 无响应|机器人掉线|邮件已节流/);
  await fs.writeFile(health,'{}');
  assert.match((await probe('10001')).stdout,/快照缺失、无效或过期/);
});
