import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import net from 'node:net';
import {randomUUID} from 'node:crypto';import {pathToFileURL} from 'node:url';import {once,EventEmitter} from 'node:events';
import {spawn,execFileSync} from 'node:child_process';
import {defaults} from '../lib/config.mjs';import {normalize} from '../lib/events.mjs';import {fault} from '../lib/poll.mjs';
import {parseLine,socketPath,ownedSocket,createAdapter,webhookKey} from '../adapters/unix-socket.mjs';import {startRuntime,adapterNames} from '../lib/runtime.mjs';
import {feedPoll,classify} from '../adapters/workiq-delta.mjs';import {bindSocket,closeSocket} from '../lib/socket.mjs';
function dir(t){const p=fs.mkdtempSync(path.join(os.tmpdir(),'er-'));t.after(()=>fs.rmSync(p,{recursive:true,force:true}));return p;}
test('short-path fallback, identity check, and pre-state scrub',t=>{
  const d=dir(t),id=randomUUID();assert.equal(socketPath('x'.repeat(120),id,null,d),path.join(d,'.copilot/event-router',id+'.sock'));
  const file=path.join(d,'file');fs.writeFileSync(file,'keep');assert.throws(()=>ownedSocket(file),/occupied/);
  fs.symlinkSync(file,file+'-link');assert.throws(()=>ownedSocket(file+'-link'),/occupied/);
  const secret='ghp_'+'a'.repeat(35),line=JSON.stringify({source:'webhook',eventKey:secret,summary:'Authorization: Bearer '+secret,ref:{job:secret},urgent:true});
  const e=parseLine(line,defaults,0);assert.ok(!JSON.stringify(e).includes(secret));assert.match(e.eventKey,/^webhook:h-[\da-f]{32}$/);assert.equal(e.urgent,false);
  assert.throws(()=>parseLine('{"source":"github"}',defaults,0));assert.throws(()=>parseLine('{',defaults,0));
});
test('webhook keys: UUID-keyed jobs stay distinct and stable; readable keys are kept',()=>{
  const key=k=>parseLine(JSON.stringify({source:'webhook',eventKey:k}),defaults,0).eventKey;
  const a='job-'+randomUUID(),b='job-'+randomUUID(),ka=key(a);
  assert.notEqual(ka,key(b));assert.equal(ka,key(a));assert.match(ka,/^webhook:h-[\da-f]{32}$/);assert.ok(!ka.includes(a.slice(4)));
  assert.equal(key('build-42:done'),'webhook:build-42:done');
  const digest=ka.slice('webhook:'.length);assert.notEqual(webhookKey(digest),digest);
  assert.notEqual(webhookKey('a  b'),webhookKey('a b'));assert.equal(webhookKey('a b'),'a b');
});
test('NDJSON spans chunks, multiple lines, rate limit, live socket not stolen',async t=>{
  const d=dir(t),config=structuredClone(defaults),p=path.join(d,'s');config.adapters.socket.path=p;config.adapters.socket.maxEventsPerMinute=2;
  const ctx={config,state:{},clock:Date.now,log(){},emit:()=>({accepted:1,duplicate:0,rejected:0}),deps:{files:d,sessionId:randomUUID(),home:d,checkpoint:async()=>{}}};
  const a=createAdapter(ctx);await a.start();t.after(()=>a.stop());assert.equal(fs.statSync(p).mode&0o777,0o600);
  assert.throws(()=>ownedSocket(p,process.getuid()+1),/occupied/);const other=createAdapter(ctx);await assert.rejects(other.start(),/socket-in-use/);
  const client=net.connect(p);t.after(()=>client.destroy());await once(client,'connect');
  const line=JSON.stringify({source:'webhook',eventKey:'test',summary:'quiet'});let s='';
  const replies=new Promise((ok,no)=>{client.on('error',no);client.on('data',b=>{s+=b;if(s.trimEnd().split('\n').length===3)ok(s.trimEnd().split('\n').map(JSON.parse));});});
  client.write(line.slice(0,4));client.write(line.slice(4)+'\n'+line+'\n'+line+'\n');
  assert.deepEqual((await replies).map(x=>x.ok),[true,true,false]);assert.equal(a.status().listening,true);
});
test('pre-join config determines requested variables; mismatch keeps tools but starts nothing',async t=>{
  const d=dir(t),id=randomUUID(),owner=path.join(d,id),files=path.join(owner,'files');fs.mkdirSync(files,{recursive:true});
  fs.writeFileSync(path.join(files,'router-config.json'),JSON.stringify({schemaVersion:1,adapters:{github:{accounts:[{label:'one',tokenEnv:'Token_Work'}]}}}),{mode:0o600});
  let definitions;const joined={sessionId:randomUUID(),workspacePath:owner};
  const join=async o=>{assert.deepEqual(o.requestedEnvironmentVariables,['Token_Work']);definitions=o.tools.definitions;return joined;};
  const run=await startRuntime({url:pathToFileURL(path.join(owner,'extensions/event-router/extension.mjs')),join,registry:{socket:()=>{throw Error('started');}},processRef:new EventEmitter()});
  assert.equal(run.status().state,'refused');assert.equal(JSON.parse(await definitions[0].handler({})).state,'refused');
  assert.equal(fs.existsSync(path.join(files,'router-state.json')),false);
});
test('shutdown stops handles once and synchronously checkpoints an open burst within 500 ms',async t=>{
  const d=dir(t),id=randomUUID(),owner=path.join(d,id),files=path.join(owner,'files');fs.mkdirSync(files,{recursive:true,mode:0o700});
  const blocks=Object.fromEntries(Object.keys(defaults.adapters).map(k=>[k,{enabled:k==='socket'}]));
  fs.writeFileSync(path.join(files,'router-config.json'),JSON.stringify({schemaVersion:1,watcherSessionId:id,adapters:blocks}),{mode:0o600});
  const listeners={},processRef=new EventEmitter();let stopped=0;
  const join=async()=>({sessionId:id,workspacePath:owner,on:(k,f)=>{listeners[k]=f;return ()=>delete listeners[k];},
    rpc:{metadata:{isProcessing:async()=>({processing:false}),activity:async()=>({hasActiveWork:false})}},log(){}});
  const socket=ctx=>({start(){ctx.emit({source:'webhook',kind:'trigger',eventKey:'webhook:pending',occurredAt:new Date().toISOString(),ref:{}});},
    stop(){stopped++;},status:()=>({name:'unix-socket',state:'ok'})});
  const r=await startRuntime({url:pathToFileURL(path.join(owner,'extensions/event-router/extension.mjs')),join,registry:{socket},processRef});
  const t0=performance.now();listeners['session.shutdown']();r.stop();assert.ok(performance.now()-t0<500);assert.equal(stopped,1);
  const s=JSON.parse(fs.readFileSync(path.join(files,'router-state.json')));assert.equal(s.pending[0].event.eventKey,'webhook:pending');
});
test('oversized unterminated line closes the connection without a trigger',async t=>{
  const d=dir(t),c=structuredClone(defaults);c.adapters.socket.path=path.join(d,'small');c.adapters.socket.maxLineBytes=16;let count=0;
  const a=createAdapter({config:c,log(){},clock:Date.now,emit(){count++;},deps:{files:d,home:d,sessionId:randomUUID()}});
  await a.start();t.after(()=>a.stop());const s=net.connect(c.adapters.socket.path);await once(s,'connect');const end=once(s,'close');s.write('x'.repeat(17));await end;assert.equal(count,0);
});
test('only replace a refused, owned stale socket',async t=>{
  const d=dir(t),p=path.join(d,'stale');
  const child=spawn(process.execPath,['--input-type=module','-e',
    "import net from 'node:net';net.createServer().listen(process.argv[1],()=>process.stderr.write('ready\\n'));",p],{stdio:['ignore','ignore','pipe']});
  t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();});await once(child.stderr,'data');
  const exit=once(child,'exit');child.kill('SIGKILL');await exit;assert.ok(ownedSocket(p));
  const c=structuredClone(defaults);c.adapters.socket.path=p;
  const a=createAdapter({config:c,log(){},clock:Date.now,emit:()=>({accepted:1,duplicate:0,rejected:0}),deps:{files:d,home:d,sessionId:randomUUID(),checkpoint:async()=>{}}});
  await a.start();t.after(()=>a.stop());assert.ok(a.status().listening);a.stop();assert.equal(fs.existsSync(p),false);
});
test('ref values under credential-like keys are withheld whole, whatever their shape',()=>{
  const keys=['Authorization','authorisation','token','X-Api-Key','apiKey','api_key','api-key','password','secret','cookie','credential','bearer','pwd','auth','privateKey'];
  const ref=k=>parseLine(JSON.stringify({source:'webhook',eventKey:'k',summary:'s',ref:{[k]:'Basic dTpw'}}),defaults,0).ref[k];
  for(const k of keys)assert.equal(ref(k),'[redacted]',k);
  assert.equal(parseLine(JSON.stringify({source:'webhook',eventKey:'k',ref:{pin:1,token:1234}}),defaults,0).ref.token,'[redacted]');
  assert.equal(ref('job'),'Basic dTpw');assert.equal(ref('author'),'Basic dTpw');
});
function socketAdapter(t,{checkpoint=async()=>{},per=60}={}){
  const d=dir(t),c=structuredClone(defaults);c.adapters.socket.path=path.join(d,'s');c.adapters.socket.maxEventsPerMinute=per;
  const a=createAdapter({config:c,log(){},clock:Date.now,emit:()=>({accepted:1,duplicate:0,rejected:0}),deps:{files:d,home:d,sessionId:randomUUID(),checkpoint}});
  t.after(()=>a.stop());return {a,p:c.adapters.socket.path};
}
test('a one-shot client that half-closes still gets its reply after a slow checkpoint',async t=>{
  const {a,p}=socketAdapter(t,{checkpoint:()=>new Promise(ok=>setTimeout(ok,100))});await a.start();
  const ask=async text=>{const c=net.connect(p);await once(c,'connect');let b='';c.on('data',x=>b+=x);const end=once(c,'end');c.end(text);await end;return b;};
  assert.deepEqual(JSON.parse(await ask(JSON.stringify({source:'webhook',eventKey:'one'})+'\n')),{ok:true,eventKey:'webhook:one'});
  assert.deepEqual(JSON.parse(await ask(JSON.stringify({source:'webhook',eventKey:'two'}))),{ok:false,error:'unterminated-line'});
  const both=(await ask(JSON.stringify({source:'webhook',eventKey:'three'})+'\n{}')).trimEnd().split('\n').map(JSON.parse);
  assert.deepEqual(both,[{ok:true,eventKey:'webhook:three'},{ok:false,error:'unterminated-line'}]);assert.equal(a.status().emitted,2);
});
test('a writer that does not read stalls its own input instead of growing the reply queue',async t=>{
  const {a,p}=socketAdapter(t,{per:1});await a.start();const n=20000;
  const c=net.connect(p);t.after(()=>c.destroy());await once(c,'connect');c.write('{}\n'.repeat(n));
  await new Promise(ok=>setTimeout(ok,300));const stalled=a.status().rejected;assert.ok(stalled>0&&stalled<n/2,`processed ${stalled}`);
  let lines=0;await new Promise(ok=>c.on('data',b=>{for(const x of b)if(x===10)lines++;if(lines===n)ok();}));
  assert.equal(a.status().rejected,n);
});
test('the shared bind refuses an open fallback folder and a path outside files',async t=>{
  const d=fs.realpathSync(fs.mkdtempSync('/tmp/er-')),files=path.join(d,'files'),id=randomUUID();t.after(()=>fs.rmSync(d,{recursive:true,force:true}));fs.mkdirSync(files,{mode:0o700});
  const fallback=path.join(d,'.copilot/event-router');fs.mkdirSync(fallback,{recursive:true});fs.chmodSync(fallback,0o755);
  await assert.rejects(bindSocket({path:path.join(fallback,id+'.sock'),files,home:d}),e=>e.tag==='unsafe-socket-parent');
  fs.chmodSync(fallback,0o700);const ok=await bindSocket({path:path.join(fallback,id+'.sock'),files,home:d});
  assert.equal(fs.statSync(path.join(fallback,id+'.sock')).mode&0o777,0o600);assert.equal(closeSocket(ok.server,path.join(fallback,id+'.sock'),ok.identity),null);
  await assert.rejects(bindSocket({path:path.join(d,'out.sock'),files,home:d,custom:path.join(d,'out.sock')}),e=>e.tag==='socket-outside-files');
  const p=path.join(files,'s'),b=await bindSocket({path:p,files,home:d});fs.unlinkSync(p);fs.writeFileSync(p,'not ours');
  assert.equal(closeSocket(b.server,p,b.identity),'socket-path-occupied');assert.equal(fs.readFileSync(p,'utf8'),'not ours');
});

test('a failed chmod after listen closes the owned listener and removes the socket, so a retry binds',async t=>{
  const d=fs.realpathSync(fs.mkdtempSync('/tmp/er-')),files=path.join(d,'files'),p=path.join(files,'s');t.after(()=>fs.rmSync(d,{recursive:true,force:true}));
  fs.mkdirSync(files,{mode:0o700});
  const m=t.mock.method(fs,'chmodSync',()=>{throw Object.assign(Error('EPERM'),{code:'EPERM'});});
  await assert.rejects(bindSocket({path:p,files,home:d}),e=>e.code==='EPERM');m.mock.restore();
  assert.equal(fs.lstatSync(p,{throwIfNoEntry:false}),undefined);
  const b=await bindSocket({path:p,files,home:d});assert.equal(fs.statSync(p).mode&0o777,0o600);assert.equal(closeSocket(b.server,p,b.identity),null);
});

// WorkIQ calendar feed, shaped on the Probe P5 contract: call_function with a Graph-relative functionUrl.
const wFeed={name:'calendar',toolName:'call_function',scope:'calendar',route:'/me/calendarView/delta',arguments:{},deltaLinkArg:'functionUrl',nextLinkArg:'functionUrl'};
const G='https://graph.microsoft.com/v1.0/me/calendarView/delta',page=x=>({content:[{type:'text',text:JSON.stringify(x)}]});
const today={day:'2026-12-14',windowDays:7},cursor=link=>({watermarks:{workiqDelta:{calendar:{deltaLink:link,...today}}}});
const idleMeta={isProcessing:async()=>({processing:false}),activity:async()=>({abortable:false,hasActiveWork:false,needsCompute:false})};
function calendar({replies=[],state={watermarks:{}},now=Date.parse('2026-12-14T10:00:00Z'),deps={},feed=wFeed,tools=['call_function'],status='connected',mcp:over={}}={}){
  const calls=[],events=[],s={},ops=[];
  const mcp={list:async()=>{ops.push('list');return {servers:[{name:'workiq',status}]};},
    listTools:async()=>{ops.push('listTools');return {tools:tools.map(name=>({name}))};},
    callTool:async o=>{ops.push('callTool');calls.push(o);const r=replies.shift();if(r instanceof Error)throw r;return typeof r==='function'?r(o):r;},...over};
  const run=feedPoll({config:{adapters:{workiqDelta:{serverName:'workiq',pollSec:240,feeds:[feed]}}},state,clock:()=>now,deps:{mcp,metadata:idleMeta,...deps}},feed);
  return {calls,events,state,s,ops,go:()=>run((xs,advance)=>{events.push(...xs);advance(state.watermarks);},s),urls:()=>calls.map(c=>c.arguments.functionUrl)};
}
test('WorkIQ calendar seeds a rolling window, then resumes with relative links through empty pages',async()=>{
  const f=calendar({replies:[page({value:[{id:'a',changeKey:'x'}],'@odata.deltaLink':G+'?$deltatoken=d1'}),
    {structuredContent:{result:{body:JSON.stringify({value:[],'@odata.nextLink':G+'?$skiptoken=p2'})}}},
    page({value:[{id:'one',changeKey:'ck1',lastModifiedDateTime:'2026-12-14T09:59:00Z'},{id:'gone','@removed':{reason:'deleted'}}],'@odata.deltaLink':G+'?$deltatoken=d2'})]});
  await f.go();assert.equal(f.events.length,0);assert.equal(f.s.seeded,true);assert.equal(f.s.scope,'calendar');
  const seed=new URL(f.urls()[0],'https://graph.microsoft.com');assert.equal(seed.pathname,'/me/calendarView/delta');
  assert.equal(seed.searchParams.get('startDateTime'),'2026-12-13T00:00:00.000Z');assert.equal(seed.searchParams.get('endDateTime'),'2026-12-21T00:00:00.000Z');
  assert.deepEqual(f.calls[0],{serverName:'workiq',toolName:'call_function',arguments:{functionUrl:f.urls()[0]}});
  assert.deepEqual(f.state.watermarks.workiqDelta.calendar,{deltaLink:G+'?$deltatoken=d1',...today});
  await f.go();assert.deepEqual(f.urls().slice(1),['/me/calendarView/delta?$deltatoken=d1','/me/calendarView/delta?$skiptoken=p2']);
  assert.deepEqual(f.events[0],{source:'m365-delta',kind:'delta',eventKey:'m365-delta:calendar:one:ck1',occurredAt:'2026-12-14T09:59:00Z',
    occurrenceObserved:true,ref:{feed:'calendar',itemId:'one'}});
  assert.match(f.events[1].eventKey,/^m365-delta:calendar:gone:removed:[\da-f]{16}$/);assert.equal(f.events[1].occurrenceObserved,false);
  for(const e of f.events)assert.equal(normalize(e,defaults,0).eventKey,e.eventKey);
  assert.equal(f.state.watermarks.workiqDelta.calendar.deltaLink,G+'?$deltatoken=d2');
});
test('WorkIQ calendar keeps its cursor on a foreign link or a failed round',async()=>{
  const state=cursor(G+'?$deltatoken=d1');
  const f=calendar({state,replies:[page({value:[{id:'x',changeKey:'1'}],'@odata.nextLink':'https://graph.microsoft.com/v1.0/me/messages/delta?$skiptoken=m'}),
    new Error('socket hang up'),{isError:true,content:[{type:'text',text:'Graph returned 503'}]},page({value:[]})]});
  await assert.rejects(f.go(),e=>e.tag==='unverified-delta-cursor'&&!e.permanent);
  await assert.rejects(f.go(),e=>e.tag==='mcp-call-failed'&&!e.permanent);
  await assert.rejects(f.go(),e=>e.tag==='mcp-error'&&!e.permanent);
  await assert.rejects(f.go(),e=>e.tag==='invalid-delta-cursor'&&!e.permanent);
  assert.equal(f.events.length,0);assert.equal(state.watermarks.workiqDelta.calendar.deltaLink,G+'?$deltatoken=d1');
});
test('WorkIQ calendar reseeds on a new day and after an expired delta token',async()=>{
  const state={watermarks:{workiqDelta:{calendar:{deltaLink:G+'?$deltatoken=old',day:'2026-12-13',windowDays:7}}}};
  const f=calendar({state,replies:[page({value:[{id:'a',changeKey:'1'}],'@odata.deltaLink':G+'?$deltatoken=new'}),
    {isError:true,content:[{type:'text',text:'410 Gone: resyncRequired'}]},page({value:[],'@odata.deltaLink':G+'?$deltatoken=again'})]});
  await f.go();assert.ok(f.urls()[0].startsWith('/me/calendarView/delta?startDateTime='));assert.equal(f.events.length,0);
  assert.deepEqual(state.watermarks.workiqDelta.calendar,{deltaLink:G+'?$deltatoken=new',...today});
  await assert.rejects(f.go(),e=>e.tag==='delta-expired'&&!e.permanent);assert.equal(f.urls()[1],'/me/calendarView/delta?$deltatoken=new');
  assert.equal(state.watermarks.workiqDelta.calendar,undefined);
  await f.go();assert.ok(f.urls()[2].startsWith('/me/calendarView/delta?startDateTime='));assert.equal(f.events.length,0);
  assert.equal(state.watermarks.workiqDelta.calendar.deltaLink,G+'?$deltatoken=again');
});
test('WorkIQ treats a numeric 410 error status as an expired cursor, never one inside Graph items',async()=>{
  const state=cursor(G+'?$deltatoken=old');
  const f=calendar({state,replies:[{isError:true,content:[{type:'text',text:JSON.stringify({error:{status:410,message:'Gone'}})}]},
    page({value:[],'@odata.deltaLink':G+'?$deltatoken=fresh'})]});
  await assert.rejects(f.go(),e=>e.tag==='delta-expired'&&!e.permanent);assert.equal(f.urls()[0],'/me/calendarView/delta?$deltatoken=old');
  assert.equal(state.watermarks.workiqDelta.calendar,undefined);
  await f.go();assert.ok(f.urls()[1].startsWith('/me/calendarView/delta?startDateTime='));
  assert.equal(state.watermarks.workiqDelta.calendar.deltaLink,G+'?$deltatoken=fresh');
  await assert.rejects(calendar({replies:[{isError:true,content:[],structuredContent:{error:{code:'syncStateNotFound',statusCode:410}}}]}).go(),e=>e.tag==='delta-expired');
  assert.equal(classify(Object.assign(Error('x'),{status:410}),'callTool').tag,'delta-expired');
  assert.equal(classify(Object.assign(Error('x'),{status:410}),'listTools').tag,'mcp-discovery-failed');
  const items=cursor(G+'?$deltatoken=keep');
  await assert.rejects(calendar({state:items,replies:[{isError:true,content:[],structuredContent:{value:[{id:'a',status:410,importance:410}]}}]}).go(),e=>e.tag==='mcp-error');
  assert.equal(items.watermarks.workiqDelta.calendar.deltaLink,G+'?$deltatoken=keep');
});
test('WorkIQ calendar disables itself on a permission error, a 30 s timeout or shutdown',async()=>{
  await assert.rejects(calendar({replies:[{isError:true,content:[{type:'text',text:'Access denied by policy: approval required'}]}]}).go(),
    e=>e.tag==='needs-permission'&&e.permanent===true);
  await assert.rejects(calendar({replies:[new Error('User denied permission')]}).go(),e=>e.tag==='needs-permission'&&e.permanent===true);
  const timers={setTimeout:(fn,ms)=>setTimeout(fn,ms===30000?1:ms),clearTimeout};
  await assert.rejects(calendar({replies:[()=>new Promise(()=>{})],deps:{timers}}).go(),e=>e.tag==='needs-permission'&&e.permanent===true);
  const ac=new AbortController();
  await assert.rejects(calendar({replies:[()=>{queueMicrotask(()=>ac.abort());return new Promise(()=>{});}],deps:{signal:ac.signal}}).go(),
    e=>e.tag==='stopped'&&e.permanent===true);
});
test('WorkIQ calendar admits only a connected server with the proven tool, and waits for idle',async()=>{
  await assert.rejects(calendar({tools:['other']}).go(),e=>e.tag==='unproven-tool'&&e.permanent);
  await assert.rejects(calendar({status:'failed'}).go(),e=>e.tag==='mcp-server-unavailable'&&!e.permanent);
  await assert.rejects(calendar({feed:{...wFeed,scope:'mail-folder'}}).go(),e=>e.tag==='unsupported-feed'&&e.permanent);
  await assert.rejects(calendar({feed:{...wFeed,nextLinkArg:'other'}}).go(),e=>e.tag==='unproven-feed'&&e.permanent);
  await assert.rejects(calendar({feed:{...wFeed,windowDays:30}}).go(),e=>e.tag==='calendar-arguments'&&e.permanent);
  await assert.rejects(calendar({feed:{...wFeed,name:'Calendar'}}).go(),e=>e.tag==='invalid-feed'&&e.permanent);
  const busy=calendar({deps:{metadata:{isProcessing:async()=>({processing:true}),activity:async()=>({})}}});
  assert.equal(await busy.go(),30000);assert.equal(busy.calls.length,0);assert.equal(busy.s.lastSkip,'busy');
});
test('WorkIQ calendar hashes long Outlook ids in keys but keeps a resolvable ref.itemId',async()=>{
  const long='AAMk'+'x'.repeat(150)+'A-_=',odd='AAMk x',huge='AAMk'+'y'.repeat(600),f=calendar({state:cursor(G+'?$deltatoken=d1'),
    replies:[page({value:[{id:long,lastModifiedDateTime:'2026-12-14T09:00:00Z'},{id:odd,changeKey:'1'},{id:huge,changeKey:'2'}],'@odata.deltaLink':G+'?$deltatoken=d2'})]});
  await f.go();const [e,o,h]=f.events;assert.match(e.eventKey,/^m365-delta:calendar:h-[\da-f]{32}:2026-12-14T09:00:00Z$/);
  assert.equal(e.ref.itemId,long);assert.equal(normalize(e,defaults,0).ref.itemId,long);
  for(const x of [o,h]){assert.match(x.ref.itemId,/^h-[\da-f]{32}$/);assert.equal(x.ref.itemId,x.eventKey.split(':')[2]);}
  assert.equal(normalize({source:'webhook',kind:'trigger',eventKey:'webhook:x',occurredAt:e.occurredAt,ref:{itemId:long}},defaults,0).ref.itemId.length,128);
});
test('WorkIQ admits only the exact P5 feed shape, before any MCP or metadata call',async()=>{
  let meta=0;const metadata={isProcessing:async()=>{meta++;return {processing:false};},activity:async()=>{meta++;return {hasActiveWork:false,needsCompute:false};}};
  for(const bad of [{toolName:'get_events'},{deltaLinkArg:'url'},{nextLinkArg:'url'},{route:'/me/messages/delta'},{route:'/me/calendarView/delta/'},
    {route:null},{arguments:{top:5}},{arguments:{functionUrl:'/me/events'}},{arguments:null},{arguments:[]}]){
    const f=calendar({feed:{...wFeed,...bad},deps:{metadata}});
    await assert.rejects(f.go(),e=>e.tag==='unproven-feed'&&e.permanent===true,JSON.stringify(bad));assert.deepEqual(f.ops,[]);
  }
  assert.equal(meta,0);
});
test('WorkIQ: one timeout and permission rule for list, listTools and callTool',async()=>{
  const perm=e=>e.tag==='needs-permission'&&e.permanent===true,never=()=>new Promise(()=>{});
  const timers={setTimeout:(fn,ms)=>setTimeout(fn,ms===30000?1:ms),clearTimeout};
  await assert.rejects(calendar({mcp:{listTools:async()=>{throw Error('Tool access requires user consent');}}}).go(),perm);
  await assert.rejects(calendar({mcp:{listTools:never},deps:{timers}}).go(),perm);
  await assert.rejects(calendar({mcp:{list:never},deps:{timers}}).go(),perm);
  await assert.rejects(calendar({mcp:{list:async()=>{throw Object.assign(Error('MCP error'),{code:-32001});}}}).go(),perm);
  await assert.rejects(calendar({replies:[new Error('MCP error -32001: Request timed out')]}).go(),perm);
  await assert.rejects(calendar({replies:[{isError:true,content:[{type:'text',text:'The operation timed out'}]}]}).go(),perm);
  await assert.rejects(calendar({mcp:{list:async()=>{throw Error('read ECONNRESET');}}}).go(),e=>e.tag==='mcp-discovery-failed'&&!e.permanent);
  await assert.rejects(calendar({mcp:{listTools:async()=>{throw Error('socket hang up');}}}).go(),e=>e.tag==='mcp-discovery-failed'&&!e.permanent);
  for(const op of ['list','listTools','callTool'])for(const e of [Object.assign(Error('x'),{code:'ETIMEDOUT'}),Error('Request timed out'),Error('approval required')])
    assert.ok(perm(classify(e,op)),op+': '+e.message);
  assert.equal(classify(Error('410 Gone: resyncRequired'),'callTool').tag,'delta-expired');assert.equal(classify(Error('read ECONNRESET'),'callTool').tag,'mcp-call-failed');
});
test('WorkIQ requires affirmative idle before discovery and before every page; busy mid-round keeps the cursor',async()=>{
  for(const activity of [async()=>({hasActiveWork:false}),async()=>({hasActiveWork:false,needsCompute:'no'}),async()=>{throw Error('rpc');}]){
    const f=calendar({deps:{metadata:{...idleMeta,activity}}});assert.equal(await f.go(),30000);assert.deepEqual(f.ops,[]);assert.equal(f.s.lastSkip,'idle-unknown');
  }
  await assert.rejects(calendar({deps:{metadata:{isProcessing:idleMeta.isProcessing}}}).go(),e=>e.tag==='metadata-unavailable'&&e.permanent);
  let n=0;const metadata={...idleMeta,isProcessing:async()=>({processing:++n>3})},state=cursor(G+'?$deltatoken=d1');
  const p1=page({value:[{id:'a',changeKey:'1'}],'@odata.nextLink':G+'?$skiptoken=p2'});
  const f=calendar({state,deps:{metadata},replies:[p1,p1,page({value:[],'@odata.deltaLink':G+'?$deltatoken=d2'})]});
  assert.equal(await f.go(),30000);assert.equal(f.s.lastSkip,'busy');assert.deepEqual(f.ops,['list','listTools','callTool']);
  assert.equal(f.events.length,0);assert.equal(state.watermarks.workiqDelta.calendar.deltaLink,G+'?$deltatoken=d1');
  n=-10;await f.go();assert.equal(f.s.lastSkip,null);assert.equal(f.urls()[1],'/me/calendarView/delta?$deltatoken=d1');
  assert.equal(f.events.length,1);assert.equal(state.watermarks.workiqDelta.calendar.deltaLink,G+'?$deltatoken=d2');
});
test('WorkIQ rechecks idle between mcp.list and mcp.listTools; deferred discovery runs again next round',async()=>{
  let n=0;const metadata={...idleMeta,isProcessing:async()=>({processing:++n===2})};
  const f=calendar({deps:{metadata},replies:[page({value:[],'@odata.deltaLink':G+'?$deltatoken=d1'})]});
  assert.equal(await f.go(),30000);assert.deepEqual(f.ops,['list']);assert.equal(f.s.lastSkip,'busy');
  await f.go();assert.deepEqual(f.ops,['list','list','listTools','callTool']);assert.equal(f.s.lastSkip,null);
});
test('WorkIQ treats HTTP 401/403 and error-only structuredContent as permanent needs-permission, never reading items',async()=>{
  const perm=e=>e.tag==='needs-permission'&&e.permanent===true;
  for(const r of [{isError:true,content:[],structuredContent:{error:{code:'ErrorAccessDenied',message:'Access is denied.'}}},
    {isError:true,content:[],structuredContent:{result:{response:{status:403,body:'{"error":{"code":"Forbidden"}}'}}}},
    {isError:true,content:[],structuredContent:{error:{innerError:{code:'RequestTimeout'}}}},
    {result:{isError:true,content:[],structuredContent:{statusCode:401}}},
    {isError:true,content:[{type:'text',text:'HTTP 403 Forbidden'}]},
    {isError:true,content:[{type:'text',text:JSON.stringify({error:{status:'403'}})}]}])
    await assert.rejects(calendar({replies:[r]}).go(),perm,JSON.stringify(r));
  // Retryable: a server error, and an error reply whose only 403/denied text sits in Graph items.
  for(const r of [{isError:true,content:[],structuredContent:{error:{code:'ServiceUnavailable',status:503}}},
    {isError:true,content:[],structuredContent:{value:[{id:'a',subject:'HTTP 403 access denied, timed out'}]}},
    {isError:true,content:[{type:'text',text:JSON.stringify({value:[{id:'a',subject:'Forbidden: permission'}]})}]}])
    await assert.rejects(calendar({replies:[r]}).go(),e=>e.tag==='mcp-error'&&!e.permanent,JSON.stringify(r));
  const f=calendar({state:cursor(G+'?$deltatoken=d1'),replies:[page({value:[{id:'a',changeKey:'1',subject:'Access denied 403 timed out'}],'@odata.deltaLink':G+'?$deltatoken=d2'})]});
  await f.go();assert.equal(f.events.length,1);assert.ok(!JSON.stringify(f.events).includes('denied'));
  assert.equal(f.state.watermarks.workiqDelta.calendar.deltaLink,G+'?$deltatoken=d2');
  for(const op of ['list','listTools','callTool']){
    for(const e of [Object.assign(Error('x'),{status:403}),Object.assign(Error('x'),{statusCode:401}),Object.assign(Error('x'),{code:403}),
      Object.assign(Error('x'),{code:'401'}),Object.assign(Error('x'),{response:{status:403}}),Error('HTTP 403'),Error('HTTP/1.1 401'),
      Object.assign(Error('x'),{data:{error:{code:'Forbidden'}}})])
      assert.ok(perm(classify(e,op)),op+': '+e.message+' '+JSON.stringify(e));
    for(const e of [Object.assign(Error('x'),{status:500}),Object.assign(Error('Service unavailable'),{statusCode:503})])assert.ok(!classify(e,op).permanent,op);
  }
  await assert.rejects(calendar({mcp:{listTools:async()=>{throw Object.assign(Error('x'),{status:403});}}}).go(),perm);
});
test('WorkIQ keeps its cursor on an off-route terminal deltaLink or an item without an id',async()=>{
  const state=cursor(G+'?$deltatoken=d1');
  const f=calendar({state,replies:[page({value:[{id:'a',changeKey:'1'}],'@odata.deltaLink':'https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=m'}),
    page({value:[{id:'a',changeKey:'1'},{changeKey:'2'}],'@odata.deltaLink':G+'?$deltatoken=d2'}),page({value:[{id:''}],'@odata.deltaLink':G+'?$deltatoken=d3'})]});
  await assert.rejects(f.go(),e=>e.tag==='unverified-delta-cursor'&&!e.permanent);
  await assert.rejects(f.go(),e=>e.tag==='invalid-delta-item'&&!e.permanent);
  await assert.rejects(f.go(),e=>e.tag==='invalid-delta-item'&&!e.permanent);
  assert.equal(f.events.length,0);assert.equal(state.watermarks.workiqDelta.calendar.deltaLink,G+'?$deltatoken=d1');
});

test('extension registry wires all six adapters; runtime starts enabled ones and reports the rest',async t=>{
  const ext=await import('../extension.mjs'),d=dir(t),id=randomUUID();
  const files_={usernoted:'usernoted',copilotDataDb:'copilot-data-db',github:'github-notifications',ado:'ado-prs',workiqDelta:'workiq-delta',socket:'unix-socket'};
  assert.deepEqual(adapterNames,files_);assert.deepEqual(Object.keys(ext.registry).sort(),Object.keys(files_).sort());
  for(const [k,f] of Object.entries(files_))assert.equal(ext.registry[k],(await import(`../adapters/${f}.mjs`)).createAdapter,k);
  assert.equal(ext.installedRoot(pathToFileURL(path.join(d,'session-state',id,'extensions/event-router/extension.mjs'))),true);
  assert.equal(ext.installedRoot(pathToFileURL(path.join(d,'session-state','not-a-session','extensions/event-router/extension.mjs'))),false);
  assert.equal(ext.installedRoot(new URL('../extension.mjs',import.meta.url)),false);
  const owner=path.join(d,id),files=path.join(owner,'files');fs.mkdirSync(files,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(files,'router-config.json'),JSON.stringify({schemaVersion:1,watcherSessionId:id,adapters:{
    workiqDelta:{enabled:true,serverName:'workiq',pollSec:240,feeds:[wFeed]}}}),{mode:0o600});
  const started=[],stopped=[],ctxs={},killed=[],mcp={},metadata={isProcessing:async()=>({processing:false}),activity:async()=>({hasActiveWork:false})};
  const fake=(k,start=()=>{})=>ctx=>{ctxs[k]=ctx;return {start(){started.push(k);return start();},stop(){stopped.push(k);},status:()=>({name:adapterNames[k],state:'ok'})};};
  let first=true;const registry={usernoted:ctx=>{if(first){first=false;throw fault('boom');}return fake('usernoted')(ctx);},
    copilotDataDb:fake('copilotDataDb',()=>Promise.reject(fault('later'))),ado:fake('ado'),workiqDelta:fake('workiqDelta'),socket:fake('socket')};
  let opts;const join=async o=>{opts=o;return {sessionId:id,workspacePath:owner,on:()=>()=>{},rpc:{metadata,mcp},log(){},send:async()=>{}};};
  const processRef=Object.assign(new EventEmitter(),{pid:4242,kill(pid,sig){killed.push([pid,sig]);}});
  const r=await startRuntime({url:pathToFileURL(path.join(owner,'extensions/event-router/extension.mjs')),join,registry,processRef});t.after(()=>r.stop());
  await new Promise(ok=>setImmediate(ok));
  assert.deepEqual(opts.tools.definitions.map(x=>x.name),['event_router_status','event_router_flush']);
  const byName=Object.fromEntries(JSON.parse(opts.tools.definitions[0].handler({})).adapters.map(a=>[a.name,a]));
  assert.deepEqual(Object.keys(byName),Object.values(adapterNames));
  assert.deepEqual(byName['usernoted'],{name:'usernoted',state:'error',lastError:'boom'});
  assert.deepEqual(byName['copilot-data-db'],{name:'copilot-data-db',state:'error',lastError:'later'});
  assert.deepEqual(byName['github-notifications'],{name:'github-notifications',state:'error',lastError:'not-built'});
  assert.deepEqual(byName['ado-prs'],{name:'ado-prs',state:'disabled',lastError:null});
  assert.equal(byName['workiq-delta'].state,'ok');assert.equal(byName['unix-socket'].state,'ok');
  assert.deepEqual(started,['copilotDataDb','workiqDelta','socket']);assert.deepEqual(stopped,['copilotDataDb']);
  const w=ctxs.workiqDelta.deps;assert.equal(w.mcp,mcp);assert.equal(w.metadata,metadata);assert.equal(w.sessionId,id);assert.equal(w.files,files);
  assert.equal(typeof w.checkpoint,'function');assert.ok(w.signal instanceof AbortSignal);
  processRef.emit('SIGTERM');assert.deepEqual(stopped,['copilotDataDb','socket','workiqDelta']);assert.deepEqual(killed,[[4242,'SIGTERM']]);
  assert.equal(w.signal.aborted,true);assert.ok(fs.existsSync(path.join(files,'router-state.json')));
  const bare=new EventEmitter(),id2=randomUUID(),owner2=path.join(d,id2),files2=path.join(owner2,'files');fs.mkdirSync(files2,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(files2,'router-config.json'),JSON.stringify({schemaVersion:1,watcherSessionId:id2}),{mode:0o600});
  await startRuntime({url:pathToFileURL(path.join(owner2,'extensions/event-router/extension.mjs')),registry:{socket:fake('socket')},processRef:bare,
    join:async()=>({sessionId:id2,workspacePath:owner2,on:()=>()=>{},rpc:{metadata},log(){}})});
  assert.doesNotThrow(()=>bare.emit('SIGTERM'));assert.equal(stopped.at(-1),'socket');
});

test('the socket status always has path and listening, also when the adapter is off, refused, not built or failing',async t=>{
  const d=dir(t),metadata={isProcessing:async()=>({processing:false}),activity:async()=>({hasActiveWork:false,needsCompute:false})},runs=[];
  async function run(adapters,registry){const id=randomUUID(),owner=path.join(d,id),files=path.join(owner,'files');fs.mkdirSync(files,{recursive:true,mode:0o700});
    fs.writeFileSync(path.join(files,'router-config.json'),JSON.stringify({schemaVersion:1,watcherSessionId:id,adapters}),{mode:0o600});
    const r=await startRuntime({url:pathToFileURL(path.join(owner,'extensions/event-router/extension.mjs')),registry,processRef:new EventEmitter(),
      join:async()=>({sessionId:id,workspacePath:owner,on:()=>()=>{},rpc:{metadata},log(){}})});runs.push(r);
    await new Promise(ok=>setImmediate(ok));return {socket:r.status().socket,auto:socketPath(files,id,null,os.homedir())};}
  try{
  const off=await run({socket:{enabled:false}},{});assert.deepEqual(off.socket,{name:'unix-socket',state:'disabled',lastError:null,path:null,listening:false});
  const bad=await run({socket:{enabled:true,path:null,maxLineBytes:0,maxEventsPerMinute:60}},{});
  assert.deepEqual(bad.socket,{name:'unix-socket',state:'error',lastError:bad.socket.lastError,path:null,listening:false});assert.ok(bad.socket.lastError);
  const missing=await run({},{});assert.deepEqual(missing.socket,{name:'unix-socket',state:'error',lastError:'not-built',path:missing.auto,listening:false});
  const failing=await run({},{socket:()=>({start:()=>Promise.reject(fault('socket-in-use')),stop(){},status:()=>({name:'unix-socket',state:'ok'})})});
  assert.deepEqual(failing.socket,{name:'unix-socket',state:'error',lastError:'socket-in-use',path:failing.auto,listening:false});
  const seeding=await run({},{socket:()=>({start(){},stop(){},status:()=>null})});
  assert.deepEqual(seeding.socket,{name:'unix-socket',state:'seeding',path:seeding.auto,listening:false});
  }finally{for(const r of runs)r.stop();}
});

const sdkStub=`import {EventEmitter} from 'node:events';
export async function joinSession(o){
  const ev=new EventEmitter(),link='https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=seed';
  const session={sessionId:process.env.ER_SESSION,workspacePath:process.env.ER_OWNER,on(t,f){ev.on(t,f);return()=>ev.off(t,f);},
    rpc:{metadata:{isProcessing:async()=>({processing:false}),activity:async()=>({abortable:false,hasActiveWork:false,needsCompute:false})},
      mcp:{list:async()=>({servers:[{name:'workiq',status:'connected'}]}),listTools:async()=>({tools:[{name:'call_function'}]}),
        callTool:async a=>{globalThis.__er.calls.push(a.arguments.functionUrl);return {content:[{type:'text',text:JSON.stringify({value:[],'@odata.deltaLink':link})}]};}}},
    send:async()=>{},log:async()=>{}};
  globalThis.__er={opts:o,calls:[]};return session;
}
`;
const childScript=`import net from 'node:net';import fs from 'node:fs';import {randomUUID} from 'node:crypto';
const [ext,out]=process.argv.slice(2),sleep=ms=>new Promise(r=>setTimeout(r,ms));
await import(ext);
const er=globalThis.__er,defs=er.opts.tools.definitions,status=()=>JSON.parse(defs.find(d=>d.name==='event_router_status').handler({}));
let s=status();
for(let i=0;i<400&&!(s.socket?.listening&&s.adapters.find(a=>a.name==='workiq-delta')?.state==='ok');i++){await sleep(25);s=status();}
const reply=await new Promise((ok,no)=>{const c=net.connect(s.socket.path,()=>c.write(JSON.stringify({source:'webhook',eventKey:'job-'+randomUUID(),summary:'job finished'})+'\\n'));
  let b='';c.on('data',d=>{b+=d;if(b.includes('\\n')){c.end();ok(JSON.parse(b));}});c.on('error',no);});
fs.writeFileSync(out,JSON.stringify({requested:er.opts.requestedEnvironmentVariables,tools:defs.map(d=>d.name),status:status(),reply,calls:er.calls,termAt:Date.now()}));
process.kill(process.pid,'SIGTERM');
await sleep(5000);fs.writeFileSync(out+'.survived','1');
`;
test('installed package: real installer, SDK fallback, every adapter wired, socket served, clean SIGTERM exit',async t=>{
  const {install}=await import('../scripts/install.mjs');
  const root=fs.realpathSync(fs.mkdtempSync('/tmp/er-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const id=randomUUID(),owner=path.join(root,'session-state',id),files=path.join(owner,'files');fs.mkdirSync(owner,{recursive:true,mode:0o700});
  const input=path.join(root,'input.json');
  fs.writeFileSync(input,JSON.stringify({schemaVersion:1,watcherSessionId:id,excludedSessionIds:[id,randomUUID()],adapters:{
    usernoted:{dbPath:path.join(root,'absent-usernoted.db')},copilotDataDb:{dbPath:path.join(root,'absent-data.db')},
    github:{accounts:[{label:'primary',tokenEnv:'ER_TEST_TOKEN'}]},workiqDelta:{enabled:true,serverName:'workiq',pollSec:240,feeds:[wFeed]}}}),{mode:0o600});
  const report=install({home:root,session:id,config:input});
  assert.equal(report.manifest.build,'router');assert.equal(report.config,'copy');
  for(const f of ['extension.mjs','lib/runtime.mjs','lib/sdk.mjs','lib/delta.mjs','adapters/workiq-delta.mjs','adapters/unix-socket.mjs'])assert.ok(report.manifest.files[f],f);
  const sdk=path.join(root,'node_modules/@github/copilot-sdk');fs.mkdirSync(sdk,{recursive:true});
  fs.writeFileSync(path.join(sdk,'package.json'),JSON.stringify({name:'@github/copilot-sdk',type:'module',exports:{'./extension':'./extension.mjs'}}));
  fs.writeFileSync(path.join(sdk,'extension.mjs'),sdkStub);
  fs.mkdirSync(path.join(root,'bin'));for(const cli of ['gh','az'])fs.writeFileSync(path.join(root,'bin',cli),'#!/bin/sh\nexit 1\n',{mode:0o755});
  const script=path.join(root,'child.mjs'),out=path.join(root,'result.json');fs.writeFileSync(script,childScript);
  const ext=pathToFileURL(path.join(owner,'extensions/event-router/extension.mjs')).href;
  const child=spawn(process.execPath,[script,ext,out],{cwd:root,stdio:['ignore','pipe','pipe'],
    env:{HOME:root,PATH:`${path.join(root,'bin')}:/usr/bin:/bin`,ER_SESSION:id,ER_OWNER:owner}});
  let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
  const guard=setTimeout(()=>child.kill('SIGKILL'),30000);const [code,signal]=await once(child,'exit');const exitAt=Date.now();clearTimeout(guard);
  assert.ok(fs.existsSync(out),stderr);const r=JSON.parse(fs.readFileSync(out,'utf8'));
  assert.equal(signal,'SIGTERM',stderr);assert.equal(code,null);assert.ok(exitAt-r.termAt<500,`exit took ${exitAt-r.termAt} ms`);
  assert.equal(fs.existsSync(out+'.survived'),false);assert.equal(stdout,'');
  assert.deepEqual(r.requested,['ER_TEST_TOKEN']);assert.deepEqual(r.tools,['event_router_status','event_router_flush']);
  assert.equal(r.status.state,'dry-run');assert.equal(r.status.sessionId,id);assert.equal(r.status.install.build,'router');
  assert.deepEqual(r.status.adapters.map(a=>a.name),Object.values(adapterNames));
  const by=Object.fromEntries(r.status.adapters.map(a=>[a.name,a]));
  assert.equal(by['workiq-delta'].state,'ok');assert.equal(by['unix-socket'].state,'ok');assert.equal(by['ado-prs'].state,'disabled');
  const sock=socketPath(files,id,null,root);assert.equal(r.status.socket.path,sock);
  assert.match(r.reply.eventKey,/^webhook:h-[\da-f]{32}$/);assert.equal(r.reply.ok,true);
  assert.equal(r.calls.length,1);assert.ok(r.calls[0].startsWith('/me/calendarView/delta?startDateTime='));
  const stateFile=path.join(files,'router-state.json');assert.equal(fs.statSync(stateFile).mode&0o777,0o600);
  const saved=JSON.parse(fs.readFileSync(stateFile,'utf8'));assert.ok(saved.dedupe.keys.includes(r.reply.eventKey));
  assert.equal(saved.watermarks.workiqDelta.calendar.deltaLink,'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=seed');
  assert.equal(fs.existsSync(sock),false);assert.match(stderr,/unix-socket: listening on/);
  const id2=randomUUID(),owner2=path.join(root,'session-state',id2);fs.mkdirSync(owner2,{mode:0o700});
  const probe=install({home:root,session:id2,probe:true});assert.equal(probe.manifest.build,'probe');
  const live=path.join(owner2,'extensions/event-router');
  assert.deepEqual(fs.readdirSync(live,{recursive:true}).filter(f=>f.endsWith('.mjs')).sort(),
    ['extension.mjs','lib/delta.mjs','lib/guarded-sqlite.mjs','lib/http.mjs','lib/poll.mjs','lib/sdk.mjs','lib/socket.mjs']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(live,'install-manifest.json'),'utf8')).build,'probe');
  for(const f of ['extension.mjs','lib/delta.mjs','lib/sdk.mjs','lib/socket.mjs'])execFileSync(process.execPath,['--check',path.join(live,f)]);
});
