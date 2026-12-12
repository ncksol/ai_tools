import fs from 'node:fs';
import path from 'node:path';
const obj=x=>!!x&&typeof x==='object'&&!Array.isArray(x),str=x=>typeof x==='string'&&x.length>0,time=x=>typeof x==='string'&&Number.isFinite(Date.parse(x));
const opt=(x,f)=>x===undefined||x===null||f(x),bool=x=>typeof x==='boolean';
// Loaded entries drive timers and prompts, so anything the router could misread sends the whole file to quarantine.
const event=e=>obj(e)&&[e.source,e.kind,e.eventKey].every(str)&&/^[a-z][a-z0-9-]*$/.test(e.source)&&/^[a-z][a-z-]*$/.test(e.kind)&&e.eventKey.startsWith(e.source+':')&&time(e.occurredAt)&&time(e.detectedAt)&&obj(e.ref)&&
  Object.values(e.ref).every(v=>Number.isFinite(v)||typeof v==='string'||Array.isArray(v)&&v.every(str))&&
  [e.summary,e.title,e.account].every(x=>opt(x,y=>typeof y==='string'))&&[e.urgent,e.occurrenceObserved].every(x=>opt(x,bool));
const entry=p=>obj(p)&&event(p.event)&&['debounce','busy','off-hours','rate-limited','send-failed'].includes(p.stage)&&Number.isInteger(p.attempts)&&p.attempts>=0&&
  opt(p.retryAt,Number.isFinite)&&opt(p.batchId,str)&&opt(p.dispatching,bool)&&opt(p.heldOffHours,bool)&&
  (p.stage!=='debounce'||Number.isFinite(p.due)&&Number.isFinite(p.first))&&(p.stage!=='send-failed'||Number.isFinite(p.retryAt));
export const emptyState=capacity=>({schemaVersion:1,updatedAt:null,dedupe:{capacity,keys:[]},watermarks:{},pending:[],
  wakes:{lastWakeAt:null,recent:[]},counters:{pendingDropped:0}});
export function stateStore(dir,capacity,beforeRename=()=>{},onError=e=>process.stderr.write(`event-router error state: ${e.code??e.name}\n`)){
  const file=path.join(dir,'router-state.json'),tmp=file+'.tmp-'+process.pid;let state=emptyState(capacity),timer,lastWrite=-Infinity,waiters=[];
  try{const v=JSON.parse(fs.readFileSync(file,'utf8'));
    if(!v||v.schemaVersion!==1||!Array.isArray(v.dedupe?.keys)||!v.dedupe.keys.every(x=>typeof x==='string')||!obj(v.watermarks)||
      !obj(v.counters)||!Number.isFinite(v.counters.pendingDropped)||!Object.values(v.counters).every(Number.isFinite)||!Array.isArray(v.pending)||!v.pending.every(entry)||
      !Array.isArray(v.wakes?.recent)||!v.wakes.recent.every(time)||!opt(v.wakes.lastWakeAt,time))throw new SyntaxError('invalid-state');state=v;
  }catch(e){if(e instanceof SyntaxError)fs.renameSync(file,file+'.corrupt-'+Date.now());else if(e.code!=='ENOENT')throw e;}
  state.dedupe={capacity,keys:state.dedupe.keys.slice(-capacity)};
  function write(){state.updatedAt=new Date().toISOString();
    const fd=fs.openSync(tmp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW,0o600);
    try{fs.fchmodSync(fd,0o600);fs.writeFileSync(fd,JSON.stringify(state));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    beforeRename();fs.renameSync(tmp,file);
  }
  function sync(){clearTimeout(timer);timer=null;const notify=waiters;waiters=[];
    try{write();lastWrite=Date.now();for(const n of notify)n.ok();}
    catch(e){lastWrite=Date.now();for(const n of notify)n.no(e);throw e;}}
  function dirty(){timer??=setTimeout(()=>{try{sync();}catch(e){onError(e);dirty();}},Math.max(0,lastWrite+2000-Date.now()));}
  function checkpoint(){dirty();return new Promise((ok,no)=>waiters.push({ok,no}));}
  return {state,dirty,checkpoint,sync,stop:sync};
}
