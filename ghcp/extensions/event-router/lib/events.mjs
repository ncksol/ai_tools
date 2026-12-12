export const redact=s=>String(s).replace(/authorization\s*:[^\r\n,;}]*|\bbearer\s+\S+|\b(?:gh[a-z]_|github_pat_)[a-z\d_]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b(?:[a-f\d]{32,}|[A-Za-z\d+/=_-]{32,})\b/gi,'[redacted]');
export const clean=(s,n)=>String(s).replace(/[\p{Cc}\p{Cf}\s]+/gu,' ').trim().slice(0,n);
const keys=new Set(['recId','activityType','sessionId','repo','type','reason','number','threadId','project','prId','role','changes','feed','itemId','adapter','errorClass']);
export function normalize(x,c,at){
  if(!x||typeof x.source!=='string'||!/^[a-z][a-z0-9-]*$/.test(x.source)||typeof x.kind!=='string'||!/^[a-z][a-z-]*$/.test(x.kind)||
     typeof x.eventKey!=='string'||!x.eventKey.startsWith(x.source+':')||x.eventKey.length>256||/[\p{Cc}\p{Cf}]/u.test(x.eventKey)||
     typeof x.occurredAt!=='string'||!Number.isFinite(Date.parse(x.occurredAt))||!x.ref||typeof x.ref!=='object'||Array.isArray(x.ref))throw Error('event-shape');
  const ref=Object.create(null);for(const [k,v] of Object.entries(x.ref)){
    if(x.source!=='webhook'&&!keys.has(k))continue;
    if(typeof v==='number'&&Number.isFinite(v))ref[k]=v;
    // Graph item ids often pass 128 characters; m365-delta keeps them whole so the watcher can resolve them.
    else if(typeof v==='string')ref[k]=clean(v,x.source==='m365-delta'&&k==='itemId'?512:128);
    else if(k==='changes'&&Array.isArray(v)&&v.every(s=>['new','commit','comment','thread-status'].includes(s)))ref[k]=v;
    else throw Error('ref-shape');
  }
  return {source:x.source,kind:x.kind,eventKey:x.eventKey,occurredAt:new Date(x.occurredAt).toISOString(),detectedAt:new Date(at).toISOString(),occurrenceObserved:x.occurrenceObserved!==false,
    ...(x.account?{account:clean(x.account,32)}:{}),ref,summary:clean(redact(x.summary??''),200),urgent:x.urgent===true,
    ...(c.includeTitles&&typeof x.title==='string'?{title:clean(redact(x.title),80)}:{})};
}
