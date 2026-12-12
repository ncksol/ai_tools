import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {validate,requested,loadConfig,installedPaths} from '../lib/config.mjs';
import {stateStore,emptyState} from '../lib/state.mjs';
import {normalize} from '../lib/events.mjs';
import {fileURLToPath,pathToFileURL} from 'node:url';
const tmp=t=>{const d=fs.mkdtempSync(path.join(os.tmpdir(),'router-'));t.after(()=>fs.rmSync(d,{recursive:true,force:true}));return d;};
// Runs the real installer from a temporary package copy, so build inputs owned by other tasks can be synthetic stand-ins.
const pkg=fileURLToPath(new URL('../',import.meta.url));
async function installer(t,stubs,d=tmp(t)){
  for(const f of ['package.json','lib/config.mjs','scripts/install.mjs',...stubs]){const p=path.join(d,f);fs.mkdirSync(path.dirname(p),{recursive:true});
    if(stubs.includes(f))fs.writeFileSync(p,'export {};\n');else fs.copyFileSync(path.join(pkg,f),p);}
  return (await import(pathToFileURL(path.join(d,'scripts/install.mjs')).href)).install;}
test('pre-join config and per-adapter refusal',t=>{
  const d=tmp(t),id=randomUUID(),c={schemaVersion:1,adapters:{github:{accounts:[{label:'work',tokenEnv:'GH_TOKEN_Work_Account'}]}}};
  assert.equal(loadConfig(d,id).config,null);assert.deepEqual(requested(validate({schemaVersion:1},id).config),[]);
  const p=installedPaths(pathToFileURL(path.join(d,id,'extensions/event-router/extension.mjs')));
  assert.equal(p.id,id);assert.equal(p.files,path.join(d,id,'files'));
  const v=validate({...c,extraKey:true},id);assert.deepEqual(requested(v.config),['GH_TOKEN_Work_Account']);
  assert.equal(v.config.dryRun,true);assert.ok(v.warnings.length);assert.equal(validate({schemaVersion:2},id).config,null);
  for(const name of ['9token','GH-TOKEN','A=B','T X']){
    c.adapters.github.accounts[0].tokenEnv=name;assert.ok(validate(c,id).errors.github);
  }
  assert.equal(validate({...c,dryRun:false},id).errors.copilotDataDb,'exclusions-required');
  assert.ok(!validate({...c,dryRun:false,excludedSessionIds:[id,randomUUID()]},id).errors.copilotDataDb);
  assert.equal(validate({schemaVersion:1,delivery:{source:'default'}},id).config,null);
  assert.equal(validate({schemaVersion:1,delivery:{source:'default',userAcceptedDefaultSource:true}},id).config.delivery.source,'default');
});
test('state survives failed rename and corrupt state starts empty',t=>{
  const d=tmp(t),s=stateStore(d,2000);s.state.dedupe.keys.push('outlook:a');s.sync();
  const f=path.join(d,'router-state.json');assert.equal(fs.statSync(f).mode&0o777,0o600);
  const bad=stateStore(d,2000,()=>{throw Error('before-rename');});bad.state.dedupe.keys=[];
  assert.throws(bad.sync,/before-rename/);assert.deepEqual(stateStore(d,2000).state.dedupe.keys,['outlook:a']);
  fs.writeFileSync(f,'{');assert.deepEqual(stateStore(d,2000).state.dedupe.keys,[]);
  assert.ok(fs.readdirSync(d).some(x=>x.startsWith('router-state.json.corrupt-')));
});
test('probe installer preserves private files and recovers interrupted swaps',async t=>{
  const install=await installer(t,['probe/extension.mjs','lib/sdk.mjs','lib/http.mjs','lib/delta.mjs','lib/guarded-sqlite.mjs','lib/socket.mjs','lib/poll.mjs']);
  const home=tmp(t),id=randomUUID(),owner=path.join(home,'session-state',id),opts={home,session:id,probe:true};
  assert.throws(()=>install(opts));fs.mkdirSync(path.join(owner,'files'),{recursive:true});
  const ext=path.join(owner,'extensions'),live=path.join(ext,'event-router'),config=path.join(owner,'files/router-config.json');
  install({...opts,dryRun:true});assert.equal(fs.existsSync(ext),false);
  const local=path.join(home,'input.json');fs.writeFileSync(local,'{"schemaVersion":1}');install({...opts,config:local});
  const state=path.join(owner,'files/router-state.json');fs.writeFileSync(state,'private');fs.writeFileSync(config,'private');
  assert.throws(()=>install(opts,{beforeSwap(){throw Error('swap');}}),/swap/);assert.ok(fs.existsSync(live));
  fs.renameSync(live,path.join(ext,'.event-router.backup-99'));fs.mkdirSync(path.join(ext,'.event-router.staging-99'));
  install({...opts,config:local});assert.deepEqual(fs.readdirSync(ext),['event-router']);
  assert.equal(fs.readFileSync(config,'utf8'),'private');assert.equal(fs.readFileSync(state,'utf8'),'private');
  assert.equal(JSON.parse(fs.readFileSync(path.join(live,'install-manifest.json'))).build,'probe');
});
test('router build packs only the entry point, lib and adapters',async t=>{
  const install=await installer(t,['extension.mjs','adapters/usernoted.mjs','tests/x.test.mjs']);
  const home=tmp(t),id=randomUUID(),live=path.join(home,'session-state',id,'extensions/event-router');fs.mkdirSync(path.join(home,'session-state',id),{recursive:true});
  const r=install({home,session:id});assert.equal(r.config,'unconfigured');assert.equal(r.manifest.build,'router');
  assert.deepEqual(Object.keys(r.manifest.files).sort(),['adapters/usernoted.mjs','extension.mjs','lib/config.mjs']);
  assert.deepEqual(fs.readdirSync(live).sort(),['adapters','extension.mjs','install-manifest.json','lib']);
});
test('UUID identities are canonical and WorkIQ feed names are unique',t=>{
  const id=randomUUID(),other=randomUUID(),live={schemaVersion:1,dryRun:false};
  assert.equal(validate({...live,excludedSessionIds:[id.toUpperCase(),id]},id).errors.copilotDataDb,'exclusions-required');
  const v=validate({...live,watcherSessionId:id.toUpperCase(),excludedSessionIds:[id.toUpperCase(),other.toUpperCase()]},id);
  assert.equal(v.errors.copilotDataDb,undefined);assert.equal(v.config.watcherSessionId,id);assert.deepEqual(v.config.excludedSessionIds,[id,other]);
  const f={name:'calendar',toolName:'call_function',scope:'calendar',route:'/me/calendarView/delta',arguments:{},deltaLinkArg:'functionUrl',nextLinkArg:'functionUrl'},
    w=feeds=>({schemaVersion:1,adapters:{workiqDelta:{enabled:true,serverName:'workiq',feeds}}});
  for(const ok of [f,{...f,windowDays:1},{...f,windowDays:14},{...f,name:'cal-2'}])assert.equal(validate(w([ok]),id).errors.workiqDelta,undefined);
  assert.equal(validate(w([f,{...f,windowDays:7}]),id).errors.workiqDelta,'delta-config');
  // Anything Probe P5 did not prove is refused up front.
  for(const bad of [{name:'Calendar'},{name:'constructor'},{name:'x'.repeat(33)},{toolName:'other'},{scope:'mail-folder'},{route:'/me/messages/delta'},
    {deltaLinkArg:'url'},{nextLinkArg:'next'},{arguments:{scope:'calendar'}},{arguments:null},{windowDays:0},{windowDays:15},{windowDays:1.5},{startArg:'start'}])
    assert.equal(validate(w([{...f,...bad}]),id).errors.workiqDelta,'delta-config',JSON.stringify(bad));
});
test('state with fields the router could misread is quarantined before scheduling',t=>{
  const d=tmp(t),f=path.join(d,'router-state.json'),c=validate({schemaVersion:1},randomUUID()).config;
  const good=emptyState(2000);good.wakes.recent=[new Date().toISOString()];good.counters.isolationDropped=1;
  good.pending=[{event:normalize({source:'outlook',kind:'notification',eventKey:'outlook:1',occurredAt:new Date().toISOString(),ref:{recId:1}},c,Date.now()),
    stage:'send-failed',attempts:1,retryAt:Date.now(),batchId:'b',dispatching:false,heldOffHours:false}];
  fs.writeFileSync(f,JSON.stringify(good));assert.equal(stateStore(d,2000).state.pending.length,1);
  const bad=[s=>{s.pending[0].retryAt='x';},s=>{s.pending[0].retryAt=undefined;},s=>{delete s.pending[0].event.detectedAt;},s=>{s.pending[0].event.ref=null;},
    s=>{s.pending[0].batchId=7;},s=>{s.wakes.recent=['never'];},s=>{s.counters.pendingDropped='1';},s=>{delete s.counters.pendingDropped;},
    s=>{s.pending[0].event.source='out\nlook';s.pending[0].event.eventKey='out\nlook:1';}];
  for(const corrupt of bad){const v=structuredClone(good);corrupt(v);fs.writeFileSync(f,JSON.stringify(v));
    assert.deepEqual(stateStore(d,2000).state.pending,[]);assert.equal(fs.existsSync(f),false);}
  assert.equal(fs.readdirSync(d).filter(x=>x.startsWith('router-state.json.corrupt-')).length>=1,true);
});
test('config is staged before the code swap, and a failed publication restores the previous pair',async t=>{
  const install=await installer(t,['extension.mjs','adapters/usernoted.mjs']);
  const home=tmp(t),id=randomUUID(),owner=path.join(home,'session-state',id),ext=path.join(owner,'extensions'),live=path.join(ext,'event-router');
  const cfg=path.join(owner,'files/router-config.json'),local=path.join(home,'input.json'),marker=path.join(live,'old-build');fs.mkdirSync(owner,{recursive:true});
  fs.writeFileSync(local,'{"schemaVersion":1}');
  assert.throws(()=>install({home,session:id,config:local},{beforeConfig(){throw Error('publish');}}),/publish/);
  assert.deepEqual(fs.readdirSync(ext),[]);assert.equal(fs.existsSync(cfg),false);
  install({home,session:id,config:local});fs.writeFileSync(marker,'');const old=fs.readFileSync(cfg,'utf8');
  const opts={home,session:id,config:path.join(home,'missing.json'),replaceConfig:true};
  assert.throws(()=>install(opts),{code:'ENOENT'});assert.ok(fs.existsSync(marker));
  fs.writeFileSync(local,'{"schemaVersion":2}');assert.throws(()=>install({...opts,config:local}),/invalid-config/);assert.ok(fs.existsSync(marker));
  const body='{"schemaVersion":1,"dryRun":false,"adapters":{"copilotDataDb":{"enabled":false}}}';fs.writeFileSync(local,body);
  assert.throws(()=>install({...opts,config:local},{beforeConfig(){throw Error('publish');}}),/publish/);
  assert.ok(fs.existsSync(marker));assert.deepEqual(fs.readdirSync(ext),['event-router']);assert.equal(fs.readFileSync(cfg,'utf8'),old);
  assert.equal(fs.readdirSync(path.dirname(cfg)).some(n=>n.includes('.new-')),false);
  install({...opts,config:local});assert.equal(fs.existsSync(marker),false);assert.equal(fs.readFileSync(cfg,'utf8'),body);
});
test('a missing live build is restored from its backup before the new payload is read',async t=>{
  const src=tmp(t),install=await installer(t,['extension.mjs','adapters/usernoted.mjs'],src);
  const home=tmp(t),id=randomUUID(),ext=path.join(home,'session-state',id,'extensions'),live=path.join(ext,'event-router');
  fs.mkdirSync(path.join(home,'session-state',id),{recursive:true});install({home,session:id});fs.writeFileSync(path.join(live,'old-build'),'');
  const stub=path.join(src,'adapters/usernoted.mjs');fs.renameSync(live,path.join(ext,'.event-router.backup-77'));fs.chmodSync(stub,0o000);
  assert.throws(()=>install({home,session:id}),{code:'EACCES'});
  assert.deepEqual(fs.readdirSync(ext),['event-router']);assert.ok(fs.existsSync(path.join(live,'old-build')));
  fs.chmodSync(stub,0o644);fs.renameSync(live,path.join(ext,'.event-router.backup-78'));
  assert.throws(()=>install({home,session:id,config:path.join(home,'missing.json')}),{code:'ENOENT'});
  assert.deepEqual(fs.readdirSync(ext),['event-router']);assert.ok(fs.existsSync(path.join(live,'old-build')));
  const cfg=path.join(home,'session-state',id,'files/router-config.json');fs.mkdirSync(path.dirname(cfg),{recursive:true});
  fs.writeFileSync(cfg,'{"schemaVersion":1}',{mode:0o644});fs.chmodSync(cfg,0o644);fs.renameSync(live,path.join(ext,'.event-router.backup-79'));
  assert.throws(()=>install({home,session:id}),/unsafe-config/);
  assert.deepEqual(fs.readdirSync(ext),['event-router']);assert.ok(fs.existsSync(path.join(live,'old-build')));
});
test('a --config with any adapter error is refused before the swap; warnings and errors are reported',async t=>{
  const install=await installer(t,['extension.mjs','adapters/usernoted.mjs']);
  const home=tmp(t),id=randomUUID(),owner=path.join(home,'session-state',id),ext=path.join(owner,'extensions'),live=path.join(ext,'event-router');
  const cfg=path.join(owner,'files/router-config.json'),local=path.join(home,'input.json');fs.mkdirSync(owner,{recursive:true});
  const broken={schemaVersion:1,adapters:{github:{accounts:[{label:'Bad Label'}]},ado:{enabled:true}}};fs.writeFileSync(local,JSON.stringify(broken));
  for(const dryRun of [true,false])
    assert.throws(()=>install({home,session:id,config:local,dryRun}),{message:'invalid-config:adapters:github=account-label,ado=ado-config'});
  assert.deepEqual(fs.readdirSync(ext),[]);assert.equal(fs.existsSync(cfg),false);
  fs.writeFileSync(local,'{"schemaVersion":1,"extra":true}');const r=install({home,session:id,config:local});
  assert.deepEqual(r.validation,{errors:{},warnings:['unknown:config.extra']});fs.writeFileSync(path.join(live,'old-build'),'');const old=fs.readFileSync(cfg,'utf8');
  fs.writeFileSync(local,JSON.stringify(broken));
  assert.throws(()=>install({home,session:id,config:local,replaceConfig:true}),/invalid-config:adapters:github=account-label/);
  assert.ok(fs.existsSync(path.join(live,'old-build')));assert.deepEqual(fs.readdirSync(ext),['event-router']);assert.equal(fs.readFileSync(cfg,'utf8'),old);
});
