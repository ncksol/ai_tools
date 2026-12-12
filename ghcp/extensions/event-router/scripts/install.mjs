import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {parseArgs} from 'node:util';
import {uuid,validate} from '../lib/config.mjs';
const src=fileURLToPath(new URL('../',import.meta.url)),digest=f=>createHash('sha256').update(fs.readFileSync(f)).digest('hex');
function list(d){return fs.readdirSync(path.join(src,d),{withFileTypes:true}).flatMap(e=>{
  if(e.isSymbolicLink())throw Error('symlink-source');const n=path.join(d,e.name);return e.isDirectory()?list(n):[n];});}
const git=args=>{try{return execFileSync('git',args,{cwd:src,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();}catch(e){if(e.code==='ENOENT'||e.status===128)return null;throw e;}};
export function install({home=process.env.COPILOT_HOME??path.join(os.homedir(),'.copilot'),session,probe=false,dryRun=false,config,replaceConfig=false},hooks={}){
  if(!uuid.test(session))throw Error('invalid-session');
  const owner=path.join(home,'session-state',session);if(!fs.lstatSync(owner).isDirectory())throw Error('missing-session');
  const ext=path.join(owner,'extensions'),live=path.join(ext,'event-router'),dir=path.join(owner,'files'),cfg=path.join(dir,'router-config.json');
  const safe=s=>s.isDirectory()&&s.uid===process.getuid()&&!(s.mode&0o022);
  for(const p of [owner,ext,dir,live]){const s=fs.lstatSync(p,{throwIfNoEntry:false});if(s&&!safe(s))throw Error('unsafe-directory');}
  if(replaceConfig&&!config)throw Error('missing-config-input');
  let restored=false;
  // Recover an interrupted swap before inspecting the existing config or the new payload, so neither can leave the session without a build.
  if(!dryRun){fs.mkdirSync(ext,{recursive:true,mode:0o700});
    const old=fs.readdirSync(ext).filter(n=>/^\.event-router\.backup-\d+$/.test(n));
    if(!fs.existsSync(live)&&old.length>1)throw Error('multiple-backups-operator-selection-required');
    if(!fs.existsSync(live)&&old.length===1){const b=path.join(ext,old[0]);if(!safe(fs.lstatSync(b)))throw Error('unsafe-backup');fs.renameSync(b,live);restored=true;}}
  const existing=fs.lstatSync(cfg,{throwIfNoEntry:false});if(existing&&(!existing.isFile()||existing.uid!==process.getuid()||(existing.mode&0o077)))throw Error('unsafe-config');
  const action=config?existing?(replaceConfig?'replace':'keep'):'copy':existing?'keep':'unconfigured';
  const files=probe?['probe/extension.mjs','lib/sdk.mjs','lib/http.mjs','lib/delta.mjs','lib/guarded-sqlite.mjs','lib/socket.mjs','lib/poll.mjs']:['extension.mjs',...list('lib'),...list('adapters')];
  const {version}=JSON.parse(fs.readFileSync(path.join(src,'package.json'))),sourceCommit=git(['rev-parse','HEAD']),st=git(['status','--porcelain']);
  const manifest={name:'event-router',version,build:probe?'probe':'router',sourceCommit,sourceDirty:st===null?null:!!st,installedAt:new Date().toISOString(),files:{}};
  for(const f of files)manifest.files[f.replace(/^probe\//,'')]=digest(path.join(src,f));
  let data=null,validation;if(['copy','replace'].includes(action)){data=fs.readFileSync(config);let v;
    try{v=validate(JSON.parse(data.toString('utf8')),session);}catch{throw Error('invalid-config:invalid-json');}if(v.reason)throw Error('invalid-config:'+v.reason);
    // The router would refuse these adapters at load, so a config with any adapter error is never installed.
    if(Object.keys(v.errors).length)throw Error('invalid-config:adapters:'+Object.entries(v.errors).map(([k,e])=>k+'='+e).join(','));
    validation={errors:v.errors,warnings:v.warnings};}
  const report={target:live,manifest,config:action,...(validation?{validation}:{}),reload:'Use the session reload action verified by P1.',...(restored?{restored}:{})};if(dryRun)return report;
  for(const n of fs.readdirSync(ext).filter(n=>/^\.event-router\.(backup|staging)-\d+$/.test(n))){
    const p=path.join(ext,n);if(!fs.lstatSync(p).isDirectory())throw Error('unsafe-leftover');fs.rmSync(p,{recursive:true});}
  const stage=path.join(ext,'.event-router.staging-'+process.pid),backup=path.join(ext,'.event-router.backup-'+process.pid),next=cfg+'.new-'+process.pid;
  fs.mkdirSync(stage,{mode:0o700});let moved=false;
  try{for(const f of files){const n=f.replace(/^probe\//,''),dest=path.join(stage,n);
      fs.mkdirSync(path.dirname(dest),{recursive:true,mode:0o700});fs.copyFileSync(path.join(src,f),dest);
      if(digest(dest)!==manifest.files[n])throw Error('copy-checksum');}
    fs.writeFileSync(path.join(stage,'install-manifest.json'),JSON.stringify(manifest),{mode:0o600});
    if(data){fs.mkdirSync(dir,{recursive:true,mode:0o700});fs.writeFileSync(next,data,{mode:0o600,flag:'wx'});
      if(action==='replace')fs.copyFileSync(cfg,cfg+'.bak-'+Date.now(),fs.constants.COPYFILE_EXCL);}
    if(fs.existsSync(live)){fs.renameSync(live,backup);moved=true;}
    try{hooks.beforeSwap?.();fs.renameSync(stage,live);}catch(e){if(moved)fs.renameSync(backup,live);throw e;}
    // The old build stays in the backup until the config is published, so a config failure restores the previous code/config pair.
    if(data)try{hooks.beforeConfig?.();if(action==='replace')fs.renameSync(next,cfg);else{fs.linkSync(next,cfg);fs.unlinkSync(next);}}
      catch(e){fs.renameSync(live,stage);if(moved)fs.renameSync(backup,live);throw e;}
    if(moved)fs.rmSync(backup,{recursive:true});
  }finally{if(fs.existsSync(stage))fs.rmSync(stage,{recursive:true});fs.rmSync(next,{force:true});}
  return report;
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  const {values:v}=parseArgs({options:{session:{type:'string'},config:{type:'string'},'copilot-home':{type:'string'},'replace-config':{type:'boolean'},'dry-run':{type:'boolean'},probe:{type:'boolean'}}});
  console.log(JSON.stringify(install({session:v.session,home:v['copilot-home'],probe:v.probe,config:v.config,replaceConfig:v['replace-config'],dryRun:v['dry-run']}),null,2));
}
