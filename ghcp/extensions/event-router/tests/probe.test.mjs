import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {deltaRound,graphPage,graphRoute,affirmativeIdle,sendIdle} from '../lib/delta.mjs';
import {privateDir,readPrivate,writePrivate,appendPrivate,errorClass,feedCheck,idleCheck} from '../probe/extension.mjs';
test('delta commits only a terminal cursor; even empty pages must be drained',async()=>{
  const seen=[];
  const read=async a=>{seen.push(a);
    return seen.length===1?{value:[],'@odata.nextLink':'p2'}:{value:[{id:'one'}],'@odata.deltaLink':'d2'};};
  assert.deepEqual(await deltaRound(read,{folder:'inbox'},'d1','delta','page'),{items:[{id:'one'}],link:'d2',pages:2});
  assert.deepEqual(seen,[{folder:'inbox',delta:'d1'},{folder:'inbox',page:'p2'}]);
  await assert.rejects(deltaRound(async()=>({value:[]}),{},null,'d','p'),/cursor/);
  await assert.rejects(deltaRound(async()=>({value:[],'@odata.nextLink':'x','@odata.deltaLink':'y'}),{},null,'d','p'),/cursor/);
  await assert.rejects(deltaRound(async()=>({value:[],'@odata.nextLink':'same'}),{},null,'d','p'),/cursor/);
  let n=0;await assert.rejects(deltaRound(async()=>({value:[],'@odata.nextLink':'p'+n++}),{},null,'d','p',{maxPages:3}),/page-cap/);
  await assert.rejects(deltaRound(async()=>({items:[]}),{},null,'d','p'),/invalid-delta-page/);
  for(const bad of [{},{id:''},{id:7},null,'x'])await assert.rejects(deltaRound(async()=>({value:[bad],'@odata.deltaLink':'d'}),{},null,'d','p'),/invalid-delta-item/);
});
test('with a route, the terminal deltaLink and every nextLink must stay on it',async()=>{
  const route='/me/calendarView/delta',G='https://graph.microsoft.com/v1.0'+route,o={route};
  await assert.rejects(deltaRound(async()=>({value:[],'@odata.deltaLink':'https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=x'}),{},null,'d','p',o),/unverified-delta-cursor/);
  await assert.rejects(deltaRound(async()=>({value:[],'@odata.nextLink':'/me/events?$skiptoken=x'}),{},null,'d','p',o),/unverified-delta-cursor/);
  assert.equal((await deltaRound(async()=>({value:[],'@odata.deltaLink':G+'?$deltatoken=x'}),{},null,'d','p',o)).link,G+'?$deltatoken=x');
});
test('affirmative idle needs all three answers present and false',()=>{
  assert.equal(affirmativeIdle({processing:false},{hasActiveWork:false,needsCompute:false}),true);
  for(const [p,a] of [[{processing:false},{hasActiveWork:false}],[{processing:true},{hasActiveWork:false,needsCompute:false}],
    [{},{hasActiveWork:false,needsCompute:false}],[{processing:false},{hasActiveWork:false,needsCompute:true}],[null,null],[{processing:'false'},{hasActiveWork:0,needsCompute:false}]])
    assert.equal(affirmativeIdle(p,a),false,JSON.stringify([p,a]));
});
test('P4 delivery uses the router send rule: needsCompute, or hasActiveWork when needsCompute is omitted',async()=>{
  for(const a of [{abortable:false,hasActiveWork:false},{hasActiveWork:true,needsCompute:false},{hasActiveWork:false,needsCompute:null}])
    assert.equal(sendIdle({processing:false},a),true,JSON.stringify(a));
  for(const [p,a] of [[{processing:false},{hasActiveWork:true}],[{processing:false},{hasActiveWork:false,needsCompute:true}],[{processing:true},{hasActiveWork:false}],
    [{processing:false},{}],[{processing:false},{hasActiveWork:'false'}],[{},{hasActiveWork:false}],[null,null]])
    assert.equal(sendIdle(p,a),false,JSON.stringify([p,a]));
  const omitted=async()=>[{processing:false},{abortable:false,hasActiveWork:false}];
  await idleCheck(omitted,sendIdle);await assert.rejects(idleCheck(omitted,affirmativeIdle),/not-idle/);
  await assert.rejects(idleCheck(async()=>[{processing:false},{hasActiveWork:true}],sendIdle),/not-idle/);
});
function tmp(t){const d=fs.mkdtempSync(path.join(os.tmpdir(),'erp-'));t.after(()=>fs.rmSync(d,{recursive:true,force:true}));return d;}
test('probe I/O never follows a symlink and keeps its files private',t=>{
  const d=tmp(t),victim=path.join(d,'victim');fs.writeFileSync(victim,'keep',{mode:0o600});
  const files=path.join(d,'files');privateDir(files);assert.equal(fs.statSync(files).mode&0o777,0o700);
  fs.symlinkSync(files,path.join(d,'link'));assert.throws(()=>privateDir(path.join(d,'link')),/unsafe-probe-dir/);
  fs.mkdirSync(path.join(d,'open'),{mode:0o777});fs.chmodSync(path.join(d,'open'),0o777);assert.throws(()=>privateDir(path.join(d,'open')),/unsafe-probe-dir/);
  const input=path.join(files,'in.json');assert.equal(readPrivate(input),null);
  fs.symlinkSync(victim,input);assert.throws(()=>readPrivate(input),/unsafe-probe-input/);fs.unlinkSync(input);
  fs.writeFileSync(input,'{}',{mode:0o644});fs.chmodSync(input,0o644);assert.throws(()=>readPrivate(input),/unsafe-probe-input/);
  fs.chmodSync(input,0o600);assert.equal(readPrivate(input),'{}');
  const out=path.join(files,'out.json');fs.symlinkSync(victim,out);fs.symlinkSync(victim,out+'.new');writePrivate(out,'result');
  assert.equal(fs.readFileSync(victim,'utf8'),'keep');assert.equal(fs.lstatSync(out).isFile(),true);assert.equal(fs.statSync(out).mode&0o777,0o600);
  assert.equal(fs.readFileSync(out,'utf8'),'result');assert.equal(fs.existsSync(out+'.new'),false);
  const log=path.join(files,'term.log');fs.symlinkSync(victim,log);assert.throws(()=>appendPrivate(log));assert.equal(fs.readFileSync(victim,'utf8'),'keep');
  fs.unlinkSync(log);const fd=appendPrivate(log);fs.writeSync(fd,'1\n');fs.closeSync(fd);assert.equal(fs.statSync(log).mode&0o777,0o600);
});
test('probe evidence keeps a stable error class, never the RPC message text',()=>{
  assert.equal(errorClass(Object.assign(Error('raw text with details'),{code:-32001})),'-32001');
  assert.equal(errorClass(Object.assign(Error('x'),{code:'E LOOP/../'})),'ELOOP..');
  assert.equal(errorClass(Error('not-approved')),'not-approved');
  assert.equal(errorClass(Error('Access denied for user someone at tenant')),'Error');
  assert.equal(errorClass(new TypeError('Cannot read properties of undefined')),'TypeError');
  assert.equal(errorClass('plain string'),'Error');
});
test('probe feed check: approval must be exactly true, and idle is checked before every page',async()=>{
  const route='/me/calendarView/delta',G='https://graph.microsoft.com/v1.0'+route;
  const f={name:'calendar',toolName:'call_function',route,arguments:{functionUrl:route+'?startDateTime=a&endDateTime=b'},deltaLinkArg:'functionUrl',nextLinkArg:'functionUrl'};
  const pages=[{value:[],'@odata.nextLink':G+'?$skiptoken=p2'},{value:[],'@odata.deltaLink':G+'?$deltatoken=d1'},{value:[],'@odata.deltaLink':G+'?$deltatoken=d2'}];
  const run=(feed,idle=async()=>{})=>{const log=[];let i=0;
    return {log,done:feedCheck(feed,{serverName:'workiq',delta:{deltaRound,graphPage,graphRoute},
      idle:async()=>{log.push('idle');return idle(++i);},callTool:async a=>{log.push(a.arguments.functionUrl);return {structuredContent:pages[log.filter(x=>x!=='idle').length-1]};}})};};
  for(const v of ['false','true',1,{},undefined]){const r=run({...f,operatorConfirmedReadOnly:v});await assert.rejects(r.done,/not-approved/);assert.deepEqual(r.log,[]);}
  const ok=run({...f,operatorConfirmedReadOnly:true});assert.deepEqual(await ok.done,{seedPages:2,resumePages:1});
  assert.deepEqual(ok.log,['idle',f.arguments.functionUrl,'idle',route+'?$skiptoken=p2','idle',route+'?$deltatoken=d1']);
  const busy=run({...f,operatorConfirmedReadOnly:true},async i=>{if(i===3)throw Error('not-idle');});
  await assert.rejects(busy.done,/not-idle/);assert.equal(busy.log.filter(x=>x!=='idle').length,2);
});
test('probe feed check never dispatches a page call once the 30 s budget is spent',async()=>{
  const route='/me/calendarView/delta';let t=0,calls=0;
  const f={name:'calendar',toolName:'call_function',route,arguments:{functionUrl:route+'?startDateTime=a&endDateTime=b'},deltaLinkArg:'functionUrl',nextLinkArg:'functionUrl',operatorConfirmedReadOnly:true};
  await assert.rejects(feedCheck(f,{serverName:'workiq',delta:{deltaRound,graphPage,graphRoute},now:()=>t,
    idle:async()=>{t=30000;},callTool:async()=>{calls++;return {structuredContent:{value:[],'@odata.deltaLink':'https://graph.microsoft.com/v1.0'+route+'?$deltatoken=d'}};}}),/timeout/);
  assert.equal(calls,0);
});
test('graph pages are found inside the WorkIQ envelopes the probe saw',()=>{
  const page={value:[{id:'a'}],'@odata.deltaLink':'d'};
  assert.deepEqual(graphPage({structuredContent:page}),page);
  assert.deepEqual(graphPage({content:[{type:'text',text:JSON.stringify({result:{body:JSON.stringify(page)}})}]}),page);
  assert.deepEqual(graphPage({result:{content:[{type:'text',text:JSON.stringify([{data:page}])}]}}),page);
  assert.throws(()=>graphPage({isError:true,content:[]}),/mcp-error/);
  assert.throws(()=>graphPage({content:[{type:'text',text:'not json'}]}),/not-a-graph-page/);
});
test('continuation links stay on the seeded Graph route',()=>{
  const route='/me/calendarView/delta';
  assert.equal(graphRoute('https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=t',route),'/me/calendarView/delta?$deltatoken=t');
  assert.equal(graphRoute('/me/calendarView/delta?$skiptoken=s',route),'/me/calendarView/delta?$skiptoken=s');
  for(const bad of ['https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=t','https://example.test/me/calendarView/delta?x=1',
    '/me/calendarView/delta','/me/calendarView/delta?a=1#frag',''])assert.throws(()=>graphRoute(bad,route),/cursor/);
});
