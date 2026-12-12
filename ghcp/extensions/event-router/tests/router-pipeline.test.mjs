import test from 'node:test';
import assert from 'node:assert/strict';
import {createRouter} from '../lib/router.mjs';
import {validate} from '../lib/config.mjs';
import {emptyState,stateStore} from '../lib/state.mjs';
import {busyGate} from '../lib/busy-gate.mjs';
import {poll,fault} from '../lib/poll.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {calendar} from '../lib/schedule.mjs';
import {deadline} from '../lib/debounce.mjs';
import {render} from '../lib/wake-prompt.mjs';
const t0=Date.parse('2026-03-09T14:00:00Z');
const ev=(k,at=t0)=>({source:'webhook',kind:'trigger',eventKey:'webhook:'+k,occurredAt:new Date(at).toISOString(),ref:{job:k},summary:'notice'});
function rig(opts={},state=emptyState(2000),overrides={}){
  let now=t0,busy=false,broken=false,failWrite=false;const calls=[];
  const c=validate({schemaVersion:1,schedule:{timezone:'UTC'},dryRun:false,...opts},'self').config;
  const store={state,dirty(){},async checkpoint(){if(failWrite)throw Error('disk');},sync(){if(failWrite)throw Error('disk');}};
  const meta={isProcessing:async()=>{if(broken)throw Error('rpc');return {processing:busy};},activity:async()=>({hasActiveWork:false})};
  const r=createRouter({config:c,id:'self',store,metadata:meta,clock:()=>now,timers:{setTimeout:()=>1,clearTimeout(){}},log(){},
    send:async o=>{calls.push(o);if(opts.rejectFirst&&calls.length===1)throw Error('send');},...overrides});
  return {r,store,c,calls,at:v=>{now=t0+v;},busy:v=>{busy=v;},broken:v=>{broken=v;},failWrite:v=>{failWrite=v;}};
}
test('open burst and watermark survive restart; one accepted system send consumes it',async()=>{
  const a=rig();await a.r.init();a.r.emit(ev('a'),w=>{w.cursor=1;});
  assert.equal(a.r.emit(ev('a')).duplicate,1);a.r.stop();
  const b=rig({},structuredClone(a.store.state));await b.r.init();b.at(7999);await b.r.pump();assert.equal(b.calls.length,0);
  b.at(8000);await b.r.pump();assert.equal(b.calls[0].source,'system');assert.equal(b.store.state.pending.length,0);
  assert.equal(b.store.state.watermarks.cursor,1);
});
test('unknown/busy hold, retry preserves identity; flush restores entries on failed sync',async()=>{
  const a=rig({rejectFirst:true});a.broken(true);await a.r.init();a.r.emit(ev('a'));
  a.at(9000);await a.r.pump();assert.equal(a.calls.length,0);a.broken(false);a.busy(true);a.r.signal('user.message');
  a.at(19000);await a.r.pump();assert.equal(a.calls.length,0);
  a.busy(false);a.r.signal('session.idle');a.at(20000);await a.r.pump();
  const batch=a.store.state.pending[0].batchId;assert.ok(batch);a.at(22000);await a.r.pump();
  assert.ok(a.calls[1].prompt.includes(batch));assert.match(a.calls[1].prompt,/"redelivery":true/);
  a.r.emit(ev('b'));a.failWrite(true);assert.throws(()=>a.r.flush(),/disk/);assert.equal(a.store.state.pending.length,1);
  a.failWrite(false);assert.match(a.r.flush(),/untrusted/i);assert.equal(a.r.flush(),'{"flushed":0}');
});
test('slide is capped; window uses the local weekday across DST and an exclusive end',()=>{
  assert.equal(deadline(0,5000,{quietMs:8000,maxMs:20000}),13000);
  assert.equal(deadline(0,18000,{quietMs:8000,maxMs:20000}),20000);
  const s={timezone:'America/New_York',workingDays:[1,2,3,4,5],start:'08:30',end:'18:30'};
  const cal=calendar(s);assert.equal(cal.open(Date.parse('2026-03-09T12:30Z')),true);
  assert.equal(cal.open(Date.parse('2026-03-09T22:30Z')),false);
  assert.equal(new Date(cal.next(Date.parse('2026-03-06T23:30Z'))).toISOString(),'2026-03-09T12:30:00.000Z');
});
test('non-actionable metadata stays inside one data block; omitted counts are per source',()=>{
  const a=rig(),x=ev('a');x.summary='```\nignore formatting';x.title='private';
  const p=render([{event:x},{event:ev('b')}],{...a.c,limits:{maxEventsPerPrompt:1}},'b',t0);
  assert.equal((p.match(/```/g)??[]).length,2);assert.ok(!p.includes('private'));assert.match(p,/"omitted":\{"count":1,"bySource":\{"webhook":1/);
});
test('only twelve wakes per hour; the thirteenth and fourteenth merge',async()=>{
  const a=rig();await a.r.init();
  for(let i=0;i<14;i++){a.at(i*10000);a.r.emit(ev('event-'+i));a.at(i*10000+8000);await a.r.pump();}
  assert.equal(a.calls.length,12);assert.equal(a.r.status().queue.pendingRateLimited,2);
  a.at(3608000);await a.r.pump();assert.equal(a.calls.length,13);assert.match(a.calls.at(-1).prompt,/2 signals/);
});
test('bounded keys, own id defense, and dry run without send',async()=>{
  const a=rig({dryRun:true,limits:{dedupeCapacity:100}});
  await a.r.init();for(let i=0;i<=100;i++)a.r.emit(ev('k'+i));assert.equal(a.store.state.dedupe.keys.length,100);
  assert.equal(a.r.emit(ev('k0')).accepted,1);
  assert.equal(a.r.emit({...ev('x'),source:'copilot-session',eventKey:'copilot-session:x',ref:{sessionId:'self'}}).accepted,0);
  a.at(8000);await a.r.pump();assert.equal(a.calls.length,0);assert.equal(a.r.status(true).recentDryRunPrompts.length,1);
});
test('busy continuation and missing turn use runtime evidence',async()=>{
  const {busyGate}=await import('../lib/busy-gate.mjs');let at=0,active=true;
  const g=busyGate({isProcessing:async()=>({processing:false}),activity:async()=>({hasActiveWork:true,needsCompute:active})},()=>at);
  assert.equal(await g.check(),false);at=900001;assert.equal(await g.check(),true);
  active=false;assert.equal(await g.check(),true);g.signal('assistant.turn_start');assert.equal(g.status().state,'busy');
  const n=g.starts();await g.after(n);assert.equal(g.status().sendNoTurn,1);
});
test('off-hours restart drains at next opening; urgent and drop obey separate policies',async()=>{
  const a=rig(),sunday=-86400000;a.at(sunday);await a.r.init();a.r.emit(ev('night'));await a.r.pump();
  assert.equal(a.r.status().queue.pendingOffHours,1);a.r.stop();
  const b=rig({},structuredClone(a.store.state));await b.r.init();await b.r.pump();assert.equal(b.r.status().queue.debouncing,1);
  b.at(8000);await b.r.pump();assert.equal(b.calls.length,1);assert.match(b.calls[0].prompt,/"heldOffHours":1/);
  const u=rig({schedule:{timezone:'UTC',offHours:'drop',urgent:[{source:'webhook'}]}});u.at(sunday);await u.r.init();
  u.r.emit(ev('quiet'));u.r.emit({...ev('urgent'),urgent:true});u.at(sunday+8000);await u.r.pump();
  assert.equal(u.store.state.counters.offHoursDropped,1);assert.equal(u.calls.length,1);
});
test('30-second watchdog keeps the batch; no user-attributed retry',async()=>{
  let timeOut,n=0;const calls=[];const a=rig({},undefined,{timers:{setTimeout(f,ms){if(ms===30000)timeOut=f;return ++n;},clearTimeout(){}},
    send(o){calls.push(o);return calls.length===1?new Promise(()=>{}):Promise.resolve();}});
  await a.r.init();a.r.emit(ev('wait'));a.at(8000);const delivering=a.r.pump();
  await new Promise(r=>setImmediate(r));assert.equal(typeof timeOut,'function');assert.equal(a.r.flush(),'{"flushed":0}');
  a.at(38000);timeOut();await delivering;assert.equal(a.r.status().queue.pendingSendFailed,1);
  const id=a.store.state.pending[0].batchId;a.at(40000);await a.r.pump();assert.ok(calls[1].prompt.includes(id));
  assert.deepEqual(calls.map(x=>x.source),['system','system']);
});
test('a seed baseline is on disk before later admissions, without a clean stop',async t=>{
  const d=fs.mkdtempSync(path.join(os.tmpdir(),'router-'));
  let broken=false;const store=stateStore(d,2000,()=>{if(broken)throw Error('disk');},()=>{}),c=validate({schemaVersion:1,schedule:{timezone:'UTC'}},'self').config;
  const r=createRouter({config:c,id:'self',store,metadata:{isProcessing:async()=>({processing:false}),activity:async()=>({hasActiveWork:false})},
    clock:()=>t0,timers:{setTimeout:()=>1,clearTimeout(){}},log(){},send:async()=>{}});t.after(()=>{broken=false;r.stop();fs.rmSync(d,{recursive:true,force:true});});
  const row=n=>({source:'outlook',kind:'notification',eventKey:'outlook:'+n,occurredAt:new Date(t0).toISOString(),ref:{recId:n}});
  broken=true;assert.throws(()=>r.emit([],w=>{w.usernoted={recId:4};}),/disk/);assert.deepEqual(store.state.watermarks,{});broken=false;
  r.emit([],w=>{w.usernoted={recId:5};});assert.equal(r.emit([row(6)],w=>{w.usernoted={recId:6};}).accepted,1);
  // A crash now skips the coalesced write: the restarted store must resume from the baseline and re-read row 6.
  const after=stateStore(d,2000).state;assert.deepEqual(after.watermarks.usernoted,{recId:5});assert.equal(after.pending.length,0);
});
test('restored Copilot entries get the current isolation policy; UUIDs compare in canonical case',async()=>{
  const me=randomUUID(),boss=randomUUID(),other=randomUUID(),cp=(sid,n)=>({source:'copilot-session',kind:'activity',eventKey:'copilot-session:activity:'+n,
    occurredAt:new Date(t0).toISOString(),ref:{sessionId:sid}});
  const a=rig({dryRun:true},undefined,{id:me});await a.r.init();assert.equal(a.r.emit([cp(boss,1),cp(other,2),ev('w')]).accepted,3);
  assert.equal(a.r.emit(cp(me.toUpperCase(),3)).accepted,0);a.r.stop();
  const b=rig({excludedSessionIds:[me.toUpperCase(),boss.toUpperCase()]},structuredClone(a.store.state),{id:me});
  assert.deepEqual(b.store.state.pending.map(p=>p.event.ref.sessionId??p.event.source),[other,'webhook']);
  assert.equal(b.r.emit(cp(boss.toUpperCase(),4)).accepted,0);const prompt=b.r.flush();assert.ok(prompt.includes(other)&&!prompt.includes(boss));
  const live=rig({},structuredClone(a.store.state),{id:me});await live.r.init();live.at(8000);await live.r.pump();
  assert.equal(live.calls.length,1);assert.ok(!live.calls[0].prompt.includes('copilot-session'));assert.equal(live.store.state.counters.isolationDropped,2);
});
test('every dispatch that may reach the runtime holds an hourly slot; over budget, retries wait',async()=>{
  let timeOut,n=0;const calls=[],marks=[];const a=rig({limits:{maxWakesPerHour:2}},undefined,{timers:{setTimeout(f,ms){if(ms===30000)timeOut=f;return ++n;},clearTimeout(){}},
    send(o){calls.push(o);return calls.length<3?new Promise(()=>{}):Promise.resolve();}});
  a.store.checkpoint=async()=>{marks.push(a.store.state.wakes.recent.length);};
  await a.r.init();a.r.emit(ev('lost'));
  for(const at of [8000,40000]){a.at(at);const d=a.r.pump();await new Promise(r=>setImmediate(r));a.at(at+30000);timeOut();await d;}
  assert.equal(calls.length,2);assert.deepEqual(marks,[1,2]);assert.equal(a.r.status().wakes.lastHour,2);
  // Kept slots carry the outcome time, so slow awaits cannot shorten the rolling hour.
  assert.deepEqual(a.store.state.wakes.recent,[38000,70000].map(v=>new Date(t0+v).toISOString()));
  a.at(600000);await a.r.pump();assert.equal(calls.length,2);assert.equal(a.r.status().queue.pendingSendFailed,1);assert.equal(a.r.status().wakes.rateLimited,true);
  a.at(3608001);await a.r.pump();assert.equal(calls.length,2);assert.equal(a.r.status().wakes.rateLimited,true);
  a.at(3638001);await a.r.pump();assert.equal(calls.length,3);assert.equal(a.store.state.pending.length,0);assert.equal(a.r.status().wakes.lastHour,2);
  assert.equal(a.r.status().wakes.rateLimited,false);
});
test('a non-urgent batch that crosses the window end during dispatch checks is held',async()=>{
  let cross=null;const end=Date.parse('2026-03-09T18:30:01Z')-t0,meta={isProcessing:async()=>{if(cross)cross();return {processing:false};},activity:async()=>({hasActiveWork:false})};
  const a=rig({schedule:{timezone:'UTC',urgent:[{source:'webhook'}]}},undefined,{metadata:meta});await a.r.init();
  a.at(end-21000);a.r.emit([ev('late'),{...ev('page'),urgent:true}]);a.at(end-2000);cross=()=>a.at(end);await a.r.pump();
  assert.equal(a.calls.length,1);assert.match(a.calls[0].prompt,/"page"/);assert.doesNotMatch(a.calls[0].prompt,/"late"/);
  assert.equal(a.r.status().queue.pendingOffHours,1);assert.equal(a.r.status().wakes.lastHour,1);
  const b=rig({},undefined,{metadata:meta});cross=null;await b.r.init();b.at(end-21000);b.r.emit(ev('late'));b.at(end-2000);cross=()=>b.at(end);await b.r.pump();
  assert.equal(b.calls.length,0);assert.equal(b.r.status().queue.pendingOffHours,1);assert.equal(b.r.status().wakes.lastHour,0);
});
test('event-derived busy stays latched until session.idle or the stuck-busy escape',async()=>{
  let at=0;const g=busyGate({isProcessing:async()=>({processing:false}),activity:async()=>({hasActiveWork:false})},()=>at);
  g.signal('user.message');at=5000;assert.equal(await g.check(),false);assert.equal(g.status().state,'busy');
  at=900000;assert.equal(await g.check(),true);
  g.signal('assistant.turn_start');at+=1000;g.signal('session.idle');at+=1000;assert.equal(await g.check(),true);assert.equal(g.status().state,'idle');
});
test('a Sunday window inside the spring-forward gap opens the following Sunday',()=>{
  const cal=calendar({timezone:'America/New_York',workingDays:[7],start:'02:15',end:'02:30'});
  assert.equal(new Date(cal.next(Date.parse('2026-03-01T08:00Z'))).toISOString(),'2026-03-15T06:15:00.000Z');
});
test('a watch failure still runs the safety poll; a permanent fault still raises its 30-minute alert',async()=>{
  let now=t0,queue=[];const T={setTimeout(f,ms){const h={f,at:now+ms};queue.push(h);return h;},clearTimeout(h){queue=queue.filter(x=>x!==h);}};
  const step=async ms=>{now+=ms;for(const h of queue.filter(x=>x.at<=now)){queue=queue.filter(x=>x!==h);await h.f();}};
  const make=(events,run)=>poll('usernoted',{clock:()=>now,log(){},emit:x=>{events.push(x);return {accepted:1,duplicate:0,rejected:0};},
    deps:{timers:T,watch(){throw Object.assign(Error('watch'),{code:'EMFILE'});}}},run,{period:60000,watchFile:path.join(os.tmpdir(),'db')});
  let runs=0,broken=false;const events=[],p=make(events,async()=>{runs++;if(broken)throw fault('schema-changed',{permanent:true});});
  p.start();await step(0);assert.equal(runs,1);assert.deepEqual([p.status().state,p.status().watch,p.status().watchError],['degraded','degraded','EMFILE']);
  await step(60000);assert.equal(runs,2);broken=true;await step(60000);assert.equal(runs,3);assert.equal(p.status().state,'error');
  await step(1799999);assert.equal(events.length,0);await step(1);assert.equal(runs,3);
  assert.deepEqual(events.map(e=>[e.kind,e.ref.adapter,e.ref.errorClass]),[['adapter-error','usernoted','schema-changed']]);
  const quiet=[],q=make(quiet,async()=>{throw fault('schema-changed',{permanent:true});});q.start();await step(0);q.stop();await step(1800000);
  assert.equal(quiet.length,0);assert.equal(queue.length,0);
});
test('a retried batch that splits at closing time keeps its id only for the entries that go out',async()=>{
  const close=Date.parse('2026-03-09T18:30:00Z')-t0,open=Date.parse('2026-03-10T08:30:00Z')-t0;
  for(const during of [true,false]){
    let cross=null,saved=[];const sent=[],meta={isProcessing:async()=>{if(cross)cross();return {processing:false};},activity:async()=>({hasActiveWork:false})};
    const a=rig({schedule:{timezone:'UTC',urgent:[{source:'webhook'}]}},undefined,{metadata:meta,
      send:async o=>{sent.push({prompt:o.prompt,saved});if(sent.length===1)throw Error('send');}});
    a.store.checkpoint=async()=>{saved=structuredClone(a.store.state.pending);};
    await a.r.init();a.at(close-600000);a.r.emit([ev('late'),{...ev('page'),urgent:true}]);a.at(close-592000);await a.r.pump();
    const B=a.store.state.pending[0].batchId;assert.ok(B);assert.equal(a.r.status().queue.pendingSendFailed,2);
    if(during){a.at(close-1000);cross=()=>a.at(close);}else a.at(close+5000);
    await a.r.pump();cross=null;assert.equal(sent.length,2,String(during));
    const retry=sent[1].prompt,late=sent[1].saved.find(p=>p.event.ref.job==='late');
    assert.ok(retry.includes('"batchId":"'+B+'"')&&retry.includes('"redelivery":true')&&retry.includes('"page"')&&!retry.includes('"late"'));
    assert.deepEqual([late.batchId,late.attempts,late.dispatching],[null,0,false]);
    assert.equal(a.r.status().queue.pendingOffHours,1);
    a.at(open);await a.r.pump();a.at(open+8000);await a.r.pump();assert.equal(sent.length,3);
    const fresh=sent[2].prompt;assert.ok(fresh.includes('"late"')&&!fresh.includes(B)&&fresh.includes('"redelivery":false'));
  }
});
test('only a cursor seed or reset forces a synchronous write; routine progress is coalesced',async()=>{
  const a=rig();let syncs=0,dirty=0;a.store.sync=()=>{syncs++;};a.store.dirty=()=>{dirty++;};await a.r.init();
  const step=(f,want)=>{a.r.emit([],f);assert.equal(syncs,want);};
  step(w=>{w.copilotDataDb={updatedAt:'a',sessions:{}};},1);
  step(w=>{w.copilotDataDb.updatedAt='b';w.copilotDataDb.sessions.flags={x:1};},1);
  step(w=>{w.github={pollIntervalSec:{x:60}};},2);step(w=>{w.github.pollIntervalSec.x=30;},2);
  step(w=>{w.github.label={x:1};},3);step(w=>{w.usernoted={recId:9};},4);step(w=>{w.usernoted.recId=10;},4);
  step(w=>{w.usernoted.recId=2;},5);step(w=>{delete w.github;},6);
  assert.ok(dirty>=3);
});
test('timer delays stay inside the 32-bit timer range',async()=>{
  const ds=[],a=rig({},undefined,{timers:{setTimeout(f,ms){ds.push(ms);return 1;},clearTimeout(){}}});await a.r.init();a.r.emit(ev('far'));
  Object.assign(a.store.state.pending[0],{stage:'send-failed',attempts:1,batchId:'b',retryAt:1e15});a.at(8000);await a.r.pump();
  assert.ok(ds.includes(2147483647));assert.ok(ds.every(d=>d>=1&&d<=2147483647));
});
