export function busyGate(metadata,clock,timers=globalThis){
  let state='unknown',since=clock(),lastEvent=clock(),settle=0,generation=0,lastRpcCheckAt=null,turnStarts=0,sendNoTurn=0;const checks=new Map();
  function set(s){if(state!==s){state=s;since=clock();}}
  function signal(t){generation++;lastEvent=clock();if(t==='session.idle'){settle=clock()+1000;set('unknown');}
    else{turnStarts++;set('busy');}}
  async function bounded(p){let t;try{return await Promise.race([p,new Promise((_,no)=>{const end=()=>no(Error('metadata-timeout'));t=timers.setTimeout(end,8000);checks.set(t,end);})]);}finally{checks.delete(t);timers.clearTimeout(t);}}
  async function check(){const gen=generation;
    try{const [p,a]=await bounded(Promise.all([metadata.isProcessing(),metadata.activity()]));
      if(typeof p.processing!=='boolean'||typeof (a.needsCompute??a.hasActiveWork)!=='boolean')throw Error('metadata-shape');
      if(gen!==generation)return false;set(p.processing||(a.needsCompute??a.hasActiveWork)?'busy':'idle');
      return clock()>=settle&&(state==='idle'||(state==='busy'&&clock()-Math.max(since,lastEvent)>=900000));
    }catch{if(gen===generation)set('unknown');return false;}finally{lastRpcCheckAt=clock();}}
  async function after(n){if(n!==turnStarts)return;try{const p=await bounded(metadata.isProcessing());if(n===turnStarts&&p.processing===false){sendNoTurn++;return true;}}
    catch{set('unknown');}return false;}
  return {signal,check,after,stop(){generation++;for(const [t,end] of checks){timers.clearTimeout(t);end();}checks.clear();},
    starts:()=>turnStarts,settle:()=>settle,status:()=>({state,since,lastRpcCheckAt,sendNoTurn})};
}
