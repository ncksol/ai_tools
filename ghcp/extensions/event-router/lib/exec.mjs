import {execFile} from 'node:child_process';
export function executor(){const children=new Set();return {
  run(cmd,args,timeout,options={}){return new Promise((ok,no)=>{
    const child=execFile(cmd,args,{encoding:'utf8',timeout,maxBuffer:8*1024*1024,...options},(err,out,stderr)=>{
      children.delete(child);if(err){const e=Error('cli-failed');e.code=err.code;e.msalCorrupt=stderr.includes('UnicodeDecodeError')&&stderr.includes('msal_http_cache.bin');no(e);}else ok(out);
    });child.stdin?.end();children.add(child);
  });},stop(){for(const c of children)c.kill();children.clear();}};}
