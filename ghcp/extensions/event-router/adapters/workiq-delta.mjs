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
const httpAuth=/\bHTTP(?:\/[\d.]+)?\s*40[13]\b|\bstatus(?:\s*code)?[\s:=]*40[13]\b|\b40[13]\s*(?:forbidden|unauthori[sz]ed)\b/i;
const authStatus=v=>v===401||v===403||v==='401'||v==='403';
// Error fields of a reply that carried no Graph page: only error-shaped keys and their wrappers are read, never `value`
// items, and nothing read here is kept.
const errorKeys=new Set(['error','errors','innerError','innererror','details','code','message','status','statusCode','reason']);
const wrapKeys=new Set(['result','results','data','response','body','structuredContent']);
function errorFields(v,out=[],depth=0,inError=false){
  if(depth>6||v==null||out.length>=32)return out;
  if(typeof v==='string'){if(inError)out.push(v.slice(0,512));else try{errorFields(JSON.parse(v),out,depth+1,false);}catch{}return out;}
  if(typeof v==='number'){if(inError)out.push(v);return out;}
  if(Array.isArray(v)){for(const x of v.slice(0,8))errorFields(x,out,depth+1,inError);return out;}
  if(typeof v!=='object')return out;
  for(const [k,x] of Object.entries(v))if(errorKeys.has(k))errorFields(x,out,depth+1,true);else if(wrapKeys.has(k))errorFields(x,out,depth+1,inError);
  return out;
}
function verdict(signals,op){const text=signals.filter(x=>typeof x==='string');
  if(op==='callTool'&&(signals.includes(410)||text.some(x=>expired.test(x))))return fault('delta-expired');
  if(signals.some(x=>x===-32001||authStatus(x))||text.some(x=>timedOut.test(x)||denied.test(x)||httpAuth.test(x)))return fault('needs-permission',{permanent:true});
  return null;}
// One rule for every MCP operation: a timeout (the local 30 s timer or one the SDK reports), a permission or consent
// error, or HTTP 401/403 may be an approval prompt, so the feed stops for the process lifetime. Other failures are retried.
export function classify(e,op){
  if(e?.tag)return e;
  const signals=[String(e?.message??e??''),...[e?.code,e?.status,e?.statusCode,e?.response?.status,e?.data?.status,e?.data?.statusCode]
    .filter(x=>typeof x==='string'||typeof x==='number'),...errorFields(e?.data)];
  return verdict(signals,op)??fault(op==='callTool'?'mcp-call-failed':'mcp-discovery-failed');
}
// The same rule for a call_function reply that is not a Graph page, such as an isError reply with empty content.
// JSON text is read only through its error fields, so item fields never match; plain text is an error message.
export function classifyReply(r){
  const text=replyText(r);let json=null;
  if(typeof text==='string')try{json=JSON.parse(text);}catch{}
  const body=json!==null&&typeof json==='object'?errorFields(json):typeof text==='string'?[text]:[];
  return verdict([...body,...errorFields(r)],'callTool')??fault(!r||r.isError||r.result?.isError?'mcp-error':'not-a-graph-page');
}
export function feedPoll({config,state,deps,clock},f){
  const c=config.adapters.workiqDelta,T=deps.timers??globalThis,days=f.windowDays??7,mcp=deps.mcp,meta=deps.metadata;let admitted=false;
  function timed(fn,ms,onTimeout){let timer,cancel;const signal=deps.signal;
    if(signal?.aborted)return Promise.reject(fault('stopped',{permanent:true}));
    return Promise.race([Promise.resolve().then(fn),new Promise((_,no)=>{cancel=()=>no(fault('stopped',{permanent:true}));
      signal?.addEventListener('abort',cancel,{once:true});timer=T.setTimeout(()=>no(onTimeout()),ms);})])
      .finally(()=>{T.clearTimeout(timer);if(cancel)signal?.removeEventListener('abort',cancel);});}
  async function op(name,fn){try{return await timed(fn,callMs,()=>fault('needs-permission',{permanent:true}));}catch(e){throw classify(e,name);}}
  // P5 passed from an idle session. Before each discovery call and before every page, require affirmative idle; anything else defers.
  async function gate(){let p,a;
    try{[p,a]=await timed(()=>Promise.all([meta.isProcessing(),meta.activity()]),metaMs,()=>fault('metadata-timeout'));}
    catch(e){if(e.tag==='stopped')throw e;throw fault('idle-unknown',{defer:true});}
    const v=[p?.processing,a?.hasActiveWork,a?.needsCompute];
    if(v.includes(true))throw fault('busy',{defer:true});if(!v.every(x=>x===false))throw fault('idle-unknown',{defer:true});}
  async function call(args){
    const r=await op('callTool',()=>mcp.callTool({serverName:c.serverName,toolName:P5.toolName,arguments:args}));
    try{return graphPage(r);}catch{throw classifyReply(r);}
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
        await gate();const t=await op('listTools',()=>mcp.listTools({serverName:c.serverName})),list=t?.tools??t;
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
