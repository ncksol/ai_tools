import fs from 'node:fs';
import path from 'node:path';
export const emptyState=capacity=>({schemaVersion:1,updatedAt:null,dedupe:{capacity,keys:[]},watermarks:{},pending:[],
  wakes:{lastWakeAt:null,recent:[]},counters:{pendingDropped:0}});
export function stateStore(dir,capacity,beforeRename=()=>{},onError=e=>process.stderr.write(`event-router error state: ${e.code??e.name}\n`)){
  const file=path.join(dir,'router-state.json'),tmp=file+'.tmp-'+process.pid;let state=emptyState(capacity),timer,lastWrite=-Infinity,waiters=[];
  try{const v=JSON.parse(fs.readFileSync(file,'utf8'));
    if(!v||v.schemaVersion!==1||!Array.isArray(v.dedupe?.keys)||!v.dedupe.keys.every(x=>typeof x==='string')||
      !v.watermarks||typeof v.watermarks!=='object'||Array.isArray(v.watermarks)||!v.counters||!Array.isArray(v.pending)||!v.pending.every(p=>p?.event?.eventKey&&
        ['debounce','busy','off-hours','rate-limited','send-failed'].includes(p.stage)&&Number.isInteger(p.attempts)&&p.attempts>=0&&
        (p.stage!=='debounce'||Number.isFinite(p.due)&&Number.isFinite(p.first)))||
      !Array.isArray(v.wakes?.recent))throw new SyntaxError('invalid-state');state=v;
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
