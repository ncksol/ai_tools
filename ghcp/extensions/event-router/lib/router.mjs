import {randomBytes} from 'node:crypto';
import {normalize} from './events.mjs';
import {calendar,urgent} from './schedule.mjs';
import {deadline} from './debounce.mjs';
import {busyGate} from './busy-gate.mjs';
import {render} from './wake-prompt.mjs';
const kids=v=>v&&typeof v==='object'&&!Array.isArray(v)?v:{};
// Seeds and resets add or remove a cursor (an adapter key or one of its direct children) or move a numeric position back; routine progress does neither.
function rebased(a,b){const ka=Object.keys(a);if(ka.length!==Object.keys(b).length||ka.some(k=>!Object.hasOwn(b,k)))return true;
  return ka.some(k=>{const x=kids(a[k]),y=kids(b[k]),kx=Object.keys(x);
    return kx.length!==Object.keys(y).length||kx.some(j=>!Object.hasOwn(y,j)||Number.isFinite(x[j])&&Number.isFinite(y[j])&&y[j]<x[j]);});}
export function createRouter({config:c,id,store,metadata,send,log,clock=Date.now,timers=globalThis}){
  const canon=x=>String(x).toLowerCase(),me=canon(id),ex=c.excludedSessionIds.map(canon);
  const s=store.state,cal=calendar(c.schedule),gate=busyGate(metadata,clock,timers),seen=new Set(s.dedupe.keys),excluded=new Set([me,...ex]);
  // Live delivery of Copilot session events needs the same exclusions the copilotDataDb adapter requires.
  const guarded=c.dryRun||(ex.includes(me)&&ex.some(x=>x!==me));
  const isolated=e=>e.source==='copilot-session'&&(!guarded||!e.ref?.sessionId||excluded.has(canon(e.ref.sessionId)));
  for(const p of s.pending)if(p.dispatching){p.dispatching=false;p.attempts++;p.stage='send-failed';p.retryAt=clock();}
  const recent=[],samples=Object.create(null),timersAfter=new Set(),flight=new Set(),stats=Object.create(null);let timer,active=false,stopped=false,nextCheck=0,watchdog;
  // Entries restored from state or queued under an older config get the current isolation policy before any delivery or flush.
  function purge(){const keep=s.pending.filter(p=>flight.has(p)||!isolated(p.event)),n=s.pending.length-keep.length;
    if(n){s.pending=keep;s.counters.isolationDropped=(s.counters.isolationDropped??0)+n;}return n;}
  if(purge())store.dirty();
  const batch=()=>new Date(clock()).toISOString()+'-'+randomBytes(4).toString('hex');
  function arm(t){if(stopped)return;timers.clearTimeout(timer);const d=t-clock();
    timer=timers.setTimeout(()=>{void pump().catch(e=>{log('error','pipeline',e.name);arm(clock()+10000);});},Number.isFinite(d)?Math.min(2147483647,Math.max(1,d)):10000);}
  const ring=(list,v,n)=>{list.push(v);if(list.length>n)list.shift();};
  const counts=k=>stats[k]??=( {emitted:0,deduped:0,rejected:0} );
  const outOfHours=(e,at)=>!cal.open(at)&&!urgent(e,c.schedule);
  const ready=(p,now)=>(p.stage!=='debounce'||p.due<=now)&&!outOfHours(p.event,now)&&(p.retryAt??0)<=now;
  // An entry split off a retried batch starts over, so it never goes out later under that batch's id.
  function detach(p,at){p.batchId=null;p.attempts=0;p.dispatching=false;delete p.retryAt;p.heldOffHours=outOfHours(p.event,at);p.stage=p.heldOffHours?'off-hours':'busy';}
  function closeBurst(now){
    for(const p of s.pending)if(p.stage==='debounce'&&p.due<=now)p.stage='busy';
  }
  function enqueue(p,now){
    const peers=s.pending.filter(q=>q!==p&&q.stage==='debounce'&&!flight.has(q));p.stage='debounce';p.first=peers[0]?.first??now;
    p.due=deadline(p.first,now,c.debounce);for(const q of peers)q.due=p.due;
  }
  function emit(xs,advance=()=>{}){
    if(stopped)throw Error('router-stopped');
    let accepted=0,duplicate=0,rejected=0;const now=clock(),list=Array.isArray(xs)?xs:[xs];closeBurst(now);
    const before=list.length?null:structuredClone(s.watermarks);
    for(const x of list){
      let e;try{e=normalize(x,c,now);}catch{rejected++;counts('invalid').rejected++;continue;}
      const st=counts(e.source);if(isolated(e))continue;
      if(seen.has(e.eventKey)){duplicate++;st.deduped++;continue;}
      seen.add(e.eventKey);s.dedupe.keys.push(e.eventKey);if(s.dedupe.keys.length>c.limits.dedupeCapacity)seen.delete(s.dedupe.keys.shift());
      const outside=outOfHours(e,now);if(outside&&c.schedule.offHours==='drop'){s.counters.offHoursDropped=(s.counters.offHoursDropped??0)+1;continue;}
      const p={event:e,stage:'off-hours',heldOffHours:outside,attempts:0,batchId:null};
      s.pending.push(p);if(!outside)enqueue(p,now);accepted++;st.emitted++;
      while(s.pending.length>c.limits.pendingMax){const victim=s.pending.find(q=>!flight.has(q)&&q.stage!=='debounce')??s.pending.find(q=>!flight.has(q));
        if(!victim)break;s.pending.splice(s.pending.indexOf(victim),1);s.counters.pendingDropped++;}
    }
    advance(s.watermarks);
    // A seed or reset baseline must be on disk before later admissions build on it; routine cursor progress is coalesced.
    if(before&&rebased(before,s.watermarks))try{store.sync();}
      catch(e){for(const k of Object.keys(s.watermarks))delete s.watermarks[k];Object.assign(s.watermarks,before);store.dirty();throw e;}
    else store.dirty();
    arm(now);return {accepted,duplicate,rejected};
  }
  const prune=now=>{s.wakes.recent=s.wakes.recent.filter(x=>Date.parse(x)>now-3600000);};
  function schedule(){
    if(stopped)return;const now=clock(),times=[];
    if(gate.status().state==='unknown')times.push(Math.max(now,nextCheck));
    for(const p of s.pending)if(!flight.has(p)){
      if(outOfHours(p.event,now))times.push(cal.next(now));
      else if(p.stage==='debounce')times.push(p.due);
      else if(p.stage==='send-failed')times.push(Math.max(nextCheck,p.retryAt??now,gate.settle()));
      else times.push(Math.max(nextCheck,gate.settle(),now));
    }
    const due=times.filter(Number.isFinite);if(due.length)arm(Math.min(...due));
  }
  async function pump(){if(stopped||active)return;active=true;const now=clock();let slot=null;
    const release=()=>{const i=slot===null?-1:s.wakes.recent.lastIndexOf(slot);if(i>=0)s.wakes.recent.splice(i,1);slot=null;};
    const stamp=t=>{const v=new Date(t).toISOString(),i=slot===null?-1:s.wakes.recent.lastIndexOf(slot);if(i>=0)s.wakes.recent[i]=v;else s.wakes.recent.push(v);slot=v;};
    try{
      prune(now);purge();closeBurst(now);
      for(const p of s.pending){
        if(outOfHours(p.event,now)){p.heldOffHours=true;if(p.stage!=='send-failed')p.stage='off-hours';}
        else if(p.stage==='off-hours')enqueue(p,now);
      }
      let eligible=s.pending.filter(p=>ready(p,now));
      if(!eligible.length){if(gate.status().state==='unknown'&&now>=nextCheck){await gate.check();nextCheck=now+10000;}return;}
      if(s.wakes.recent.length>=c.limits.maxWakesPerHour){
        for(const p of eligible)if(!p.batchId)p.stage='rate-limited';nextCheck=Date.parse(s.wakes.recent[0])+3600000;return;}
      if(now<gate.settle()||now<nextCheck)return;
      const retry=eligible.find(p=>p.batchId);eligible=eligible.filter(p=>retry?p.batchId===retry.batchId:!p.batchId);
      if(retry)for(const p of s.pending)if(p.batchId===retry.batchId&&!eligible.includes(p))detach(p,now);
      for(const p of eligible)flight.add(p);
      const bid=retry?.batchId??batch(),unmark=()=>{for(const p of eligible){p.dispatching=false;if(!p.attempts){p.stage='busy';p.batchId=null;}}};
      // Every dispatch that may reach the runtime holds an hourly slot, saved with the dispatch mark, kept when the outcome is unknown and restamped at dispatch and outcome.
      slot=new Date(now).toISOString();s.wakes.recent.push(slot);
      if(!c.dryRun){for(const p of eligible){p.batchId=bid;p.dispatching=true;}try{await store.checkpoint();}
        catch(e){release();unmark();log('error','state',e.code??e.name);nextCheck=clock()+10000;return;}}
      if(stopped)return;if(!await gate.check()){release();unmark();nextCheck=clock()+10000;return;}
      if(stopped)return;
      // The checkpoint and metadata reads can cross the end of the working day: hold whatever is no longer eligible.
      const at=clock(),held=eligible.filter(p=>outOfHours(p.event,at));
      if(held.length){const all=held.length===eligible.length;
        for(const p of held){flight.delete(p);p.dispatching=false;p.heldOffHours=true;if(!all||!p.attempts)detach(p,at);}
        if(all){release();return;}eligible=eligible.filter(p=>!held.includes(p));
        // Save the split before the rest goes out, so a crash cannot resend the held entries under this batchId.
        if(!c.dryRun){try{await store.checkpoint();}catch(e){release();unmark();log('error','state',e.code??e.name);nextCheck=clock()+10000;return;}if(stopped)return;}}
      for(const p of eligible)p.batchId=bid;
      const prompt=render(eligible,c,bid,clock()),before=gate.starts();stamp(clock());
      try{
        if(c.dryRun){log('info','DRYRUN',prompt);ring(recent,prompt,5);}
        else await Promise.race([send({prompt,mode:'enqueue',...(c.delivery.source==='default'?{}:{source:c.delivery.source})}),
          new Promise((_,no)=>{watchdog=timers.setTimeout(()=>no(Error('send-timeout')),30000);})]);
      }catch(e){if(!stopped){stamp(clock());for(const p of eligible){p.dispatching=false;p.stage='send-failed';p.retryAt=clock()+[2000,10000,60000,300000][Math.min(3,p.attempts++)];}
          log('warn','delivery',e.name);}return;}finally{timers.clearTimeout(watchdog);}
      if(stopped)return;
      if(!c.dryRun){const t=timers.setTimeout(async()=>{timersAfter.delete(t);if(await gate.after(before))log('warn','delivery','send-no-turn');if(!stopped)schedule();},30000);timersAfter.add(t);}
      const sent=clock();s.wakes.lastWakeAt=new Date(sent).toISOString();stamp(sent);
      for(const p of eligible){const e=p.event;ring(samples[e.source]??=[],{d:e.occurrenceObserved===false?null:Date.parse(e.detectedAt)-Date.parse(e.occurredAt),w:sent-Date.parse(e.detectedAt)},100);}
      s.pending=s.pending.filter(p=>!flight.has(p));nextCheck=0;
    }finally{flight.clear();active=false;if(!stopped){store.dirty();schedule();}}
  }
  function flush(includeOffHours=true){if(purge())store.dirty();const items=s.pending.filter(p=>!flight.has(p)&&(includeOffHours||!outOfHours(p.event,clock())));
    if(!items.length)return '{"flushed":0}';const old=s.pending,prompt=render(items,c,batch(),clock());s.pending=old.filter(p=>!items.includes(p));
    try{store.sync();}catch(e){s.pending=old;store.dirty();throw e;}schedule();return prompt;}
  function status(verbose=false){const now=clock();prune(now);const count=k=>s.pending.filter(p=>p.stage===k).length,latency={};
    for(const [k,v] of Object.entries(samples)){const median=arr=>arr.length?arr.sort((a,b)=>a-b)[Math.floor((arr.length-1)/2)]:null,ds=v.map(a=>a.d).filter(Number.isFinite);
      latency[k]={detectP50Ms:median(ds),detectMaxMs:ds.length?Math.max(...ds):null,wakeP50Ms:median(v.map(a=>a.w)),...(verbose?{samples:v}:{})};}
    return {schedule:{inWorkingHours:cal.open(now),nextWindowOpen:cal.open(now)?null:new Date(cal.next(now)).toISOString()},busy:gate.status(),
      queue:{debouncing:count('debounce'),pendingBusy:count('busy'),pendingOffHours:count('off-hours'),pendingRateLimited:count('rate-limited'),pendingSendFailed:count('send-failed'),pendingDropped:s.counters.pendingDropped},
      wakes:{lastWakeAt:s.wakes.lastWakeAt,lastHour:s.wakes.recent.length,rateLimited:s.wakes.recent.length>=c.limits.maxWakesPerHour&&s.pending.some(p=>!flight.has(p)&&ready(p,now))},latency,sourceCounts:stats,recentDryRunPrompts:verbose?recent:[]};}
  return {emit,pump,flush,status,async init(){await gate.check();nextCheck=gate.status().state==='unknown'?clock()+10000:0;schedule();},
    signal(t){gate.signal(t);nextCheck=gate.settle();arm(Math.max(clock(),nextCheck));},
    stop(){stopped=true;gate.stop();timers.clearTimeout(timer);timers.clearTimeout(watchdog);for(const t of timersAfter)timers.clearTimeout(t);store.sync();}};
}
