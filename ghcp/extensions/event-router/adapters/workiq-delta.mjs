import {createHash} from 'node:crypto';
import {deltaRound,graphPage,graphRoute,replyText} from '../lib/delta.mjs';
import {group,poll,fault} from '../lib/poll.mjs';
// Calendar-only: Probe P5 proved WorkIQ `call_function` on /me/calendarView/delta (seed and resume, no prompt, from idle).
// Inbox and Teams chat deltas were not proven and stay on the heartbeat.
const sha=s=>createHash('sha256').update(String(s)).digest('hex'),dayMs=86400000,callMs=30000;
const denied=/permission|denied|forbidden|unauthori[sz]ed|consent|approval|prompt|policy/i;
const expired=/resyncRequired|syncState(?:NotFound|Invalid)|\b410\b/i;
// Outlook ids run past normalize's 128-character ref cap; hash rather than truncate so keys stay distinct.
const part=(v,n)=>{const t=String(v);return t.length<=n&&!/[\p{Cc}\p{Cf}\s]/u.test(t)?t:'h-'+sha(t).slice(0,32);};
// From the start of yesterday (UTC), so every local "today" is inside the window, through `days` days after today.
export function calendarWindow(now,days){const start=Math.floor(now/dayMs)*dayMs-dayMs;
  return {day:new Date(now).toISOString().slice(0,10),startDateTime:new Date(start).toISOString(),endDateTime:new Date(start+(days+1)*dayMs).toISOString()};}
export function feedPoll({config,state,deps,clock},f){
  const c=config.adapters.workiqDelta,T=deps.timers??globalThis,days=f.windowDays??7,mcp=deps.mcp;let admitted=false;
  function timed(fn,ms,onTimeout){let timer,cancel;const signal=deps.signal;
    if(signal?.aborted)return Promise.reject(fault('stopped',{permanent:true}));
    return Promise.race([Promise.resolve().then(fn),new Promise((_,no)=>{cancel=()=>no(fault('stopped',{permanent:true}));
      signal?.addEventListener('abort',cancel,{once:true});timer=T.setTimeout(()=>no(onTimeout()),ms);})])
      .finally(()=>{T.clearTimeout(timer);if(cancel)signal?.removeEventListener('abort',cancel);});}
  // A call that hangs may be waiting on an approval prompt: never retry it in this process.
  async function call(args){
    let r;try{r=await timed(()=>mcp.callTool({serverName:c.serverName,toolName:f.toolName,arguments:args}),callMs,()=>fault('needs-permission',{permanent:true}));}
    catch(e){if(e.tag)throw e;const m=String(e?.message??'');
      throw fault(expired.test(m)?'delta-expired':denied.test(m)?'needs-permission':'mcp-call-failed',{permanent:!expired.test(m)&&denied.test(m)});}
    try{return graphPage(r);}
    catch{const text=String(replyText(r)??'');if(expired.test(text))throw fault('delta-expired');
      if(denied.test(text))throw fault('needs-permission',{permanent:true});
      throw fault(!r||r.isError||r.result?.isError?'mcp-error':'not-a-graph-page');}
  }
  return async(commit,s)=>{
    s.scope='calendar';s.windowDays=days;
    if(!/^[a-z][a-z0-9-]{0,31}$/.test(f.name))throw fault('invalid-feed',{permanent:true});
    if(f.scope!=='calendar')throw fault('unsupported-feed',{permanent:true});
    if(typeof f.route!=='string'||!/^\/[A-Za-z0-9/._-]+$/.test(f.route)||f.deltaLinkArg!==f.nextLinkArg||!Number.isInteger(days)||days<1||days>14)
      throw fault('calendar-arguments',{permanent:true});
    if(!['list','listTools','callTool'].every(k=>typeof mcp?.[k]==='function'))throw fault('mcp-unavailable',{permanent:true});
    // P5 passed from an idle session; a busy session is already awake, so wait for idle.
    if(deps.metadata){const [p,a]=await timed(()=>Promise.all([deps.metadata.isProcessing(),deps.metadata.activity()]),5000,()=>fault('metadata-timeout'));
      if(p?.processing||(a?.needsCompute??a?.hasActiveWork)){s.lastSkip='busy';return 30000;}}
    if(!admitted){
      const v=await timed(()=>mcp.list(),callMs,()=>fault('mcp-timeout')),server=(v?.servers??[]).find(x=>x?.name===c.serverName);
      if(!server||server.status!=='connected')throw fault('mcp-server-unavailable');
      const t=await timed(()=>mcp.listTools({serverName:c.serverName}),callMs,()=>fault('mcp-timeout')),list=t?.tools??t;
      if(!Array.isArray(list)||!list.some(x=>x?.name===f.toolName))throw fault('unproven-tool',{permanent:true});
      admitted=true;}
    const win=calendarWindow(clock(),days),old=state.watermarks.workiqDelta?.[f.name],arg=f.deltaLinkArg;
    // A new UTC day moves the window: reseed instead of resuming the old window's cursor.
    let cursor=old&&old.day===win.day&&old.windowDays===days?old.deltaLink:null;
    if(cursor)try{graphRoute(cursor,f.route);}catch{cursor=null;}
    const seed=f.route+'?'+new URLSearchParams({startDateTime:win.startDateTime,endDateTime:win.endDateTime});
    let out;try{out=await deltaRound(a=>{let rel;try{rel=graphRoute(a[arg],f.route);}catch(e){throw fault(e.message);}return call({...a,[arg]:rel});},
      {...f.arguments,[arg]:seed},cursor,arg,arg);}
    catch(e){
      if(e.tag==='delta-expired'&&cursor)commit([],w=>{if(w.workiqDelta)delete w.workiqDelta[f.name];});
      throw e.tag?e:fault(['invalid-delta-page','invalid-delta-cursor','delta-page-cap'].includes(e.message)?e.message:'delta-failed');}
    const now=new Date(clock()).toISOString(),events=[];
    if(cursor)for(const x of out.items){
      if(!x||typeof x.id!=='string'||!x.id){s.skipped=(s.skipped??0)+1;continue;}
      const lm=typeof x.lastModifiedDateTime==='string'&&Number.isFinite(Date.parse(x.lastModifiedDateTime))?x.lastModifiedDateTime:null;
      const ver=x.changeKey??lm??(x['@removed']?'removed:':'seen:')+sha(out.link).slice(0,16),id=part(x.id,128);
      events.push({source:'m365-delta',kind:'delta',eventKey:`m365-delta:${f.name}:${id}:${part(ver,64)}`,
        occurredAt:lm??now,occurrenceObserved:!!lm,ref:{feed:f.name,itemId:id}});
    }
    commit(events,w=>{(w.workiqDelta??={})[f.name]={deltaLink:out.link,day:win.day,windowDays:days};});
    s.seeded=!cursor;s.lastPages=out.pages;s.lastItems=out.items.length;s.lastSkip=null;
  };
}
export function createAdapter(ctx){const c=ctx.config.adapters.workiqDelta;
  return group('workiq-delta',c.feeds.map(f=>poll('m365:'+f.name,ctx,feedPoll(ctx,f),{period:c.pollSec*1000})));}
