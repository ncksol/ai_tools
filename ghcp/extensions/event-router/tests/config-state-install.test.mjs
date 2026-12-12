import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {validate,requested,loadConfig,installedPaths} from '../lib/config.mjs';
import {stateStore} from '../lib/state.mjs';
import {fileURLToPath,pathToFileURL} from 'node:url';
const tmp=t=>{const d=fs.mkdtempSync(path.join(os.tmpdir(),'router-'));t.after(()=>fs.rmSync(d,{recursive:true,force:true}));return d;};
// Runs the real installer from a temporary package copy, so build inputs owned by other tasks can be synthetic stand-ins.
const pkg=fileURLToPath(new URL('../',import.meta.url));
async function installer(t,stubs){const d=tmp(t);
  for(const f of ['package.json','lib/config.mjs','scripts/install.mjs',...stubs]){const p=path.join(d,f);fs.mkdirSync(path.dirname(p),{recursive:true});
    if(stubs.includes(f))fs.writeFileSync(p,'export {};\n');else fs.copyFileSync(path.join(pkg,f),p);}
  return (await import(pathToFileURL(path.join(d,'scripts/install.mjs')).href)).install;}
test('pre-join config and per-adapter refusal',t=>{
  const d=tmp(t),id=randomUUID(),c={schemaVersion:1,adapters:{github:{accounts:[{label:'work',tokenEnv:'GH_TOKEN_Work_Account'}]}}};
  assert.equal(loadConfig(d,id).config,null);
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
  const install=await installer(t,['probe/extension.mjs','lib/sdk.mjs','lib/http.mjs','lib/delta.mjs','lib/guarded-sqlite.mjs']);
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
