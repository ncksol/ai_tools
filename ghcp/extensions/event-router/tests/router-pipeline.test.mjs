import test from 'node:test';
import assert from 'node:assert/strict';
import {createRouter} from '../lib/router.mjs';
import {validate} from '../lib/config.mjs';
import {emptyState} from '../lib/state.mjs';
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
