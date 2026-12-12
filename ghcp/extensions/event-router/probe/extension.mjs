import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
// Runtime probe: installed with `install.mjs --probe` as the session's extension.mjs. Results stay in the session's files directory.
const exec=promisify(execFile),sleep=ms=>new Promise(r=>setTimeout(r,ms));
const root=path.dirname(fileURLToPath(import.meta.url));
// Takes a thunk so an exhausted budget rejects before anything is dispatched.
function timed(fn,ms){if(!(ms>0))return Promise.reject(Error('timeout'));let id;
  return Promise.race([Promise.resolve().then(fn),new Promise((_,no)=>{id=setTimeout(()=>no(Error('timeout')),ms);})]).finally(()=>clearTimeout(id));}
// Private probe I/O never follows a symlink: the directory and input must be ours (lstat/fstat), writes use O_NOFOLLOW/O_EXCL.
const {O_RDONLY,O_WRONLY,O_CREAT,O_EXCL,O_APPEND,O_NOFOLLOW}=fs.constants,uid=process.getuid();
export function privateDir(d){fs.mkdirSync(d,{recursive:true,mode:0o700});const s=fs.lstatSync(d);
  if(!s.isDirectory()||s.uid!==uid||(s.mode&0o022))throw Error('unsafe-probe-dir');}
export function readPrivate(file){let fd;try{fd=fs.openSync(file,O_RDONLY|O_NOFOLLOW);}catch(e){if(e.code==='ENOENT')return null;throw Error('unsafe-probe-input');}
  try{const s=fs.fstatSync(fd);if(!s.isFile()||s.uid!==uid||(s.mode&0o077))throw Error('unsafe-probe-input');return fs.readFileSync(fd,'utf8');}
  finally{fs.closeSync(fd);}}
// rename() replaces the directory entry itself, so a symlink at the destination is replaced, never followed.
export function writePrivate(file,text){const tmp=file+'.new';try{fs.unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')throw e;}
  const fd=fs.openSync(tmp,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0o600);try{fs.writeFileSync(fd,text);}finally{fs.closeSync(fd);}
  fs.renameSync(tmp,file);}
export function appendPrivate(file){const fd=fs.openSync(file,O_WRONLY|O_APPEND|O_CREAT|O_NOFOLLOW,0o600),s=fs.fstatSync(fd);
  if(!s.isFile()||s.uid!==uid){fs.closeSync(fd);throw Error('unsafe-probe-log');}return fd;}
// Evidence keeps a stable class, never an arbitrary RPC message.
export function errorClass(e){if(e?.code!==undefined&&e?.code!==null)return String(e.code).replace(/[^\w.-]/g,'').slice(0,48)||'error';
  const m=String(e?.message??'');return /^[a-z][a-z0-9-]{0,47}$/.test(m)?m:/^[A-Za-z]{1,32}$/.test(e?.name??'')?e.name:'Error';}
// One operator-approved feed: seed, then resume, within 30 s, with affirmative idle before every page.
export async function feedCheck(f,{serverName,callTool,idle,delta,now=Date.now}){
  if(f?.operatorConfirmedReadOnly!==true)throw Error('not-approved');
  const {deltaRound,graphPage,graphRoute}=delta,until=now()+30000;
  const left=()=>{const v=until-now();if(v<=0)throw Error('timeout');return v;};
  // With a route, links go back in Graph-relative form and must stay on that route.
  const local=a=>{if(!f.route)return a;const o={...a};
    for(const k of new Set([f.deltaLinkArg,f.nextLinkArg]))if(o[k]!==undefined)o[k]=graphRoute(o[k],f.route);return o;};
  const go=cursor=>deltaRound(async a=>{await timed(idle,left());
    return graphPage(await timed(()=>callTool({serverName,toolName:f.toolName,arguments:local(a)}),left()));
  },f.arguments,cursor,f.deltaLinkArg,f.nextLinkArg,{route:f.route||null});
  const first=await go(null),second=await go(first.link);
  return {seedPages:first.pages,resumePages:second.pages}; // no cursors or Graph items in evidence
}
// Resolves only when `pred` accepts the runtime's metadata answers.
export async function idleCheck(meta,pred){const [p,a]=await meta();if(!pred(p,a))throw Error('not-idle');}
async function probe(){
  const lib=name=>import(pathToFileURL(path.join(root,'lib',name)).href);
  const {loadSdk}=await lib('sdk.mjs'),{createSqliteReader}=await lib('guarded-sqlite.mjs');
  const {deltaRound,graphPage,graphRoute,affirmativeIdle,sendIdle}=await lib('delta.mjs'),{socketPath,bindSocket,closeSocket}=await lib('socket.mjs');
  const owner=path.resolve(root,'../..'),dir=path.join(owner,'files');
  privateDir(dir);
  const out=path.join(dir,'event-router-probe.json'),input=path.join(dir,'event-router-probe-input.json');
  // An unsafe or unreadable input runs only the basic checks and records why.
  let c={},inputError=null;try{const raw=readPrivate(input);if(raw!==null)c=JSON.parse(raw);}catch(e){inputError=errorClass(e);}
  const r={pid:process.pid,start:new Date().toISOString(),node:process.version,execPath:process.execPath,url:import.meta.url,
    sqliteCliPresent:fs.existsSync('/usr/bin/sqlite3'),...(inputError?{input:inputError}:{})};
  const save=()=>writePrivate(out,JSON.stringify(r));
  async function check(name,fn,ms=30000){try{r[name]={ok:true,value:await timed(fn,ms)};}
    catch(e){r[name]={ok:false,code:errorClass(e),timeout:e.message==='timeout'};}save();}
  const req=c.requestEnv?[c.requestEnv]:[];
  if(req.some(k=>!/^[_A-Za-z][_A-Za-z0-9]*$/.test(k)))throw Error('invalid-env-name');
  const {joinSession}=await loadSdk();let session;
  const joinWatch=setTimeout(()=>{r.join='timeout';save();},60000);
  try{session=await joinSession({requestedEnvironmentVariables:req,tools:{definitions:[{
    name:'event_router_probe_result',description:'Read local probe outcomes',parameters:{type:'object',properties:{}},
    skipPermission:true,handler:async()=>JSON.stringify(r)}]}});r.join='resolved';}
  catch(e){r.join='rejected';save();throw e;}finally{clearTimeout(joinWatch);}
  if(session.sessionId!==path.basename(owner)||(session.workspacePath&&fs.realpathSync(session.workspacePath)!==fs.realpathSync(owner)))throw Error('wrong-session');
  Object.assign(r,{sessionId:session.sessionId,workspacePath:session.workspacePath,events:[]});save();
  for(const t of ['user.message','assistant.turn_start','session.idle'])session.on(t,()=>{r.events.push([t,Date.now()]);save();});
  if(c.measureTerm)process.once('SIGTERM',()=>{
    let fd;try{fd=appendPrivate(path.join(dir,'event-router-probe-term.log'));}catch{return;}
    const tick=()=>fs.writeSync(fd,`${process.pid} ${Date.now()}\n`);
    tick();setInterval(tick,100);
  });
  const rpc=session.rpc,meta=()=>Promise.all([rpc.metadata.isProcessing(),rpc.metadata.activity()]);
  // WorkIQ pages need the strict rule; P4 delivery uses the router's own send rule, which accepts a runtime without needsCompute.
  const idle=()=>idleCheck(meta,affirmativeIdle),deliveryIdle=()=>idleCheck(meta,sendIdle);
  await check('metadata',meta);
  await check('nodeSqlite',async()=>typeof (await import('node:sqlite')).DatabaseSync==='function');
  const nc=path.join(os.homedir(),'Library/Group Containers/group.com.apple.usernoted/db2/db');
  for(const [db,file,sql] of [['usernoted',nc,'SELECT max(rec_id) FROM record'],
    ['copilot',path.join(os.homedir(),'.copilot/data.db'),'SELECT count(*) FROM activity_items']]){
    for(const backend of ['node','cli'])await check(db+backend,async()=>{
      const reader=createSqliteReader({backend,sqlite3Path:'/usr/bin/sqlite3'});
      try{if(!await reader.read(file,h=>h.all(sql)))throw Error('db-unavailable');return reader.lastPath;}
      finally{reader.close();}
    });
  }
  const jobs=[];
  jobs.push(check('directoryWatch',async()=>{
    let count=0;const w=fs.watch(path.dirname(nc),(_,name)=>{if(['db','db-wal'].includes(name))count++;});
    try{await sleep(120000);return count;}finally{w.close();}
  },125000));
  const {httpRead}=await lib('http.mjs');
  for(const host of ['api.github.com','dev.azure.com']){
    await check(host,async()=>(await httpRead(null)(`https://${host}`,{method:'HEAD'})).status);
    if(!r[host].ok)await check('handle:'+host,async()=>(await httpRead(session.fetch)(`https://${host}`,{method:'HEAD'})).status);
  }
  for(const [cmd,args] of [['gh',['auth','token','--hostname','github.com',...(c.ghUser?['--user',c.ghUser]:[])]],
    ['az',['account','get-access-token','--resource','499b84ac-1321-427f-aa17-267ca6975798',...(c.tenantId?['--tenant',c.tenantId]:[]),'-o','json']]]){
    if(c.checkApprovedCli===true)await check(cmd,async()=>{await exec(cmd,args,{timeout:cmd==='gh'?5000:30000,maxBuffer:65536});return {exit:0};});
  }
  if(c.socketProbe){
    // The router's own bind, ownership, mode and close rules, so P8 measures exactly what production enforces.
    await check('socket',async()=>{
      const home=os.homedir(),p=socketPath(dir,session.sessionId,null,home),b=await bindSocket({path:p,files:dir,home,onConnection:s=>s.end()});
      try{await new Promise((ok,no)=>{const s=net.connect(p);s.once('end',ok);s.once('error',no);s.resume();});
        return {bytes:Buffer.byteLength(p),fallback:path.dirname(p)!==dir,mode:fs.lstatSync(p).mode&0o777};}
      finally{const e=closeSocket(b.server,p,b.identity);if(e)r.socketClose=e;}
    });
  }
  await check('servers',async()=>(await rpc.mcp.list()).servers.map(({name,status})=>({name,status})));
  if(c.serverName)await check('tools',async()=>{
    const v=await rpc.mcp.listTools({serverName:c.serverName});
    return (v.tools??v).map(({name,description,inputSchema})=>({name,description,inputSchema}));
  });
  if((c.feeds??[]).length>1)throw Error('one-feed-per-probe-reload');
  for(const f of c.feeds??[])await check('feed:'+f?.name,()=>feedCheck(f,{serverName:c.serverName,
    callTool:a=>rpc.mcp.callTool(a),idle,delta:{deltaRound,graphPage,graphRoute}}),60000);
  // Select ONE provenance per reload; never send on a normal cron reactivation.
  if(['system','automation-event-router'].includes(c.testSource)&&c.probeNonce&&c.probeNonce!==c.lastNonce){
    await check('delivery',async()=>{
      await sleep(5000);await deliveryIdle();
      c.lastNonce=c.probeNonce;writePrivate(input,JSON.stringify(c));
      const i=r.events.length,at=Date.now();await session.send({prompt:'event-router probe: reply with the single word ok',mode:'enqueue',source:c.testSource});
      await sleep(30000);return {source:c.testSource,at,events:r.events.slice(i),after:await meta()};
    },65000);
  }
  await Promise.all(jobs);await session.log('event-router probe complete; inspect the local result',{level:'info',ephemeral:true});
}
if(path.basename(root)==='event-router'&&path.basename(path.dirname(root))==='extensions'&&
   path.basename(path.dirname(path.dirname(path.dirname(root))))==='session-state')await probe();
