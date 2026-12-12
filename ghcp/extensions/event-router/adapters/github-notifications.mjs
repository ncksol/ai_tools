import {fault,group,poll} from '../lib/poll.mjs';

const maxDelay = 2_147_483_647;
const delayFor = seconds => Math.min(maxDelay,seconds * 1000);

function rateWait(response,now) {
  if (![403,429].includes(response.status)) return;
  const exhausted = response.headers.get('x-ratelimit-remaining') === '0';
  const reset = response.headers.get('x-ratelimit-reset');
  const retry = response.headers.get('retry-after');
  const resetWait = exhausted && reset ? Number(reset) * 1000 - now : NaN;
  const retryWait = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - now;
  if (!exhausted && response.status !== 429 && !Number.isFinite(retryWait)) return;
  const waits = [resetWait,retryWait].filter(Number.isFinite);
  return Math.min(maxDelay,waits.length ? Math.max(5000,...waits) : 60000);
}

function nextPage(current,header) {
  for (const [,target,params] of (header ?? '').matchAll(/<([^>]+)>([^<]*)/g)) {
    const rel = /;\s*rel\s*=\s*(?:"([^"]*)"|([^;,\s]*))/i.exec(params);
    if (!(rel?.[1] ?? rel?.[2] ?? '').split(/\s+/).includes('next')) continue;
    try { return new URL(target,current); }
    catch { throw fault('pagination-target'); }
  }
  return null;
}

function event(notification,label,includeTitles) {
  const id = String(notification?.id ?? ''), occurredAt = notification?.updated_at;
  const {repository,subject,reason} = notification ?? {};
  if (!/^\d{1,32}$/.test(id) || typeof occurredAt !== 'string' || occurredAt.length > 64 ||
      /[\p{Cc}\p{Cf}]/u.test(occurredAt) || !Number.isFinite(Date.parse(occurredAt)) ||
      typeof repository?.full_name !== 'string' || typeof subject?.type !== 'string' || typeof reason !== 'string') {
    throw fault('notifications-shape');
  }
  const match = ['Issue','PullRequest'].includes(subject.type) && /\/(?:issues|pulls)\/(\d+)$/.exec(subject.url ?? '');
  const number = match ? Number(match[1]) : null;
  const repo = repository.full_name, type = subject.type;
  return {
    source:'github',kind:'notification',account:label,occurredAt,eventKey:`github:${label}:${id}:${occurredAt}`,
    ref:{repo,type,reason,threadId:id,...(Number.isSafeInteger(number) ? {number} : {})},
    summary:`${reason} on ${type} ${repo}${Number.isSafeInteger(number) ? `#${number}` : ''}`,
    ...(includeTitles ? {title:subject.title} : {})
  };
}

export function accountPoll({config,state,deps,clock},account) {
  const settings = config.adapters.github;
  let token, serverInterval;
  async function resolveToken() {
    const configured = account.tokenEnv && deps.env[account.tokenEnv];
    if (typeof configured === 'string' && configured.trim()) return configured.trim();
    const env = {...deps.env};
    for (const name of ['GH_TOKEN','GITHUB_TOKEN',...settings.accounts.map(a => a.tokenEnv)]) {
      if (name) delete env[name];
    }
    const args = ['auth','token','--hostname','github.com',...(account.ghUser ? ['--user',account.ghUser] : [])];
    let result;
    try { result = (await deps.exec('gh',args,5000,{env})).trim(); }
    catch { throw fault('no-token',{auth:true}); }
    if (!result) throw fault('no-token',{auth:true});
    return result;
  }

  async function scan(commit,stats) {
    const old = state.watermarks.github?.[account.label];
    const previousThreads = old?.threads;
    // A legacy cursor needs one unconditioned scan to rebuild the baseline.
    const validator = previousThreads ? old.lastModified : null;
    const first = new URL('https://api.github.com/notifications');
    first.search = new URLSearchParams({participating:String(settings.participating),per_page:'50'}).toString();
    const seenPages = new Set(), threads = {}, events = new Map();
    let lastModified = null, mayRefresh = true;
    const savedInterval = Number.isFinite(old?.pollIntervalSec) ? old.pollIntervalSec : settings.minPollSec;
    let interval = Math.max(settings.minPollSec,serverInterval ?? savedInterval);
    async function request(url) {
      const headers = {
        Authorization:`Bearer ${token}`,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28',
        ...(url === first && validator ? {'If-Modified-Since':validator} : {})
      };
      let response;
      try { response = await deps.fetch(url,{method:'GET',headers}); }
      catch { throw fault('http-request'); }
      stats.lastHttpStatus = response.status;
      return response;
    }
    for (let url = first; url;) {
      if (url.origin !== first.origin || url.pathname !== first.pathname || url.username || url.password ||
          url.hash || seenPages.has(url.href) || url.searchParams.getAll('all').some(v => v !== 'false')) {
        throw fault('pagination-target');
      }
      seenPages.add(url.href);
      token ??= await resolveToken();
      let response = await request(url);
      if (response.status === 401 && mayRefresh) {
        void response.body?.cancel().catch(() => {});
        mayRefresh = false;
        token = undefined;
        token = await resolveToken();
        response = await request(url);
      }
      if (url === first) {
        const header = Number(response.headers.get('x-poll-interval'));
        if (Number.isFinite(header) && header > 0) interval = serverInterval = Math.max(settings.minPollSec,header);
        if (response.status === 304) {
          if (!validator) throw fault('unexpected-304');
          commit([],w => { w.github[account.label] = {...old,pollIntervalSec:interval}; });
          return delayFor(interval);
        }
        lastModified = response.headers.get('last-modified');
      }
      if (response.status !== 200 && response.status !== 304) {
        void response.body?.cancel().catch(() => {});
        if (response.status === 401) {
          token = undefined;
          throw fault('auth',{auth:true});
        }
        const waitMs = rateWait(response,clock());
        if (waitMs !== undefined) throw fault('rate-limit',{waitMs});
        throw fault(`http-${response.status}`);
      }
      if (response.status !== 200) throw fault('unexpected-304');
      let items;
      try { items = await response.json(); }
      catch { throw fault('notifications-json'); }
      if (!Array.isArray(items)) throw fault('notifications-shape');
      for (const item of items) {
        const notification = event(item,account.label,config.includeTitles);
        const {ref:{threadId},occurredAt} = notification, updated = Date.parse(occurredAt);
        if (Object.hasOwn(threads,threadId) && updated <= Date.parse(threads[threadId])) continue;
        threads[threadId] = occurredAt;
        if (previousThreads && (!Object.hasOwn(previousThreads,threadId) || updated > Date.parse(previousThreads[threadId]))) {
          events.set(threadId,notification);
        }
      }
      url = nextPage(url,response.headers.get('link'));
      if (url?.origin === first.origin && url.pathname === first.pathname) {
        for (const [name,value] of first.searchParams) url.searchParams.set(name,value);
      }
    }
    commit([...events.values()],w => {
      (w.github ??= {})[account.label] = {lastModified,pollIntervalSec:interval,threads};
    });
    return delayFor(interval);
  }
  return async (commit,stats) => {
    try { return await scan(commit,stats); }
    catch (error) {
      if (serverInterval !== undefined && error instanceof Error) {
        error.waitMs = Math.max(error.waitMs ?? 0,delayFor(serverInterval));
      }
      throw error;
    }
  };
}

export function createAdapter(ctx) {
  const settings = ctx.config.adapters.github;
  return group('github-notifications',settings.accounts.map(account =>
    poll(`github:${account.label}`,ctx,accountPoll(ctx,account),{period:settings.minPollSec * 1000})));
}
