// One Graph delta round: follow @odata.nextLink (including empty pages) until a page carries only @odata.deltaLink.
// Every item must carry an id, and with `route` every link (the terminal one included) must stay on it, before the
// caller commits anything; a failure leaves the stored cursor where it was.
export async function deltaRound(read,args,cursor,deltaArg,nextArg,{maxPages=100,route=null}={}){
  let input=cursor?{...args,[deltaArg]:cursor}:{...args};
  const items=[],visited=new Set();
  for(let pages=1;;pages++){
    const r=await read(input);
    if(!Array.isArray(r?.value))throw Error('invalid-delta-page');
    for(const item of r.value){if(!item||typeof item!=='object'||typeof item.id!=='string'||!item.id)throw Error('invalid-delta-item');items.push(item);}
    const n=r['@odata.nextLink'],d=r['@odata.deltaLink'];
    if(typeof d==='string'&&d&&!n){if(route)graphRoute(d,route);return {items,link:d,pages};}
    if(typeof n!=='string'||!n||d||visited.has(n))throw Error('invalid-delta-cursor');
    if(route)graphRoute(n,route);
    if(pages>=maxPages)throw Error('delta-page-cap');
    visited.add(n);input={...args,[nextArg]:n};
  }
}
// Affirmative idle before any WorkIQ dispatch: both metadata answers present and false. Missing or malformed means busy.
export const affirmativeIdle=(p,a)=>p?.processing===false&&a?.hasActiveWork===false&&a?.needsCompute===false;
// The router's own send rule (and the probe's P4 delivery check): needsCompute, or hasActiveWork on a runtime without it.
export const sendIdle=(p,a)=>p?.processing===false&&(a?.needsCompute??a?.hasActiveWork)===false;
// WorkIQ's call_function takes a Graph-relative URL. Convert returned links to that form, as the probe did,
// and refuse any continuation that leaves the seeded route.
export function graphRoute(link,route){
  if(typeof link!=='string'||!link)throw Error('invalid-delta-cursor');
  let rel=link.startsWith('https://graph.microsoft.com/')?link.slice('https://graph.microsoft.com'.length):link;
  rel=rel.replace(/^\/(?:v1\.0|beta)(?=\/)/,'');
  if(rel.split('?')[0]!==route||!rel.includes('?')||rel.includes('#'))throw Error('unverified-delta-cursor');
  return rel;
}
// WorkIQ wraps the Graph page in varying envelopes; this is the parser the runtime probe proved for the calendar feed.
const wrappers=['result','results','data','response','body','value'];
function find(v,depth=0){
  if(depth>5||v==null)return null;
  if(typeof v==='string'){try{return find(JSON.parse(v),depth+1);}catch{return null;}}
  if(Array.isArray(v))return v.length===1?find(v[0],depth+1):null;
  if(typeof v!=='object')return null;
  if(Array.isArray(v.value))return v;
  for(const k of wrappers){const f=find(v[k],depth+1);if(f)return f;}
  return null;
}
export const replyText=x=>{const r=x?.result&&typeof x.result==='object'&&('content' in x.result||'structuredContent' in x.result)?x.result:x;
  return r?.content?.find?.(b=>b?.type==='text')?.text;};
export function graphPage(reply){
  if(!reply||reply.isError||reply.result?.isError)throw Error('mcp-error');
  const x=reply.result&&typeof reply.result==='object'&&('content' in reply.result||'structuredContent' in reply.result)?reply.result:reply;
  const page=find(x.structuredContent)??find(replyText(x))??(Array.isArray(x.value)?x:null);
  if(!page)throw Error('not-a-graph-page');
  return page;
}
