import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
function walk(d){return fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(d,e.name)):[path.join(d,e.name)]);}
test('generic deployment templates, with no machine-specific values',()=>{
  const allowed='499b84ac-1321-427f-aa17-267ca6975798';
  const docs=['specs/2026-12-12-event-router-design.md','plans/2026-12-12-event-router.md'].map(n=>path.resolve(root,'../../../docs/superpowers',n));
  const home=new RegExp('/(?:Us'+'ers|ho'+'me)/[\\w.-]+');
  for(const f of [...walk(root),...docs.filter(f=>fs.existsSync(f))]){
    const s=fs.readFileSync(f,'utf8');assert.doesNotMatch(s,home,f);
    for(const [id] of s.matchAll(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi))assert.equal(id,allowed,f);
  }
});
test('extension never writes to the RPC stream',()=>{
  for(const f of walk(root).filter(f=>!f.includes('/tests/')&&!f.includes('/scripts/')&&f.endsWith('.mjs'))){
    assert.doesNotMatch(fs.readFileSync(f,'utf8'),/console\.(?:log|info)\s*\(|process\.stdout\b|stdio\s*:\s*['"]inherit['"]/,f);}
});
