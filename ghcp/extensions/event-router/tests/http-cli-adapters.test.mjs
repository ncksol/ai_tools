import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {defaults} from '../lib/config.mjs';
import {httpRead} from '../lib/http.mjs';
import {createRouter} from '../lib/router.mjs';
import {emptyState} from '../lib/state.mjs';
import {accountPoll,createAdapter as githubAdapter} from '../adapters/github-notifications.mjs';
import {aad,client,projectPoll} from '../adapters/ado-prs.mjs';

const stamp = '2026-12-10T10:00:00Z';
const oldModified = 'Thu, 10 Dec 2026 09:00:00 GMT';
const newModified = 'Thu, 10 Dec 2026 10:00:00 GMT';
const project = 'Example Project';
const response = (value,status=200,headers={}) => new Response(value === null ? null : JSON.stringify(value),{status,headers});
const faultIs = tag => error => error.tag === tag;

function fixture() {
  let now = Date.parse(stamp);
  const config = structuredClone(defaults), state = emptyState(config.limits.dedupeCapacity), logs = [];
  Object.assign(config.adapters.ado,{organization:'example',tenantId:randomUUID(),projects:[project]});
  // The shipped default asks for no environment variables; these tests exercise the granted-variable token path.
  config.adapters.github.accounts[0].tokenEnv = 'GH_TOKEN';
  const clock = () => now, log = (...args) => logs.push(args);
  const {emit} = createRouter({config,id:randomUUID(),clock,log,store:{state,dirty() {},sync() {}},
    timers:{setTimeout() {},clearTimeout() {}}});
  const unexpected = () => assert.fail('Unexpected external call');
  const ctx = {config,state,clock,log,emit,deps:{fetch:unexpected,exec:unexpected,heal:unexpected,env:{}}};
  return {ctx,commit:emit,events:() => state.pending.map(p => p.event),logs,advance:ms => { now += ms; }};
}

function fetchQueue(ctx) {
  const requests = [], replies = [];
  ctx.deps.fetch = async (url,options) => {
    requests.push({url:new URL(url),method:options.method ?? 'GET',headers:new Headers(options.headers)});
    assert.ok(replies.length,'Unexpected HTTP request');
    return replies.shift();
  };
  return {requests,replies};
}

function notification(updatedAt=stamp) {
  return {id:'51',updated_at:updatedAt,reason:'mention',repository:{full_name:'sample/repo'},
    subject:{type:'PullRequest',url:'https://api.github.com/repos/sample/repo/pulls/3',title:'Fixture PR'}};
}

function tokenReply(ctx,accessToken='fixture-ado-token') {
  return JSON.stringify({accessToken,expires_on:(ctx.clock()+720000)/1000});
}

function pullRequest(id,overrides={}) {
  return {pullRequestId:id,creationDate:stamp,lastMergeSourceCommit:{commitId:'c1'},
    repository:{id:'repo-id',name:'sample-repo'},title:'Fixture PR',...overrides};
}

function projectApi(me) {
  const lists = {author:[],reviewer:[]}, threads = new Map(), requests = [];
  const api = {
    async me() { return me; },
    async get(relative) {
      const url = new URL(relative,'https://dev.azure.com/example/');
      requests.push(url);
      assert.ok(url.pathname.startsWith('/example/Example%20Project/_apis/git/'));
      assert.equal(url.searchParams.get('api-version'),'7.1');
      if (url.pathname.endsWith('/pullrequests')) {
        assert.equal(url.searchParams.get('searchCriteria.status'),'active');
        const creator = url.searchParams.get('searchCriteria.creatorId'), reviewer = url.searchParams.get('searchCriteria.reviewerId');
        assert.ok((creator === me && reviewer === null) || (reviewer === me && creator === null));
        const skip = Number(url.searchParams.get('$skip')), top = Number(url.searchParams.get('$top'));
        return {value:lists[creator ? 'author' : 'reviewer'].slice(skip,skip+top)};
      }
      const threadPath = /\/repositories\/repo-id\/pullRequests\/(\d+)\/threads$/.exec(url.pathname);
      assert.ok(threadPath);
      const value = threads.get(Number(threadPath[1]));
      if (value instanceof Error) throw value;
      return {value:value ?? []};
    }
  };
  return {api,lists,threads,requests};
}

test('read transport rejects non-provider targets and never follows redirects',async t => {
  const requests = [];
  t.mock.method(globalThis,'fetch',async (url,options) => {
    requests.push({url:String(url),options});
    return new Response(null,{status:302,headers:{Location:'https://example.invalid/'}});
  });
  const read = httpRead();
  assert.equal((await read('https://api.github.com/notifications')).status,302);
  assert.equal((await read('https://dev.azure.com/example',{method:'HEAD'})).status,302);
  assert.deepEqual(requests.map(r => [r.options.method,r.options.redirect]),[['GET','manual'],['HEAD','manual']]);
  for (const url of ['http://api.github.com/notifications','blob:https://api.github.com/reference','https://api.github.com.example.invalid/',
    'https://sample@dev.azure.com/example','not a URL']) await assert.rejects(read(url),/http-target/);
  await assert.rejects(read('https://api.github.com/notifications',{method:'PATCH'}),/http-target/);
  assert.equal(requests.length,2);
});

test('handle transport reads streamed bytes with a bounded, manual-redirect GET',async () => {
  const calls = [], chunks = ['{"ok":','true}'];
  const handles = {
    async create() { return {requestId:'handle'}; },
    async send(request) {
      calls.push(request);
      return {status:200,statusText:'OK',headers:[{name:'Content-Type',value:'application/json'}]};
    },
    async read({requestId}) {
      assert.equal(requestId,'handle');
      const value = chunks.shift();
      return {done:value === undefined,body:value === undefined ? '' : Buffer.from(value).toString('base64')};
    },
    async cancel() { assert.fail('EOF already disposed the handle'); }
  };
  const result = await httpRead(handles)('https://dev.azure.com/example');
  assert.deepEqual(await result.json(),{ok:true});
  assert.equal(result.headers.get('content-type'),'application/json');
  assert.equal(calls.length,1);
  const {requestId,method,redirect,responseMode,timeoutMs,bodyLimitBytes} = calls[0];
  assert.deepEqual({requestId,method,redirect,responseMode,timeoutMs,bodyLimitBytes},
    {requestId:'handle',method:'GET',redirect:'manual',responseMode:'stream',timeoutMs:30000,bodyLimitBytes:8388608});
});

test('shutdown returns promptly and disposes a handle even if allocation completes late',async () => {
  const stop = new AbortController(), allocated = Promise.withResolvers(), cancelled = Promise.withResolvers();
  const handles = {
    create:() => allocated.promise,
    async send() { assert.fail('Cannot send after shutdown'); },
    async cancel({requestId}) { cancelled.resolve(requestId); }
  };
  const result = httpRead(handles,stop.signal)('https://api.github.com/notifications');
  stop.abort();
  await assert.rejects(result,{name:'AbortError'});
  allocated.resolve({requestId:'late'});
  assert.equal(await cancelled.promise,'late');
});

test('GitHub seeds silently, rolls back a failed page, and reschedules an authenticated 304',async () => {
  const {ctx,commit,events} = fixture(), {requests,replies} = fetchQueue(ctx);
  const [account] = ctx.config.adapters.github.accounts;
  ctx.deps.env[account.tokenEnv] = 'fixture-from-env';
  const run = accountPoll(ctx,account), stats = {};
  const seeded = notification('2026-12-10T09:00:00Z'), arrived = {...notification(),id:'52'};
  replies.push(response([seeded],200,{'last-modified':oldModified,'x-poll-interval':'15'}));
  assert.equal(await run(commit,stats),60000);
  assert.equal(events().length,0);
  const baseline = structuredClone(ctx.state.watermarks.github.primary);
  const next = '</notifications?page=2>; rel="next"';
  const headers = {'last-modified':newModified,link:next,'x-poll-interval':'90'};
  replies.push(response([arrived],200,headers),response({},503));
  await assert.rejects(run(commit,stats),error => error.tag === 'http-503' && error.waitMs === 90000);
  assert.deepEqual(ctx.state.watermarks.github.primary,baseline);
  assert.equal(events().length,0);
  replies.push(response([seeded],200,headers),response([arrived]));
  assert.equal(await run(commit,stats),90000);
  assert.deepEqual(events().map(e => e.eventKey),[`github:primary:52:${arrived.updated_at}`]);
  assert.deepEqual({...events()[0].ref},{repo:'sample/repo',type:'PullRequest',reason:'mention',number:3,threadId:'52'});
  assert.equal(Object.hasOwn(events()[0],'title'),false);
  replies.push(response(null,304,{'x-poll-interval':'120'}));
  assert.equal(await run(commit,stats),120000);
  assert.equal(stats.lastHttpStatus,304);
  assert.deepEqual(ctx.state.watermarks.github.primary,
    {lastModified:newModified,pollIntervalSec:120,threads:{51:seeded.updated_at,52:arrived.updated_at}});
  assert.equal(events().length,1);
  assert.equal(requests[0].url.href,'https://api.github.com/notifications?participating=true&per_page=50');
  assert.equal(requests[2].url.searchParams.get('participating'),'true');
  assert.equal(requests[2].url.searchParams.get('per_page'),'50');
  assert.deepEqual(requests.map(r => r.headers.get('if-modified-since')),[null,oldModified,null,oldModified,null,newModified]);
  assert.equal(requests.at(-1).headers.get('authorization'),'Bearer fixture-from-env');
  assert.ok(requests.every(r => r.method === 'GET' && !r.url.searchParams.has('all')));
});

test('GitHub tracks unread threads independently of dedupe-ring eviction',async () => {
  const {ctx,commit,events} = fixture(), {replies} = fetchQueue(ctx);
  const [account] = ctx.config.adapters.github.accounts;
  ctx.config.limits.dedupeCapacity = 1;
  ctx.deps.env[account.tokenEnv] = 'fixture-from-env';
  const item = notification(), run = accountPoll(ctx,account);
  replies.push(response([]),response([item]));
  await run(commit,{}); await run(commit,{});
  assert.equal(events().length,1);
  commit({source:'webhook',kind:'trigger',eventKey:'webhook:evict',occurredAt:stamp,ref:{}});
  assert.deepEqual(ctx.state.dedupe.keys,['webhook:evict']);
  replies.push(response([item]));
  await run(commit,{});
  assert.equal(events().filter(e => e.source === 'github').length,1);
  replies.push(response([]));
  await run(commit,{});
  assert.deepEqual(ctx.state.watermarks.github.primary.threads,{});
  replies.push(response([item]));
  await run(commit,{});
  assert.equal(events().filter(e => e.source === 'github').length,2);
});

test('GitHub silently rebuilds a legacy cursor without an unread snapshot',async () => {
  const {ctx,commit,events} = fixture(), {requests,replies} = fetchQueue(ctx);
  const [account] = ctx.config.adapters.github.accounts;
  ctx.deps.env[account.tokenEnv] = 'fixture-from-env';
  ctx.state.watermarks.github = {primary:{lastModified:oldModified,pollIntervalSec:60}};
  const run = accountPoll(ctx,account);
  replies.push(response([notification()],200,{'last-modified':newModified}));
  await run(commit,{});
  assert.equal(events().length,0);
  assert.equal(requests[0].headers.get('if-modified-since'),null);
  assert.deepEqual(ctx.state.watermarks.github.primary.threads,{51:stamp});
  replies.push(response([notification('2026-12-10T10:01:00Z')]));
  await run(commit,{});
  assert.deepEqual(events().map(e => e.eventKey),['github:primary:51:2026-12-10T10:01:00Z']);
  assert.equal(requests[1].headers.get('if-modified-since'),newModified);
});

test('GitHub does not send authorization to an out-of-scope next page or refetch a cycle',async () => {
  for (const next of ['https://example.invalid/notifications?page=2','/repos/sample/repo','/notifications?all=true',
    'https://account@api.github.com/notifications?page=2','/notifications?participating=true&per_page=50']) {
    const {ctx,commit} = fixture(), {requests,replies} = fetchQueue(ctx);
    const [account] = ctx.config.adapters.github.accounts;
    ctx.deps.env[account.tokenEnv] = 'fixture-from-env';
    replies.push(response([],200,{link:`<${next}>; rel="next"`}));
    await assert.rejects(accountPoll(ctx,account)(commit,{}),faultIs('pagination-target'));
    assert.equal(requests.length,1);
    assert.equal(ctx.state.watermarks.github,undefined);
  }
});

test('GitHub dedupes by account, notification ID and update timestamp',async () => {
  const {ctx,commit,events} = fixture(), {requests,replies} = fetchQueue(ctx);
  const primary = {label:'primary',tokenEnv:'GH_TOKEN',ghUser:null};
  const work = {label:'work',tokenEnv:'GH_TOKEN_Work_Account',ghUser:null};
  ctx.config.adapters.github.accounts = [primary,work];
  ctx.config.adapters.github.participating = false;
  ctx.config.includeTitles = true;
  Object.assign(ctx.deps.env,{GH_TOKEN:'primary-fixture',GH_TOKEN_Work_Account:'work-fixture'});
  const a = accountPoll(ctx,primary), b = accountPoll(ctx,work);
  replies.push(response([]),response([]));
  await a(commit,{}); await b(commit,{});
  replies.push(response([notification()]),response([notification()]),response([notification()]),
    response([notification('2026-12-10T10:01:00Z')]));
  await a(commit,{}); await a(commit,{}); await b(commit,{}); await a(commit,{});
  assert.deepEqual(events().map(e => [e.account,e.eventKey,e.title]),[
    ['primary',`github:primary:51:${stamp}`,'Fixture PR'],
    ['work',`github:work:51:${stamp}`,'Fixture PR'],
    ['primary','github:primary:51:2026-12-10T10:01:00Z','Fixture PR']
  ]);
  assert.deepEqual(requests.slice(0,2).map(r => [r.url.searchParams.get('participating'),r.headers.get('authorization')]),
    [['false','Bearer primary-fixture'],['false','Bearer work-fixture']]);
});

test('GitHub CLI fallback selects the named account and re-resolves once per 401',async () => {
  const {ctx,commit} = fixture(), {requests,replies} = fetchQueue(ctx), commands = [];
  const account = {label:'work',tokenEnv:'GH_TOKEN_Work_Account',ghUser:'fixture-login'};
  ctx.config.adapters.github.accounts.push(account,{label:'other',tokenEnv:'OTHER_TOKEN',ghUser:null});
  ctx.deps.env = {GH_TOKEN:'ambient-a',GITHUB_TOKEN:'ambient-b',OTHER_TOKEN:'other-account',PATH:'/usr/bin'};
  ctx.deps.exec = async (...args) => { commands.push(args); return `fixture-cli-${commands.length}\n`; };
  replies.push(response({},401),response([]),response({},401),response({},401),response([]));
  const run = accountPoll(ctx,account);
  await run(commit,{});
  await assert.rejects(run(commit,{}),faultIs('auth'));
  await run(commit,{});
  assert.deepEqual(commands,Array.from({length:4},() => [
    'gh',['auth','token','--hostname','github.com','--user','fixture-login'],5000,{env:{PATH:'/usr/bin'}}
  ]));
  assert.deepEqual(requests.map(r => r.headers.get('authorization')),
    ['Bearer fixture-cli-1','Bearer fixture-cli-2','Bearer fixture-cli-2','Bearer fixture-cli-3','Bearer fixture-cli-4']);
});

test('GitHub surfaces a missing default CLI token without leaking its output',async () => {
  const {ctx,commit} = fixture(), commands = [];
  const fixtureSecret = 'opaque-fixture-value';
  ctx.deps.exec = async (cmd,args) => {
    commands.push([cmd,args]);
    throw Object.assign(Error(fixtureSecret),{code:fixtureSecret});
  };
  const run = accountPoll(ctx,{label:'default',tokenEnv:null,ghUser:null});
  await assert.rejects(run(commit,{}),error => error.auth === true && error.tag === 'no-token'
    && !JSON.stringify(error).includes(fixtureSecret) && !String(error).includes(fixtureSecret));
  assert.deepEqual(commands,[['gh',['auth','token','--hostname','github.com']]]);
  assert.equal(ctx.state.watermarks.github,undefined);
});

test('GitHub rate limits honor reset or retry-after without advancing the cursor',async () => {
  const {ctx,commit} = fixture(), {replies} = fetchQueue(ctx);
  const [account] = ctx.config.adapters.github.accounts;
  ctx.deps.env[account.tokenEnv] = 'fixture-from-env';
  const run = accountPoll(ctx,account);
  const reset = {'x-ratelimit-remaining':'0','x-ratelimit-reset':String(ctx.clock()/1000+120)};
  for (const code of [403,429]) {
    replies.push(response({},code,reset));
    await assert.rejects(run(commit,{}),e => e.tag === 'rate-limit' && e.waitMs === 120000);
  }
  replies.push(response({},429,{'retry-after':'180'}));
  await assert.rejects(run(commit,{}),e => e.tag === 'rate-limit' && e.waitMs === 180000);
  assert.equal(ctx.state.watermarks.github,undefined);
});

test('GitHub poll reports a transport fault without credentials in logs or status',async () => {
  const {ctx,logs} = fixture();
  const [account] = ctx.config.adapters.github.accounts;
  const fixtureSecret = 'opaque-fixture-value';
  ctx.deps.env[account.tokenEnv] = fixtureSecret;
  ctx.deps.fetch = async () => { throw Object.assign(Error(fixtureSecret),{code:fixtureSecret}); };
  let tick;
  ctx.deps.timers = {setTimeout(fn) { tick = fn; },clearTimeout() {}};
  const adapter = githubAdapter(ctx);
  adapter.start();
  await tick();
  assert.equal(adapter.status().children[0].state,'error');
  assert.equal(adapter.status().children[0].lastError,'http-request');
  assert.equal(logs.length,1);
  assert.ok(!JSON.stringify([logs,adapter.status(),ctx.state]).includes(fixtureSecret));
  adapter.stop();
});

test('ADO caches CLI credentials and refreshes five minutes early with one concurrent acquisition',async () => {
  const {ctx,advance} = fixture(), requests = [];
  const expiry = ctx.clock()/1000+720;
  ctx.deps.exec = async (...args) => {
    requests.push(args);
    return JSON.stringify({accessToken:`fixture-${requests.length}`,expires_on:expiry,expiresOn:'invalid'});
  };
  const auth = aad(ctx);
  assert.deepEqual(await Promise.all([auth.get(),auth.get()]),['fixture-1','fixture-1']);
  advance(419000);
  assert.equal(await auth.get(),'fixture-1');
  advance(2000);
  assert.equal(await auth.get(),'fixture-2');
  const tenant = ctx.config.adapters.ado.tenantId;
  assert.deepEqual(requests,Array.from({length:2},() => [
    'az',['account','get-access-token','--resource','499b84ac-1321-427f-aa17-267ca6975798','--tenant',tenant,'--output','json'],30000
  ]));
});

test('ADO falls back to expiresOn and never retains expired or malformed credentials',async () => {
  const {ctx} = fixture();
  const good = JSON.stringify({accessToken:'fixture-valid',expiresOn:new Date(ctx.clock()+720000).toISOString()});
  const replies = ['fixture-malformed',JSON.stringify({accessToken:'fixture-expired',expires_on:1}),good];
  ctx.deps.exec = async () => replies.shift();
  const auth = aad(ctx);
  await assert.rejects(auth.get(),faultIs('token-json'));
  await assert.rejects(auth.get(),faultIs('token-expiry'));
  assert.equal(await auth.get(),'fixture-valid');
  assert.equal(await auth.get(),'fixture-valid');
});

test('ADO repairs only the classified MSAL HTTP cache failure and does it once',async () => {
  const {ctx} = fixture();
  const failure = Object.assign(Error('fixture-cli-failure'),{msalCorrupt:true});
  const unrelated = Error('UnicodeDecodeError without a matching cache path');
  let calls = 0, repairs = 0;
  ctx.deps.heal = () => { repairs++; };
  ctx.deps.exec = async () => {
    switch (++calls) {
      case 1: throw unrelated;
      case 2:
      case 3:
      case 5:
      case 6: throw failure;
      default: return tokenReply(ctx);
    }
  };
  const auth = aad(ctx);
  await assert.rejects(auth.get(),faultIs('az-token'));
  ctx.config.adapters.ado.selfHealMsalCache = false;
  await assert.rejects(auth.get(),faultIs('az-token'));
  assert.equal(repairs,0);
  ctx.config.adapters.ado.selfHealMsalCache = true;
  assert.equal(await auth.get(),'fixture-ado-token');
  auth.invalidate();
  await assert.rejects(auth.get(),faultIs('az-token'));
  await assert.rejects(aad(ctx).get(),faultIs('az-token'));
  assert.equal(repairs,1);
  assert.equal(calls,6);
});

test('ADO caches connectionData identity across requests and bounds a 401 retry',async () => {
  const {ctx} = fixture(), {requests,replies} = fetchQueue(ctx), me = randomUUID();
  let calls = 0;
  ctx.deps.exec = async () => tokenReply(ctx,`fixture-ado-${++calls}`);
  const api = client(ctx);
  replies.push(response({},401),response({authenticatedUser:{id:me}}));
  assert.deepEqual(await Promise.all([api.me(),api.me()]),[me,me]);
  assert.equal(await api.me(),me);
  const relative = 'Example%20Project/_apis/git/pullrequests';
  replies.push(response({},401),response({},401),response({value:[]}));
  await assert.rejects(api.get(relative),e => e.tag === 'auth' && e.auth === true);
  assert.deepEqual(await api.get(relative),{value:[]});
  assert.deepEqual(requests.map(r => r.headers.get('authorization')),
    ['Bearer fixture-ado-1','Bearer fixture-ado-2','Bearer fixture-ado-2','Bearer fixture-ado-3','Bearer fixture-ado-4']);
  assert.deepEqual(requests.slice(0,2).map(r => r.url.pathname),
    ['/example/_apis/connectionData','/example/_apis/connectionData']);
  assert.ok(requests.every(r => r.method === 'GET'));
});

test('ADO detects HTML sign-in responses and does not follow other organizations',async () => {
  const {ctx} = fixture(), {requests,replies} = fetchQueue(ctx);
  let authCalls = 0;
  ctx.deps.exec = async () => { authCalls++; return tokenReply(ctx); };
  const api = client(ctx);
  for (const target of ['https://example.invalid/example/_apis/connectionData','../other/_apis/connectionData',
    'https://sample@dev.azure.com/example/_apis/connectionData']) {
    await assert.rejects(api.get(target),faultIs('ado-target'));
  }
  assert.equal(authCalls,0);
  replies.push(new Response('<html>Sign in</html>',{status:203,headers:{'Content-Type':'Text/HTML; charset=utf-8'}}));
  await assert.rejects(api.me(),error => error.tag === 'auth' && error.auth === true);
  assert.equal(requests.length,1);
  assert.equal(authCalls,1);
});

test('ADO pages the author and reviewer lists, then caps the newest unique PRs',async () => {
  const {ctx,commit,events} = fixture(), {api,lists,requests} = projectApi(randomUUID());
  ctx.config.adapters.ado.maxPrsPerProject = 51;
  lists.author = Array.from({length:51},(_,i) => pullRequest(100-i,{creationDate:new Date(ctx.clock()-i*60000).toISOString()}));
  lists.reviewer = [pullRequest(200,{creationDate:'2026-12-10T10:01:00Z'}),lists.author[0]];
  const stats = {};
  await projectPoll(ctx,project,api)(commit,stats);
  const {prs,projects} = ctx.state.watermarks.ado;
  assert.equal(stats.selected,51);
  assert.equal(prs['100'].role,'author');
  assert.equal(prs['200'].role,'reviewer');
  assert.equal(prs['50'],undefined);
  assert.equal(projects[project].seeded,true);
  assert.equal(events().length,0);
  assert.deepEqual(requests.filter(r => r.pathname.endsWith('/pullrequests'))
    .map(r => [r.searchParams.get('$top'),r.searchParams.get('$skip')]),[['50','0'],['1','50'],['50','0']]);
  assert.equal(requests.filter(r => r.pathname.endsWith('/threads')).length,51);
});

test('ADO ignores own replies and reports later commit, comment and thread changes together',async () => {
  const {ctx,commit,events} = fixture(), me = randomUUID(), {api,lists,threads} = projectApi(me);
  const run = projectPoll(ctx,project,api), others = randomUUID();
  await run(commit,{});
  const pr = pullRequest(1), thread = {id:7,status:'active',comments:[]};
  lists.reviewer.push(pr);
  threads.set(1,[thread]);
  await run(commit,{});
  assert.deepEqual({...events()[0].ref},{project,repo:'sample-repo',prId:1,role:'reviewer',changes:['new']});
  thread.comments.push({author:{id:me.toUpperCase()},lastUpdatedDate:stamp,content:'Own reply body'});
  await run(commit,{});
  assert.equal(events().length,1);
  thread.comments.push({author:{id:others},lastUpdatedDate:'2026-12-10T10:01:00Z',content:'Other reply body'});
  await run(commit,{});
  assert.deepEqual(events()[1].ref.changes,['comment']);
  assert.equal(events()[1].occurredAt,'2026-12-10T10:01:00.000Z');
  assert.equal(events()[1].occurrenceObserved,true);
  thread.comments.at(-1).lastUpdatedDate = '2026-12-10T10:02:00Z';
  thread.status = 'fixed';
  pr.lastMergeSourceCommit.commitId = 'c2';
  await run(commit,{});
  assert.deepEqual(events()[2].ref.changes,['commit','comment','thread-status']);
  assert.equal(events()[2].occurredAt,'2026-12-10T10:02:00.000Z');
  assert.ok(!JSON.stringify(ctx.state).includes('reply body'));
  assert.equal(Object.hasOwn(events()[1],'title'),false);
  await run(commit,{});
  assert.equal(events().length,3);
  thread.status = 'active';
  await run(commit,{});
  assert.deepEqual(events()[3].ref.changes,['thread-status']);
  assert.equal(events()[3].occurrenceObserved,false);
  thread.status = 'fixed';
  await run(commit,{});
  assert.deepEqual(events()[4].ref.changes,['thread-status']);
  assert.notEqual(events()[2].eventKey,events()[4].eventKey);
  lists.reviewer.length = 0;
  await run(commit,{});
  assert.deepEqual(ctx.state.watermarks.ado.prs,{});
  lists.reviewer.push(pr);
  await run(commit,{});
  assert.deepEqual(events()[5].ref.changes,['new']);
});

test('ADO compares snapshots even after a prior event is evicted from dedupe',async () => {
  const {ctx,commit,events} = fixture(), {api,lists,threads} = projectApi(randomUUID());
  ctx.config.limits.dedupeCapacity = 1;
  ctx.config.includeTitles = true;
  const pr = pullRequest(4);
  lists.author.push(pr);
  threads.set(4,[{id:1,status:'active',comments:[]},{id:2,status:'fixed',comments:[]}]);
  const run = projectPoll(ctx,project,api);
  await run(commit,{});
  pr.lastMergeSourceCommit.commitId = 'c2';
  await run(commit,{});
  assert.deepEqual(events()[0].ref.changes,['commit']);
  assert.equal(events()[0].title,'Fixture PR');
  commit({source:'webhook',kind:'trigger',eventKey:'webhook:evict',occurredAt:stamp,ref:{}});
  assert.deepEqual(ctx.state.dedupe.keys,['webhook:evict']);
  threads.get(4).reverse();
  await run(commit,{});
  assert.equal(events().filter(e => e.source === 'ado').length,1);
  threads.get(4).pop();
  await run(commit,{});
  assert.deepEqual(events().at(-1).ref.changes,['thread-status']);
  threads.get(4).push({id:3,status:'active',comments:[]});
  await run(commit,{});
  assert.deepEqual(events().at(-1).ref.changes,['thread-status']);
  assert.equal(events().filter(e => e.source === 'ado').length,3);
});

test('ADO never seeds a partial inventory and leaves only the failed PR unchanged on later polls',async () => {
  const {ctx,commit,events} = fixture(), {api,lists,threads} = projectApi(randomUUID());
  const one = pullRequest(1), two = pullRequest(2);
  lists.author.push(one,two);
  const run = projectPoll(ctx,project,api), broken = Error('thread-error');
  threads.set(1,broken);
  await assert.rejects(run(commit,{}),broken);
  assert.equal(ctx.state.watermarks.ado,undefined);
  threads.delete(1);
  await run(commit,{});
  assert.equal(events().length,0);
  const prior = structuredClone(ctx.state.watermarks.ado.prs['1']);
  one.lastMergeSourceCommit.commitId = 'c2';
  two.lastMergeSourceCommit.commitId = 'c3';
  threads.set(1,broken);
  await assert.rejects(run(commit,{}),broken);
  assert.deepEqual(ctx.state.watermarks.ado.prs['1'],prior);
  assert.equal(ctx.state.watermarks.ado.prs['2'].commit,'c3');
  assert.deepEqual(events().map(e => e.ref.prId),[2]);
  threads.delete(1);
  await run(commit,{});
  assert.deepEqual(events().map(e => [e.ref.prId,e.ref.changes]),[[2,['commit']],[1,['commit']]]);
});

test('ADO does not store a malformed commit field from a PR response',async () => {
  const {ctx,commit} = fixture(), {api,lists} = projectApi(randomUUID());
  lists.author.push(pullRequest(6,{lastMergeSourceCommit:{commitId:{message:'Unexpected free text'}}}));
  await assert.rejects(projectPoll(ctx,project,api)(commit,{}),faultIs('pr-shape'));
  assert.equal(ctx.state.watermarks.ado,undefined);
});
