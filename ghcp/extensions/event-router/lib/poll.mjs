import path from 'node:path';
export function poll(name,ctx,run,{period,watchFile,throttle=0}){
  const {clock,emit,log,deps}=ctx,T=deps.timers??globalThis;
  let timer,alarm,w,live=false,running=false,again=false,last=-Infinity,notBefore=0,fail=0,failedAt=null,lastAlert=-Infinity;
  const s={name,state:'seeding',lastRunAt:null,lastEventAt:null,nextRunAt:null,emitted:0,deduped:0,rejected:0,lastError:null,...(watchFile?{watch:'pending',watchError:null}:{})};
  function arm(ms){if(!live)return;T.clearTimeout(timer);const t=Math.max(clock()+ms,last+throttle,notBefore);s.nextRunAt=new Date(t).toISOString();timer=T.setTimeout(tick,Math.max(0,t-clock()));}
  function change(_,f){if(f&&![path.basename(watchFile),path.basename(watchFile)+'-wal'].includes(String(f)))return;
    if(running)again=true;else arm(0);}
  // The watcher only speeds detection up; a watch failure degrades to the safety poll and is retried on each tick.
  function watch(){if(!watchFile||w)return;
    try{const x=w=deps.watch(path.dirname(watchFile),change);s.watch='ok';s.watchError=null;
      x.on('error',e=>{x.close();if(w===x)w=null;s.watch='degraded';s.watchError=e.code??e.name;arm(5000);});}
    catch(e){w=null;s.watch='degraded';s.watchError=e.code??e.name;log('warn',name,'watch '+s.watchError);}}
  function alert(){if(failedAt===null||clock()-failedAt<1800000||clock()-lastAlert<21600000)return;lastAlert=clock();
    try{emit({source:'router',kind:'adapter-error',eventKey:`router:${name}:${lastAlert}`,occurredAt:new Date(lastAlert).toISOString(),ref:{adapter:name,errorClass:String(s.lastError)}});}
    catch(e){log('warn',name,'alert '+(e.code??e.message));}}
  async function tick(){if(!live||running)return;running=true;last=clock();s.lastRunAt=new Date(last).toISOString();let delay=period;watch();
    try{const n=await run((xs,advance)=>{if(!live)return;const v=emit(xs,advance);s.emitted+=v.accepted;s.deduped+=v.duplicate;s.rejected+=v.rejected;
        if(v.accepted)s.lastEventAt=new Date(clock()).toISOString();return v;},s);
      if(!live)return;delay=n??period;s.state=s.watch==='degraded'?'degraded':'ok';s.lastError=null;fail=0;failedAt=null;notBefore=0;
    }catch(e){if(!live)return;failedAt??=clock();fail++;s.state=e.permanent||e.auth||fail<3?'error':'degraded';
      s.lastError=e.tag??e.code??e.name;log('warn',name,String(s.lastError));delay=Math.max(e.waitMs??0,Math.min(900000,5000*2**Math.min(8,fail-1)));notBefore=clock()+delay;
      alert();
      // A permanent fault stops the worker; the 30-minute alert still fires from its own timer.
      if(e.permanent){live=false;w?.close();w=null;s.nextRunAt=null;T.clearTimeout(alarm);alarm=T.setTimeout(alert,Math.max(0,failedAt+1800000-clock()));}
    }finally{running=false;arm(again?0:delay);again=false;}}
  return {name,start(){live=true;arm(0);},stop(){live=false;T.clearTimeout(timer);T.clearTimeout(alarm);w?.close();w=null;},status:()=>({...s})};
}
export function group(name,parts){return {name,start(){for(const p of parts)p.start();},stop(){for(const p of parts)p.stop();},
  status(){const children=parts.map(p=>p.status()),order=['error','degraded','seeding','ok','disabled'];
    return {name,state:order.find(v=>children.some(s=>s.state===v))??'disabled',children};}};}
export function fault(tag,fields={}){return Object.assign(Error(tag),{tag,...fields});}
