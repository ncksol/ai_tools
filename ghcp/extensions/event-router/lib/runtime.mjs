import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {fileURLToPath} from 'node:url';
import {installedPaths,loadConfig,requested} from './config.mjs';import {stateStore} from './state.mjs';
import {createRouter} from './router.mjs';import {tools} from './tools.mjs';import {executor} from './exec.mjs';
import {createReader} from './sqlite.mjs';import {redact} from './events.mjs';import {httpRead} from './http.mjs';import {socketPath} from './socket.mjs';
export const adapterNames={usernoted:'usernoted',copilotDataDb:'copilot-data-db',github:'github-notifications',ado:'ado-prs',workiqDelta:'workiq-delta',socket:'unix-socket'};
export async function startRuntime({url,join,registry,processRef=process,makeReader=createReader,handleHosts=[]}){
  // Config is read before joining: the join call must name the environment variables the GitHub accounts use.
  const {files,id,owner}=installedPaths(url),v=loadConfig(files,id),c=v.config;
  let mode='unconfigured',reason=v.reason,router,reader,session,install=null,closed=false;
  const startedAt=new Date().toISOString(),running=[],statusParts=[],disposers=[],retries=new Set(),proc=executor(),abort=new AbortController();
  // stdout belongs to the extension host protocol: diagnostics go to stderr only.
  function log(level,component,message){const safe=redact(message);process.stderr.write(component==='DRYRUN'?`event-router DRYRUN ${safe}\n`:`event-router ${level} ${component}: ${safe}\n`);
    if(['warn','error'].includes(level)&&session)void Promise.resolve().then(()=>session.log(safe,{level:level==='warn'?'warning':'error',ephemeral:true})).catch(()=>{});}
  const stateRef={status(verbose=false){const adapters=statusParts.map(f=>f());return {state:mode,reason,sessionId:session?.sessionId??null,install,startedAt,
    runtime:{node:process.version,sqliteBackend:reader?.status().backend??'none',sqliteOpenPath:reader?.status().lastPath??null},
    ...router?.status(verbose),adapters,socket:adapters.find(a=>a.name==='unix-socket')??null,configWarnings:v.warnings};},
    flush(include=true){return router?.flush(include)??'{"flushed":0}';},stop};
  session=await join({tools:{definitions:tools(()=>stateRef)},requestedEnvironmentVariables:requested(c)});
  let same=false;try{same=session.sessionId===id&&(!session.workspacePath||fs.realpathSync(session.workspacePath)===fs.realpathSync(owner))&&(!c?.watcherSessionId||c.watcherSessionId===id);}catch{same=false;}
  if(!same){mode='refused';reason='session-isolation';return stateRef;}
  const mf=path.join(path.dirname(fileURLToPath(url)),'install-manifest.json');
  try{const {version,build,sourceCommit,installedAt}=JSON.parse(fs.readFileSync(mf,'utf8'));install={version,build,sourceCommit,installedAt};}
  catch(e){if(e.code!=='ENOENT')install={error:e.code??'invalid-manifest'};}
  if(!c)return stateRef;if(!c.enabled){mode='disabled';return stateRef;}if(!c.watcherSessionId)v.warnings.push('watcherSessionId-unset');
  fs.mkdirSync(files,{recursive:true,mode:0o700});const st=fs.lstatSync(files);if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o022)){mode='refused';reason='files-permissions';return stateRef;}
  const store=stateStore(files,c.limits.dedupeCapacity,undefined,e=>log('error','state',e.code??e.name));
  reader=makeReader({execFileImpl:(cmd,args,opts,cb)=>{void proc.run(cmd,args,opts.timeout,{maxBuffer:opts.maxBuffer}).then(s=>cb(null,s,''),e=>cb(e,'','cli-failed'));}});
  const native=httpRead(null,abort.signal),handles=session.fetch?httpRead(session.fetch,abort.signal):native;
  const deps={watch:fs.watch,fetch:(u,o)=>(handleHosts.includes(new URL(u).hostname)?handles:native)(u,o),exec:proc.run,env:process.env,sqlite:reader,
    files,home:os.homedir(),sessionId:id,mcp:session.rpc?.mcp,metadata:session.rpc?.metadata,timers:globalThis,signal:abort.signal,checkpoint:store.checkpoint,heal(){
      const d=path.join(os.homedir(),'.azure'),p=path.join(d,'msal_http_cache.bin'),parent=fs.lstatSync(d),f=fs.lstatSync(p);
      if(!parent.isDirectory()||!f.isFile()||parent.uid!==process.getuid()||f.uid!==process.getuid()||(parent.mode&0o022))throw Error('unsafe-cache-path');fs.unlinkSync(p);}};
  router=createRouter({config:c,id,store,metadata:session.rpc.metadata,send:o=>session.send(o),log});mode=c.dryRun?'dry-run':'running';
  const ctx={config:c,state:store.state,emit:router.emit,clock:Date.now,log,deps};
  // Listeners are registered before the first metadata request so no idle/turn signal is missed.
  for(const t of ['user.message','assistant.turn_start','session.idle'])disposers.push(session.on(t,()=>router.signal(t)));
  disposers.push(session.on('session.shutdown',stop));processRef.once('SIGTERM',sigterm);
  await router.init();if(closed)return stateRef;
  for(const [k,name] of Object.entries(adapterNames)){
    // The socket entry always carries path and listening; path is null when the adapter is off or its block was refused.
    const extra=k!=='socket'?{}:{path:!v.errors[k]&&c.adapters[k].enabled?socketPath(files,id,c.adapters[k].path,os.homedir()):null,listening:false};
    if(v.errors[k]||!c.adapters[k].enabled||!registry[k]){const e=v.errors[k]??(c.adapters[k].enabled?'not-built':null);
      statusParts.push(()=>({name,state:e?'error':'disabled',lastError:e,...extra}));continue;}
    let a=null,fail=0,err=null,failedAt=null,lastAlert=-Infinity;
    const start=()=>{if(closed)return;try{const x=a=registry[k](ctx);running.push(x);Promise.resolve(x.start()).catch(e=>{if(a===x)failed(e);});}catch(e){failed(e);}};
    // A failed adapter is stopped and restarted with backoff; the other adapters keep running.
    function failed(e){if(closed)return;const now=Date.now();failedAt??=now;err=e?.tag??e?.code??e?.name??'Error';log('warn',name,String(err));
      if(a){try{a.stop();}catch{}const i=running.indexOf(a);if(i>=0)running.splice(i,1);a=null;}
      if(now-failedAt>=1800000&&now-lastAlert>=21600000){lastAlert=now;try{ctx.emit({source:'router',kind:'adapter-error',eventKey:`router:${name}:${now}`,
        occurredAt:new Date(now).toISOString(),ref:{adapter:name,errorClass:String(err)}});}catch{}}
      const t=setTimeout(()=>{retries.delete(t);err=null;start();},Math.min(900000,5000*2**Math.min(8,fail++)));retries.add(t);}
    statusParts.push(()=>err?{name,state:fail>=3?'degraded':'error',lastError:err,...extra}:a?.status()??{name,state:'seeding',...extra});start();
  }
  return stateRef;
  // Synchronous: the host allows about 5 s after SIGTERM, and shutdown must finish well inside 500 ms.
  function stop(){if(closed)return;closed=true;for(const t of retries)clearTimeout(t);
    for(const a of [...running].reverse())try{a.stop();}catch{}for(const unsub of disposers)if(typeof unsub==='function')try{unsub();}catch{}
    abort.abort();proc.stop();reader?.close();router?.stop();}
  function sigterm(){try{stop();}finally{if(typeof processRef.kill==='function')processRef.kill(processRef.pid,'SIGTERM');}}
}
