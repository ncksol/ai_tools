import fs from 'node:fs';import path from 'node:path';import net from 'node:net';import {createHash} from 'node:crypto';
import {redact,clean} from '../lib/events.mjs';import {fault} from '../lib/poll.mjs';
export function socketPath(files,id,custom,home){const p=custom??path.join(files,'event-router.sock');
  if(custom||Buffer.byteLength(p)<=103)return p;return path.join(home,'.copilot/event-router',id+'.sock');}
export function ownedSocket(p,uid=process.getuid()){const s=fs.lstatSync(p,{throwIfNoEntry:false});
  if(s&&(!s.isSocket()||s.uid!==uid))throw fault('socket-path-occupied');return s??null;}
function same(p,s){const a=ownedSocket(p);return a&&s&&a.dev===s.dev&&a.ino===s.ino;}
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
    ref[k]=typeof v==='string'?clean(redact(v),128):v;}
  const date=x.occurredAt===undefined?now:typeof x.occurredAt==='string'?Date.parse(x.occurredAt):NaN;if(!Number.isFinite(date))throw fault('invalid-time');
  return {source:'webhook',kind:'trigger',eventKey:'webhook:'+webhookKey(x.eventKey),occurredAt:new Date(date).toISOString(),
    summary:clean(redact(x.summary??''),120),ref,urgent:x.urgent===true&&c.schedule.urgent.some(m=>m.source==='webhook'&&(!m.kind||m.kind==='trigger'))};
}
export function createAdapter({config,clock,emit,deps,log}){
  const c=config.adapters.socket,p=socketPath(deps.files,deps.sessionId,c.path,deps.home),connections=new Set();let server,identity,closing=false,recent=[];
  const s={name:'unix-socket',state:'seeding',path:p,listening:false,emitted:0,deduped:0,rejected:0,lastError:null};
  function serve(client){if(closing||connections.size>=8){client.destroy();return;}connections.add(client);client.setTimeout(10000,()=>client.destroy());
    client.on('close',()=>connections.delete(client));client.on('error',()=>client.destroy());let tail=Buffer.alloc(0);
    client.on('data',async chunk=>{client.pause();
      try{let data=Buffer.concat([tail,chunk]);for(;;){const i=data.indexOf(10);
        // Limits are checked in bytes before any decoding.
        if((i<0?data.length:i)>c.maxLineBytes){s.rejected++;client.destroy();return;}
        if(i<0){tail=Buffer.from(data);return;}
        let reply;try{const now=clock();recent=recent.filter(t=>t>now-60000);if(recent.length>=c.maxEventsPerMinute)throw fault('rate-limit');recent.push(now);
          const event=parseLine(new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(0,i)),config,now),v=emit(event);
          if(v.rejected)throw fault('invalid-event');await deps.checkpoint();if(closing)return;
          s.emitted+=v.accepted;s.deduped+=v.duplicate;s.lastEventAt=new Date(now).toISOString();
          reply=v.duplicate?{ok:true,duplicate:true,eventKey:event.eventKey}:{ok:true,eventKey:event.eventKey};
        }catch(e){s.rejected++;reply={ok:false,error:e.tag??'invalid-line'};}
        client.write(JSON.stringify(reply)+'\n');data=data.subarray(i+1);
      }}finally{if(!closing&&!client.destroyed)client.resume();}
    });}
  async function start(){if(closing)return;
    if(Buffer.byteLength(p)>103)throw fault('socket-path-too-long');
    const dir=path.dirname(p),short=path.join(deps.home,'.copilot/event-router');
    if(dir===short&&!c.path)fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const parent=fs.lstatSync(dir),base=fs.realpathSync(deps.files),dest=fs.realpathSync(dir);
    if((dir!==short||c.path)&&(dest!==base&&!dest.startsWith(base+path.sep)))throw fault('socket-outside-files');
    if(!parent.isDirectory()||parent.uid!==process.getuid()||(parent.mode&(dir===short?0o077:0o022)))throw fault('unsafe-socket-parent');
    // Only an owned socket that refuses connections is stale; a live listener or anything else is left alone.
    const old=ownedSocket(p);
    if(old){await new Promise((ok,no)=>{const probe=net.connect(p);probe.setTimeout(1000,()=>{probe.destroy();no(fault('socket-probe-timeout'));});
      probe.once('connect',()=>{probe.destroy();no(fault('socket-in-use'));});probe.once('error',e=>e.code==='ECONNREFUSED'?ok():no(e));});
      if(closing)return;if(!same(p,old))throw fault('socket-changed');fs.unlinkSync(p);}
    server=net.createServer(serve);const mask=process.umask(0o177);
    try{await new Promise((ok,no)=>{server.once('error',no);server.listen(p,ok);});}
    finally{process.umask(mask);}
    identity=ownedSocket(p);if(!identity)throw fault('socket-missing');if(closing){stop();return;}fs.chmodSync(p,0o600);s.listening=true;s.state='ok';
    log('info','unix-socket','listening on '+p);
    server.on('error',e=>{s.lastError=e.code;s.state='error';log('error','unix-socket',e.code);});
  }
  function stop(){closing=true;for(const x of connections)x.destroy();
    if(server?.listening){
      // libuv unlinks pathname sockets on close. Do not close-by-name over a replacement.
      try{if(same(p,identity)){server.close();if(same(p,identity))fs.unlinkSync(p);}else server.unref();}
      catch(e){server.unref();log('warn','unix-socket',e.tag??e.code??e.name);}
    }s.listening=false;}
  return {name:s.name,start,stop,status:()=>({...s})};
}
