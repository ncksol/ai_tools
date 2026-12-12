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
function timed(p,ms){let id;return Promise.race([p,new Promise((_,no)=>{id=setTimeout(()=>no(Error('timeout')),ms);})]).finally(()=>clearTimeout(id));}
async function probe(){
  const lib=name=>import(pathToFileURL(path.join(root,'lib',name)).href);
  const {loadSdk}=await lib('sdk.mjs'),{createSqliteReader}=await lib('guarded-sqlite.mjs');
  const {deltaRound,graphPage,graphRoute}=await lib('delta.mjs');
  const owner=path.resolve(root,'../..'),dir=path.join(owner,'files');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const out=path.join(dir,'event-router-probe.json'),input=path.join(dir,'event-router-probe-input.json');
  const c=fs.existsSync(input)?JSON.parse(fs.readFileSync(input,'utf8')):{};
  const r={pid:process.pid,start:new Date().toISOString(),node:process.version,execPath:process.execPath,url:import.meta.url,
    sqliteCliPresent:fs.existsSync('/usr/bin/sqlite3')};
  const save=()=>{fs.writeFileSync(out+'.new',JSON.stringify(r),{mode:0o600});fs.renameSync(out+'.new',out);};
  async function check(name,fn,ms=30000){try{r[name]={ok:true,value:await timed(Promise.resolve().then(fn),ms)};}
    catch(e){r[name]={ok:false,code:String(e.code??e.message??e.name),timeout:e.message==='timeout'};}save();}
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
    const tick=()=>fs.appendFileSync(path.join(dir,'event-router-probe-term.log'),`${process.pid} ${Date.now()}\n`,{mode:0o600});
    tick();setInterval(tick,100);
  });
  const rpc=session.rpc,meta=()=>Promise.all([rpc.metadata.isProcessing(),rpc.metadata.activity()]);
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
    await check('socket',async()=>{
      let p=path.join(dir,'event-router.sock');
      if(Buffer.byteLength(p)>103){
        const d=path.join(os.homedir(),'.copilot/event-router');fs.mkdirSync(d,{recursive:true,mode:0o700});p=path.join(d,session.sessionId+'.sock');
      }
      const parent=fs.lstatSync(path.dirname(p));
      if(Buffer.byteLength(p)>103||!parent.isDirectory()||parent.uid!==process.getuid()||(parent.mode&0o022))throw Error('unsafe-path');
      if(fs.lstatSync(p,{throwIfNoEntry:false}))throw Error('path-occupied');
      const server=net.createServer(s=>s.end());
      await new Promise((ok,no)=>{server.once('error',no);server.listen(p,ok);});
      try{fs.chmodSync(p,0o600);await new Promise((ok,no)=>{const s=net.connect(p);s.once('end',ok);s.once('error',no);s.resume();});
        return {bytes:Buffer.byteLength(p),mode:fs.statSync(p).mode&0o777};}
      finally{server.close();}
    });
  }
  await check('servers',async()=>(await rpc.mcp.list()).servers.map(({name,status})=>({name,status})));
  if(c.serverName)await check('tools',async()=>{
    const v=await rpc.mcp.listTools({serverName:c.serverName});
    return (v.tools??v).map(({name,description,inputSchema})=>({name,description,inputSchema}));
  });
  if((c.feeds??[]).length>1)throw Error('one-feed-per-probe-reload');
  for(const f of c.feeds??[])await check('feed:'+f.name,async()=>{
    if(!f.operatorConfirmedReadOnly)throw Error('not-approved');
    const [p,a]=await meta();if(p.processing||(a.needsCompute??a.hasActiveWork))throw Error('not-idle');
    const until=Date.now()+30000;
    // With a route, links go back in Graph-relative form and must stay on that route.
    const local=a=>{if(!f.route)return a;const o={...a};
      for(const k of new Set([f.deltaLinkArg,f.nextLinkArg]))if(o[k]!==undefined)o[k]=graphRoute(o[k],f.route);return o;};
    const go=cursor=>deltaRound(async arguments_=>{const left=until-Date.now();if(left<=0)throw Error('timeout');
      return graphPage(await timed(rpc.mcp.callTool({serverName:c.serverName,toolName:f.toolName,arguments:local(arguments_)}),left));
    },f.arguments,cursor,f.deltaLinkArg,f.nextLinkArg);
    const first=await go(null),second=await go(first.link);
    return {seedPages:first.pages,resumePages:second.pages}; // no cursors or Graph items in evidence
  },60000);
  // Select ONE provenance per reload; never send on a normal cron reactivation.
  if(['system','automation-event-router'].includes(c.testSource)&&c.probeNonce&&c.probeNonce!==c.lastNonce){
    await check('delivery',async()=>{
      await sleep(5000);const [p,a]=await meta();
      if(p.processing||(a.needsCompute??a.hasActiveWork))throw Error('not-idle');
      c.lastNonce=c.probeNonce;fs.writeFileSync(input,JSON.stringify(c),{mode:0o600});
      const i=r.events.length,at=Date.now();await session.send({prompt:'event-router probe: reply with the single word ok',mode:'enqueue',source:c.testSource});
      await sleep(30000);return {source:c.testSource,at,events:r.events.slice(i),after:await meta()};
    },65000);
  }
  await Promise.all(jobs);await session.log('event-router probe complete; inspect the local result',{level:'info',ephemeral:true});
}
if(path.basename(root)==='event-router'&&path.basename(path.dirname(root))==='extensions'&&
   path.basename(path.dirname(path.dirname(path.dirname(root))))==='session-state')await probe();
