import {createHash} from 'node:crypto';
import {deltaRound,graphPage,graphRoute,replyText} from '../lib/delta.mjs';
import {group,poll,fault} from '../lib/poll.mjs';
// Calendar-only: Probe P5 proved WorkIQ `call_function` with one Graph-relative `functionUrl` argument on
// /me/calendarView/delta (seed and resume, no prompt, from idle). Any other tool, argument or route is unproven and refused.
// Inbox and Teams chat deltas were not proven and stay on the heartbeat.
const P5={toolName:'call_function',arg:'functionUrl',route:'/me/calendarView/delta'};
const sha=s=>createHash('sha256').update(String(s)).digest('hex'),dayMs=86400000,callMs=30000,metaMs=5000;
const denied=/permission|denied|forbidden|unauthori[sz]ed|consent|approval|prompt|policy/i;
const timedOut=/timed?[\s_-]*out|timeout|ETIMEDOUT/i;
const expired=/resyncRequired|syncState(?:NotFound|Invalid)|\b410\b/i;
const roundFaults=['invalid-delta-page','invalid-delta-cursor','unverified-delta-cursor','invalid-delta-item','delta-page-cap'];
// Keys: an Outlook id past 128 characters becomes a digest, so keys stay distinct without truncation.
const part=(v,n)=>{const t=String(v);return t.length<=n&&!/[\p{Cc}\p{Cf}\s]/u.test(t)?t:'h-'+sha(t).slice(0,32);};
// ref.itemId keeps the Graph id itself (up to 512 characters) so the watcher can look the event up.
const itemRef=id=>id.length<=512&&/^[A-Za-z0-9+/=_-]+$/.test(id)?id:part(id,128);
// From the start of yesterday (UTC), so every local "today" is inside the window, through `days` days after today.
export function calendarWindow(now,days){const start=Math.floor(now/dayMs)*dayMs-dayMs;
  return {day:new Date(now).toISOString().slice(0,10),startDateTime:new Date(start).toISOString(),endDateTime:new Date(start+(days+1)*dayMs).toISOString()};}
// One rule for every MCP operation: a timeout (the local 30 s timer or one the SDK reports) or a permission or consent
// error may be an approval prompt, so the feed stops for the process lifetime. Other failures are retried.
export function classify(e,op){
  if(e?.tag)return e;const m=String(e?.message??e??''),code=e?.code;
  if(op==='callTool'&&expired.test(m))return fault('delta-expired');
  if(code===-32001||code==='ETIMEDOUT'||timedOut.test(m)||denied.test(m))return fault('needs-permission',{permanent:true});
  return fault(op==='callTool'?'mcp-call-failed':'mcp-discovery-failed');
}
export function feedPoll({config,state,deps,clock},f){
  const c=config.adapters.workiqDelta,T=deps.timers??globalThis,days=f.windowDays??7,mcp=deps.mcp,meta=deps.metadata;let admitted=false;
  function timed(fn,ms,onTimeout){let timer,cancel;const signal=deps.signal;
    if(signal?.aborted)return Promise.reject(fault('stopped',{permanent:true}));
    return Promise.race([Promise.resolve().then(fn),new Promise((_,no)=>{cancel=()=>no(fault('stopped',{permanent:true}));
      signal?.addEventListener('abort',cancel,{once:true});timer=T.setTimeout(()=>no(onTimeout()),ms);})])
      .finally(()=>{T.clearTimeout(timer);if(cancel)signal?.removeEventListener('abort',cancel);});}
  async function op(name,fn){try{return await timed(fn,callMs,()=>fault('needs-permission',{permanent:true}));}catch(e){throw classify(e,name);}}
  // P5 passed from an idle session. Before discovery and before every page, require affirmative idle; anything else defers.
  async function gate(){let p,a;
    try{[p,a]=await timed(()=>Promise.all([meta.isProcessing(),meta.activity()]),metaMs,()=>fault('metadata-timeout'));}
    catch(e){if(e.tag==='stopped')throw e;throw fault('idle-unknown',{defer:true});}
    const v=[p?.processing,a?.hasActiveWork,a?.needsCompute];
    if(v.includes(true))throw fault('busy',{defer:true});if(!v.every(x=>x===false))throw fault('idle-unknown',{defer:true});}
  async function call(args){
    const r=await op('callTool',()=>mcp.callTool({serverName:c.serverName,toolName:P5.toolName,arguments:args}));
    try{return graphPage(r);}
    catch{const text=String(replyText(r)??'');if(expired.test(text))throw fault('delta-expired');
      if(timedOut.test(text)||denied.test(text))throw fault('needs-permission',{permanent:true});
      throw fault(!r||r.isError||r.result?.isError?'mcp-error':'not-a-graph-page');}
  }
  return async(commit,s)=>{
    s.scope='calendar';s.windowDays=days;
    if(!/^[a-z][a-z0-9-]{0,31}$/.test(f.name))throw fault('invalid-feed',{permanent:true});
    if(f.scope!=='calendar')throw fault('unsupported-feed',{permanent:true});
    const a=f.arguments;
    if(f.toolName!==P5.toolName||f.deltaLinkArg!==P5.arg||f.nextLinkArg!==P5.arg||f.route!==P5.route||
       !a||typeof a!=='object'||Array.isArray(a)||Object.keys(a).length)throw fault('unproven-feed',{permanent:true});
    if(!Number.isInteger(days)||days<1||days>14)throw fault('calendar-arguments',{permanent:true});
    if(!['list','listTools','callTool'].every(k=>typeof mcp?.[k]==='function'))throw fault('mcp-unavailable',{permanent:true});
    if(!['isProcessing','activity'].every(k=>typeof meta?.[k]==='function'))throw fault('metadata-unavailable',{permanent:true});
    let cursor=null,out;const win=calendarWindow(clock(),days);
    try{
      if(!admitted){await gate();
        const v=await op('list',()=>mcp.list()),server=(v?.servers??[]).find(x=>x?.name===c.serverName);
        if(!server||server.status!=='connected')throw fault('mcp-server-unavailable');
        const t=await op('listTools',()=>mcp.listTools({serverName:c.serverName})),list=t?.tools??t;
        if(!Array.isArray(list)||!list.some(x=>x?.name===P5.toolName))throw fault('unproven-tool',{permanent:true});
        admitted=true;}
      const old=state.watermarks.workiqDelta?.[f.name];
      // A new UTC day moves the window: reseed instead of resuming the old window's cursor.
      cursor=old&&old.day===win.day&&old.windowDays===days?old.deltaLink:null;
      if(cursor)try{graphRoute(cursor,P5.route);}catch{cursor=null;}
      const seed=P5.route+'?'+new URLSearchParams({startDateTime:win.startDateTime,endDateTime:win.endDateTime});
      out=await deltaRound(async x=>{await gate();let rel;try{rel=graphRoute(x[P5.arg],P5.route);}catch(e){throw fault(e.message);}
        return call({[P5.arg]:rel});},{[P5.arg]:seed},cursor,P5.arg,P5.arg,{route:P5.route});
    }catch(e){
      // Busy mid-round: nothing is committed, so the next round starts again from the stored cursor.
      if(e.defer){s.lastSkip=e.tag;return 30000;}
      if(e.tag==='delta-expired'&&cursor)commit([],w=>{if(w.workiqDelta)delete w.workiqDelta[f.name];});
      throw e.tag?e:fault(roundFaults.includes(e.message)?e.message:'delta-failed');}
    const now=new Date(clock()).toISOString(),events=[];
    if(cursor)for(const x of out.items){
      const lm=typeof x.lastModifiedDateTime==='string'&&Number.isFinite(Date.parse(x.lastModifiedDateTime))?x.lastModifiedDateTime:null;
      const ver=x.changeKey??lm??(x['@removed']?'removed:':'seen:')+sha(out.link).slice(0,16);
      events.push({source:'m365-delta',kind:'delta',eventKey:`m365-delta:${f.name}:${part(x.id,128)}:${part(ver,64)}`,
        occurredAt:lm??now,occurrenceObserved:!!lm,ref:{feed:f.name,itemId:itemRef(x.id)}});
    }
    commit(events,w=>{(w.workiqDelta??={})[f.name]={deltaLink:out.link,day:win.day,windowDays:days};});
    s.seeded=!cursor;s.lastPages=out.pages;s.lastItems=out.items.length;s.lastSkip=null;
  };
}
export function createAdapter(ctx){const c=ctx.config.adapters.workiqDelta;
  return group('workiq-delta',c.feeds.map(f=>poll('m365:'+f.name,ctx,feedPoll(ctx,f),{period:c.pollSec*1000})));}
