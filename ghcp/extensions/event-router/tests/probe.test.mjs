import test from 'node:test';
import assert from 'node:assert/strict';
import {deltaRound,graphPage,graphRoute} from '../lib/delta.mjs';
test('delta commits only a terminal cursor; even empty pages must be drained',async()=>{
  const seen=[];
  const read=async a=>{seen.push(a);
    return seen.length===1?{value:[],'@odata.nextLink':'p2'}:{value:[{id:'one'}],'@odata.deltaLink':'d2'};};
  assert.deepEqual(await deltaRound(read,{folder:'inbox'},'d1','delta','page'),{items:[{id:'one'}],link:'d2',pages:2});
  assert.deepEqual(seen,[{folder:'inbox',delta:'d1'},{folder:'inbox',page:'p2'}]);
  await assert.rejects(deltaRound(async()=>({value:[]}),{},null,'d','p'),/cursor/);
  await assert.rejects(deltaRound(async()=>({value:[],'@odata.nextLink':'x','@odata.deltaLink':'y'}),{},null,'d','p'),/cursor/);
  await assert.rejects(deltaRound(async()=>({value:[],'@odata.nextLink':'same'}),{},null,'d','p'),/cursor/);
  let n=0;await assert.rejects(deltaRound(async()=>({value:[],'@odata.nextLink':'p'+n++}),{},null,'d','p',3),/page-cap/);
  await assert.rejects(deltaRound(async()=>({items:[]}),{},null,'d','p'),/invalid-delta-page/);
});
test('graph pages are found inside the WorkIQ envelopes the probe saw',()=>{
  const page={value:[{id:'a'}],'@odata.deltaLink':'d'};
  assert.deepEqual(graphPage({structuredContent:page}),page);
  assert.deepEqual(graphPage({content:[{type:'text',text:JSON.stringify({result:{body:JSON.stringify(page)}})}]}),page);
  assert.deepEqual(graphPage({result:{content:[{type:'text',text:JSON.stringify([{data:page}])}]}}),page);
  assert.throws(()=>graphPage({isError:true,content:[]}),/mcp-error/);
  assert.throws(()=>graphPage({content:[{type:'text',text:'not json'}]}),/not-a-graph-page/);
});
test('continuation links stay on the seeded Graph route',()=>{
  const route='/me/calendarView/delta';
  assert.equal(graphRoute('https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=t',route),'/me/calendarView/delta?$deltatoken=t');
  assert.equal(graphRoute('/me/calendarView/delta?$skiptoken=s',route),'/me/calendarView/delta?$skiptoken=s');
  for(const bad of ['https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=t','https://example.test/me/calendarView/delta?x=1',
    '/me/calendarView/delta','/me/calendarView/delta?a=1#frag',''])assert.throws(()=>graphRoute(bad,route),/cursor/);
});
