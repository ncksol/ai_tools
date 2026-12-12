import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
export const uuid=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const obj=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const expect=(v,key)=>{if(!v)throw Error(key);};
const text=v=>typeof v==='string'&&v.length>0;
const bool=v=>typeof v==='boolean',int=(x,a,b)=>Number.isInteger(x)&&x>=a&&x<=b;
const ids=v=>Array.isArray(v)&&v.every(s=>typeof s==='string'&&uuid.test(s));
const names=v=>Array.isArray(v)&&v.every(text);
const feedKeys=['name','toolName','scope','route','arguments','deltaLinkArg','nextLinkArg','windowDays'];
const abs=v=>{expect(text(v),'path');const s=v==='~'?os.homedir():v.startsWith('~/')?path.join(os.homedir(),v.slice(2)):v;expect(path.isAbsolute(s),'absolute-path');return s;};
export const defaults={schemaVersion:1,enabled:true,dryRun:true,watcherSessionId:null,excludedSessionIds:[],
  delivery:{source:'system',userAcceptedDefaultSource:false},schedule:{timezone:null,workingDays:[1,2,3,4,5],start:'08:30',end:'18:30',offHours:'queue',urgent:[]},
  debounce:{quietMs:8000,maxMs:20000},limits:{maxWakesPerHour:12,maxEventsPerPrompt:20,pendingMax:500,dedupeCapacity:2000},includeTitles:false,
  adapters:{usernoted:{enabled:true,dbPath:'~/Library/Group Containers/group.com.apple.usernoted/db2/db',
    bundleIds:{'com.microsoft.outlook':'outlook','com.microsoft.teams2':'teams'},safetyPollSec:60},
    copilotDataDb:{enabled:true,dbPath:'~/.copilot/data.db',activityTypes:['agent_asking','agent_error','agent_plan_ready','pr_changes_requested','pr_comment_added','pr_ready_to_merge','pr_merged'],emitInterrupted:true,safetyPollSec:30},
    github:{enabled:true,accounts:[{label:'primary',tokenEnv:null,ghUser:null}],minPollSec:60,participating:true},
    ado:{enabled:false,organization:null,tenantId:null,projects:[],pollSec:60,maxPrsPerProject:50,selfHealMsalCache:true},
    workiqDelta:{enabled:false,serverName:null,feeds:[],pollSec:240},socket:{enabled:true,path:null,maxLineBytes:4096,maxEventsPerMinute:60}}};
export function installedPaths(url){const owner=path.resolve(path.dirname(fileURLToPath(url)),'../..');return {owner,files:path.join(owner,'files'),id:path.basename(owner)};}
export function validate(input,id){
  const warnings=[],errors={};
  function merge(d,x,p,omit=[]){expect(obj(x),p);const o=structuredClone(d);
    for(const k of Object.keys(x)){if(!Object.hasOwn(d,k)){warnings.push(`unknown:${p}.${k}`);continue;}
      if(!omit.includes(k))o[k]=x[k];}return o;}
  try{
    expect(input?.schemaVersion===1,'schemaVersion');
    const c=merge(defaults,input,'config',['delivery','schedule','limits','debounce','adapters']);
    for(const k of ['delivery','schedule','limits','debounce'])c[k]=merge(defaults[k],input[k]===undefined?{}:input[k],k);
    expect([c.enabled,c.dryRun,c.includeTitles,c.delivery.userAcceptedDefaultSource].every(bool),'boolean');
    expect(c.watcherSessionId===null||uuid.test(c.watcherSessionId),'watcherSessionId');expect(ids(c.excludedSessionIds),'excludedSessionIds');
    // UUIDs match case-insensitively, so compare only canonical lowercase spellings.
    if(c.watcherSessionId)c.watcherSessionId=c.watcherSessionId.toLowerCase();c.excludedSessionIds=[...new Set(c.excludedSessionIds.map(x=>x.toLowerCase()))];
    const me=typeof id==='string'?id.toLowerCase():id;
    expect(['system','automation-event-router'].includes(c.delivery.source)||(c.delivery.source==='default'&&c.delivery.userAcceptedDefaultSource),'delivery.source');
    const s=c.schedule;
    if(s.timezone!==null){expect(text(s.timezone),'timezone');new Intl.DateTimeFormat('en',{timeZone:s.timezone});}
    expect(Array.isArray(s.workingDays)&&s.workingDays.length&&s.workingDays.every(x=>int(x,1,7)),'workingDays');
    expect([s.start,s.end].every(v=>/^([01]\d|2[0-3]):[0-5]\d$/.test(v))&&s.start<s.end,'schedule-window');
    expect(['queue','drop'].includes(s.offHours)&&Array.isArray(s.urgent)&&s.urgent.every(m=>obj(m)&&(text(m.source)||text(m.kind))&&Object.keys(m).every(k=>['source','kind'].includes(k)&&text(m[k]))),'schedule-policy');
    expect(int(c.debounce.quietMs,1000,120000)&&int(c.debounce.maxMs,c.debounce.quietMs,120000),'debounce');
    const l=c.limits;expect(int(l.maxWakesPerHour,1,60)&&int(l.maxEventsPerPrompt,1,100)&&int(l.pendingMax,1,100000)&&int(l.dedupeCapacity,100,20000),'limits');
    const blocks=input.adapters===undefined?{}:input.adapters;expect(obj(blocks),'adapters');
    for(const k of Object.keys(blocks))if(!Object.hasOwn(c.adapters,k))warnings.push('unknown:adapters.'+k);
    for(const [k,d] of Object.entries(defaults.adapters))try{
      const a=c.adapters[k]=merge(d,blocks[k]===undefined?{}:blocks[k],k);
      expect(bool(a.enabled),'enabled');if(!a.enabled)continue;
      if('dbPath'in a){a.dbPath=abs(a.dbPath);expect(int(a.safetyPollSec,1,86400),'safetyPollSec');}
      if(k==='usernoted')expect(obj(a.bundleIds)&&Object.entries(a.bundleIds).every(([b,v])=>/^[\w.-]+$/.test(b)&&/^[a-z]+$/.test(v)),'bundleIds');
      if(k==='copilotDataDb'){expect(names(a.activityTypes)&&a.activityTypes.every(x=>/^\w+$/.test(x))&&bool(a.emitInterrupted),'activityTypes');
        expect(c.dryRun||(c.excludedSessionIds.includes(me)&&c.excludedSessionIds.some(x=>x!==me)),'exclusions-required');}
      if(k==='github'){expect(int(a.minPollSec,1,86400)&&bool(a.participating)&&Array.isArray(a.accounts)&&a.accounts.length,'accounts');
        const seen=new Set();for(const x of a.accounts){expect(obj(x)&&text(x.label)&&/^[a-z0-9-]{1,32}$/.test(x.label)&&!Object.hasOwn(Object.prototype,x.label)&&!seen.has(x.label),'account-label');seen.add(x.label);
          expect(x.tokenEnv==null||(text(x.tokenEnv)&&/^[A-Za-z_][A-Za-z0-9_]*$/.test(x.tokenEnv)),'tokenEnv');
          expect(x.ghUser==null||(text(x.ghUser)&&/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(x.ghUser)),'ghUser');}}
      if(k==='ado')expect(text(a.organization)&&/^[\w-]+$/.test(a.organization)&&uuid.test(a.tenantId)&&names(a.projects)&&a.projects.length&&
        a.projects.every(x=>!/[\/\\?#]/.test(x)&&!['.','..'].includes(x))&&int(a.pollSec,1,86400)&&int(a.maxPrsPerProject,1,1000)&&bool(a.selfHealMsalCache),'ado-config');
      // Only the calendar feed shape that Probe P5 proved (call_function on /me/calendarView/delta, paged through functionUrl) is accepted.
      if(k==='workiqDelta')expect(text(a.serverName)&&int(a.pollSec,180,300)&&Array.isArray(a.feeds)&&a.feeds.length&&a.feeds.every(f=>obj(f)&&
        Object.keys(f).every(x=>feedKeys.includes(x))&&typeof f.name==='string'&&/^[a-z][a-z0-9-]{0,31}$/.test(f.name)&&!Object.hasOwn(Object.prototype,f.name)&&
        f.toolName==='call_function'&&f.scope==='calendar'&&f.route==='/me/calendarView/delta'&&f.deltaLinkArg==='functionUrl'&&f.nextLinkArg==='functionUrl'&&
        obj(f.arguments)&&!Object.keys(f.arguments).length&&(f.windowDays===undefined||int(f.windowDays,1,14)))&&new Set(a.feeds.map(f=>f.name)).size===a.feeds.length,'delta-config');
      if(k==='socket'){if(a.path!==null){a.path=abs(a.path);expect(Buffer.byteLength(a.path)<=103,'socket-path');}
        expect(int(a.maxLineBytes,1,65536)&&int(a.maxEventsPerMinute,1,6000),'socket-limits');}
    }catch(e){errors[k]=e.message;c.adapters[k]={...structuredClone(d),enabled:false};}
    return {config:c,errors,warnings,reason:null};
  }catch(e){return {config:null,errors,warnings,reason:e.message};}
}
export function requested(c){return c?.enabled&&c.adapters.github.enabled?[...new Set(c.adapters.github.accounts.map(x=>x.tokenEnv).filter(Boolean))].sort():[];}
export function loadConfig(files,id){
  try{const p=path.join(files,'router-config.json'),s=fs.lstatSync(p);if(!s.isFile()||s.uid!==process.getuid()||(s.mode&0o077))throw Error('config-permissions');
    return validate(JSON.parse(fs.readFileSync(p,'utf8')),id);}
  catch(e){return {config:null,errors:{},warnings:[],reason:e instanceof SyntaxError?'invalid-json':(e.code??e.message)};}
}
