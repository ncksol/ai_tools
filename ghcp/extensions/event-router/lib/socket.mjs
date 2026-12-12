import fs from 'node:fs';import path from 'node:path';import net from 'node:net';
import {fault} from './poll.mjs';
// Bind and close rules shared by the router's socket adapter and the runtime probe (P8), so the probe tests what production enforces.
export function socketPath(files,id,custom,home){const p=custom??path.join(files,'event-router.sock');
  if(custom||Buffer.byteLength(p)<=103)return p;return path.join(home,'.copilot/event-router',id+'.sock');}
export function ownedSocket(p,uid=process.getuid()){const s=fs.lstatSync(p,{throwIfNoEntry:false});
  if(s&&(!s.isSocket()||s.uid!==uid))throw fault('socket-path-occupied');return s??null;}
export function sameSocket(p,s){const a=ownedSocket(p);return !!(a&&s&&a.dev===s.dev&&a.ino===s.ino);}
// Returns null when `closing()` turns true during the stale-socket probe.
export async function bindSocket({path:p,files,home,custom=null,onConnection,closing=()=>false}){
  if(Buffer.byteLength(p)>103)throw fault('socket-path-too-long');
  const dir=path.dirname(p),fallback=dir===path.join(home,'.copilot/event-router')&&!custom;
  if(fallback)fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const parent=fs.lstatSync(dir),base=fs.realpathSync(files),dest=fs.realpathSync(dir);
  if(!fallback&&dest!==base&&!dest.startsWith(base+path.sep))throw fault('socket-outside-files');
  if(!parent.isDirectory()||parent.uid!==process.getuid()||(parent.mode&(fallback?0o077:0o022)))throw fault('unsafe-socket-parent');
  // Only an owned socket that refuses connections is stale; a live listener or anything else is left alone.
  const old=ownedSocket(p);
  if(old){await new Promise((ok,no)=>{const probe=net.connect(p);probe.setTimeout(1000,()=>{probe.destroy();no(fault('socket-probe-timeout'));});
      probe.once('connect',()=>{probe.destroy();no(fault('socket-in-use'));});probe.once('error',e=>e.code==='ECONNREFUSED'?ok():no(e));});
    if(closing())return null;if(!sameSocket(p,old))throw fault('socket-changed');fs.unlinkSync(p);}
  // allowHalfOpen: a one-shot client (`printf … | nc -U`) half-closes after its line and still gets the reply.
  // A 16 KiB high-water mark makes write() report backpressure well below the adapter's 64 KiB queue cap (Node 24 defaults to 64 KiB).
  const server=net.createServer({allowHalfOpen:true,highWaterMark:16384},onConnection),mask=process.umask(0o177);
  try{await new Promise((ok,no)=>{server.once('error',no);server.listen(p,ok);});}
  finally{process.umask(mask);}
  let identity=null;
  try{identity=ownedSocket(p);if(!identity)throw fault('socket-missing');fs.chmodSync(p,0o600);return {server,identity};}
  catch(e){
    // Leave no listener behind for a retry to collide with. Close removes the path by name, so only when it is still ours or gone.
    if(identity)closeSocket(server,p,identity);else if(!fs.lstatSync(p,{throwIfNoEntry:false}))server.close();else server.unref();
    throw e;}
}
// libuv unlinks pathname sockets on close. Never close-by-name over a replacement.
export function closeSocket(server,p,identity){
  if(!server?.listening)return null;
  try{if(sameSocket(p,identity)){server.close();if(sameSocket(p,identity))fs.unlinkSync(p);}else server.unref();return null;}
  catch(e){server.unref();return e.tag??e.code??e.name;}
}
