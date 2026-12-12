import {createHash} from 'node:crypto';
import {redact,clean} from '../lib/events.mjs';import {fault} from '../lib/poll.mjs';import {socketPath,bindSocket,closeSocket} from '../lib/socket.mjs';
export {socketPath,ownedSocket} from '../lib/socket.mjs';
// A ref key that names a credential has its whole value withheld: short secrets (a Basic pair, a PIN) slip past pattern redaction.
const sensitive=/^(?:auth|pwd|passwd)$|authori[sz]ation|token|secret|password|cookie|api[-_]?key|credential|bearer|private[-_]?key/i;
// Replies queued for a client that does not read are capped; past this the client is dropped.
const maxQueuedBytes=65536;
// Keys that redaction or cleaning would alter (tokens, UUIDs, long hex, control characters) are replaced by a
// stable digest: the secret never reaches state, and distinct keys such as job-<uuid> stay distinct for dedupe.
// A caller-supplied "h-<32 hex>" key is itself redacted, so it is hashed too and cannot collide with a digest.
export function webhookKey(raw){
  if(redact(raw)===raw&&clean(raw,248)===raw)return raw;
  return 'h-'+createHash('sha256').update(raw).digest('hex').slice(0,32);
}
export function parseLine(line,c,now){
  const x=JSON.parse(line),flat=x?.ref??{};if(x?.source!=='webhook'||typeof x.eventKey!=='string'||!x.eventKey.trim()||
    x.eventKey.length>248||x.summary!==undefined&&typeof x.summary!=='string'||x.urgent!==undefined&&typeof x.urgent!=='boolean'||
    !flat||typeof flat!=='object'||Array.isArray(flat)||Object.keys(flat).length>8)throw fault('invalid-trigger');
  const ref=Object.create(null);for(const [k,v] of Object.entries(flat)){
    if(!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(k)||redact(k)!==k||!((typeof v==='string'&&v.length<=128)||Number.isFinite(v)))throw fault('invalid-ref');
    ref[k]=sensitive.test(k)?'[redacted]':typeof v==='string'?clean(redact(v),128):v;}
  const date=x.occurredAt===undefined?now:typeof x.occurredAt==='string'?Date.parse(x.occurredAt):NaN;if(!Number.isFinite(date))throw fault('invalid-time');
  return {source:'webhook',kind:'trigger',eventKey:'webhook:'+webhookKey(x.eventKey),occurredAt:new Date(date).toISOString(),
    summary:clean(redact(x.summary??''),120),ref,urgent:x.urgent===true&&c.schedule.urgent.some(m=>m.source==='webhook'&&(!m.kind||m.kind==='trigger'))};
}
export function createAdapter({config,clock,emit,deps,log}){
  const c=config.adapters.socket,p=socketPath(deps.files,deps.sessionId,c.path,deps.home),connections=new Set();let server,identity,closing=false,recent=[];
  const s={name:'unix-socket',state:'seeding',path:p,listening:false,emitted:0,deduped:0,rejected:0,lastError:null};
  function serve(client){if(closing||connections.size>=8){client.destroy();return;}connections.add(client);client.setTimeout(10000,()=>client.destroy());
    client.on('close',()=>connections.delete(client));client.on('error',()=>client.destroy());let tail=Buffer.alloc(0),busy=false,ended=false;
    // Reading stays paused until a reply that hit backpressure drains, so a client that never reads cannot grow the queue.
    async function reply(x){const ok=client.write(JSON.stringify(x)+'\n');
      if(client.writableLength>maxQueuedBytes){client.destroy();return false;}
      if(!ok)await new Promise(done=>{const f=()=>{client.off('drain',f);client.off('close',f);done();};client.on('drain',f);client.on('close',f);});
      return !client.destroyed;}
    // After the client half-closes, end our side once every reply is written; an unterminated last line is refused.
    function finish(){if(client.destroyed)return;if(!tail.length){client.end();return;}s.rejected++;tail=Buffer.alloc(0);
      client.end(JSON.stringify({ok:false,error:'unterminated-line'})+'\n');}
    client.on('end',()=>{ended=true;if(!busy)finish();});
    client.on('data',async chunk=>{client.pause();busy=true;
      try{let data=Buffer.concat([tail,chunk]);tail=Buffer.alloc(0);for(;;){const i=data.indexOf(10);
        // Limits are checked in bytes before any decoding.
        if((i<0?data.length:i)>c.maxLineBytes){s.rejected++;client.destroy();return;}
        if(i<0){tail=Buffer.from(data);return;}
        let out;try{const now=clock();recent=recent.filter(t=>t>now-60000);if(recent.length>=c.maxEventsPerMinute)throw fault('rate-limit');recent.push(now);
          const event=parseLine(new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(0,i)),config,now),v=emit(event);
          if(v.rejected)throw fault('invalid-event');await deps.checkpoint();if(closing)return;
          s.emitted+=v.accepted;s.deduped+=v.duplicate;s.lastEventAt=new Date(now).toISOString();
          out=v.duplicate?{ok:true,duplicate:true,eventKey:event.eventKey}:{ok:true,eventKey:event.eventKey};
        }catch(e){s.rejected++;out={ok:false,error:e.tag??'invalid-line'};}
        if(closing||!await reply(out))return;data=data.subarray(i+1);
      }}finally{busy=false;if(!closing&&!client.destroyed){if(ended)finish();else client.resume();}}
    });}
  async function start(){if(closing)return;
    const b=await bindSocket({path:p,files:deps.files,home:deps.home,custom:c.path,onConnection:serve,closing:()=>closing});
    if(!b)return;server=b.server;identity=b.identity;if(closing){stop();return;}s.listening=true;s.state='ok';
    log('info','unix-socket','listening on '+p);
    server.on('error',e=>{s.lastError=e.code;s.state='error';log('error','unix-socket',e.code);});
  }
  function stop(){closing=true;for(const x of connections)x.destroy();const e=closeSocket(server,p,identity);if(e)log('warn','unix-socket',e);s.listening=false;}
  return {name:s.name,start,stop,status:()=>({...s})};
}
