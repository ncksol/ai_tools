import {createHash} from 'node:crypto';
import {fault,group,poll} from '../lib/poll.mjs';

const resource = '499b84ac-1321-427f-aa17-267ca6975798';
let repairAttempted = false;

export function aad({config,clock,deps}) {
  const settings = config.adapters.ado;
  let token, expires = 0, pending;
  const command = () => deps.exec('az',['account','get-access-token','--resource',resource,
    '--tenant',settings.tenantId,'--output','json'],30000);
  async function commandOutput() {
    try { return await command(); }
    catch (error) {
      if (!settings.selfHealMsalCache || repairAttempted || error?.msalCorrupt !== true) {
        throw fault('az-token',{auth:true});
      }
      repairAttempted = true;
      try { deps.heal(); }
      catch { throw fault('az-cache-repair',{auth:true}); }
      try { return await command(); }
      catch { throw fault('az-token',{auth:true}); }
    }
  }
  async function refresh() {
    const output = await commandOutput();
    let credential;
    try { credential = JSON.parse(output); }
    catch { throw fault('token-json',{auth:true}); }
    const value = credential?.accessToken;
    if (typeof value !== 'string' || !/^\S+$/.test(value)) throw fault('az-token',{auth:true});
    const expiry = credential.expires_on != null ? Number(credential.expires_on) * 1000 : Date.parse(credential.expiresOn);
    if (!Number.isFinite(expiry) || expiry <= clock()) throw fault('token-expiry',{auth:true});
    token = value;
    expires = expiry;
    return token;
  }
  return {
    get() {
      if (token && expires - clock() > 300000) return Promise.resolve(token);
      return pending ??= refresh().finally(() => { pending = undefined; });
    },
    invalidate(rejected = token) {
      if (token === rejected) { token = undefined; expires = 0; }
    }
  };
}

export function client(ctx) {
  const auth = aad(ctx), base = new URL(`https://dev.azure.com/${encodeURIComponent(ctx.config.adapters.ado.organization)}/`);
  let identity;
  async function get(relative) {
    let url;
    try { url = new URL(relative,base); }
    catch { throw fault('ado-target'); }
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname) || url.username || url.password) {
      throw fault('ado-target');
    }
    for (let attempt = 0;; attempt++) {
      const token = await auth.get();
      let response;
      try {
        response = await ctx.deps.fetch(url,{method:'GET',headers:{Authorization:`Bearer ${token}`,Accept:'application/json'}});
      } catch { throw fault('http-request'); }
      if (response.status === 200) {
        try { return await response.json(); }
        catch { throw fault('ado-json'); }
      }
      void response.body?.cancel().catch(() => {});
      if (response.status === 401) {
        auth.invalidate(token);
        if (attempt === 0) continue;
        throw fault('auth',{auth:true});
      }
      if (response.status === 203 && /html/i.test(response.headers.get('content-type') ?? '')) {
        throw fault('auth',{auth:true});
      }
      throw fault(`http-${response.status}`);
    }
  }
  return {
    get,
    me() {
      return identity ??= get('_apis/connectionData').then(result => {
        const id = result?.authenticatedUser?.id;
        if (typeof id !== 'string' || !id) throw fault('identity',{auth:true});
        return id;
      }).catch(error => { identity = undefined; throw error; });
    }
  };
}

async function involvedPrs(api,prefix,me,limit) {
  const union = new Map();
  for (const [role,filter] of [['author','creatorId'],['reviewer','reviewerId']]) {
    for (let skip = 0; skip < limit;) {
      const top = Math.min(50,limit - skip);
      const query = new URLSearchParams({
        'searchCriteria.status':'active',[`searchCriteria.${filter}`]:me,'api-version':'7.1',
        $top:String(top),$skip:String(skip)
      });
      const result = await api.get(`${prefix}pullrequests?${query}`);
      if (!Array.isArray(result?.value)) throw fault('pr-list');
      for (const pr of result.value) {
        const id = pr?.pullRequestId, repo = pr?.repository, created = Date.parse(pr?.creationDate);
        const commitId = pr?.lastMergeSourceCommit?.commitId ?? '';
        if (!Number.isSafeInteger(id) || id < 1 || typeof repo?.id !== 'string' || !/^[\w-]+$/.test(repo.id) ||
            typeof repo.name !== 'string' || !Number.isFinite(created) || typeof commitId !== 'string' ||
            !/^[\w-]{0,64}$/.test(commitId)) throw fault('pr-shape');
        if (!union.has(id)) union.set(id,{pr,role,created,commitId});
      }
      if (result.value.length < top) break;
      skip += result.value.length;
    }
  }
  return [...union.values()].sort((a,b) => b.created - a.created || b.pr.pullRequestId - a.pr.pullRequestId).slice(0,limit);
}

function threadSnapshot(threads,me) {
  if (!Array.isArray(threads)) throw fault('threads-shape');
  const threadStatuses = {};
  let newest = -Infinity;
  for (const thread of threads) {
    if (!Number.isSafeInteger(thread?.id) || (thread.status != null && typeof thread.status !== 'string')) {
      throw fault('threads-shape');
    }
    threadStatuses[thread.id] = thread.status ?? '';
    const comments = thread.comments ?? [];
    if (!Array.isArray(comments)) throw fault('threads-shape');
    for (const comment of comments) {
      const author = comment?.author?.id;
      if (typeof author !== 'string' || !author || author.toLowerCase() === me) continue;
      const time = comment.lastUpdatedDate ?? comment.publishedDate;
      if (time == null) continue;
      const parsed = Date.parse(time);
      if (!Number.isFinite(parsed)) throw fault('comment-time');
      newest = Math.max(newest,parsed);
    }
  }
  return {threadStatuses,othersCommentUpdated:newest === -Infinity ? '' : new Date(newest).toISOString()};
}

export function projectPoll({config,state,clock},project,api) {
  const prefix = `${encodeURIComponent(project)}/_apis/git/`;
  return async (commit,stats) => {
    const me = await api.me(), now = new Date(clock()).toISOString();
    const selected = await involvedPrs(api,prefix,me,config.adapters.ado.maxPrsPerProject);
    stats.selected = selected.length;
    const previous = state.watermarks.ado, seeded = previous?.projects[project]?.seeded;
    const records = {}, ids = new Set(), events = [], recentKeys = new Set(state.dedupe?.keys);
    let failed;
    for (const {pr,role,commitId} of selected) {
      const prId = pr.pullRequestId, id = String(prId), repo = pr.repository;
      ids.add(id);
      let snapshot;
      try {
        const result = await api.get(`${prefix}repositories/${encodeURIComponent(repo.id)}/pullRequests/${id}/threads?api-version=7.1`);
        snapshot = threadSnapshot(result?.value,me.toLowerCase());
      } catch (error) {
        failed ??= error;
        continue;
      }
      const {othersCommentUpdated,threadStatuses} = snapshot;
      records[id] = {project,repositoryId:repo.id,role,commit:commitId,...snapshot,lastSeenAt:now};
      if (!seeded) continue;
      const old = previous.prs[id], statuses = JSON.stringify(threadStatuses);
      const changes = old ? [
        ...(old.commit !== commitId ? ['commit'] : []),
        ...(othersCommentUpdated > old.othersCommentUpdated ? ['comment'] : []),
        ...(JSON.stringify(old.threadStatuses) !== statuses ? ['thread-status'] : [])
      ] : ['new'];
      if (!changes.length) continue;
      const digest = createHash('sha256').update(statuses).digest('hex').slice(0,16);
      const base = `ado:${project}:${id}:${commitId}:${othersCommentUpdated}:${digest}`;
      // A status can change back to a previous value while its key is still in the ring.
      let eventKey = base;
      for (let n = 1; recentKeys.has(eventKey); n++) eventKey = `${base}:${n}`;
      const occurrenceObserved = changes.includes('comment');
      events.push({
        source:'ado',kind:'pr-update',eventKey,occurrenceObserved,occurredAt:occurrenceObserved ? othersCommentUpdated : now,
        ref:{project,repo:repo.name,prId,role,changes},summary:`${changes.join(', ')} on ${project}/${repo.name}#${id}`,
        ...(config.includeTitles ? {title:pr.title} : {})
      });
    }
    if (failed && !seeded) throw failed;
    commit(events,w => {
      const ado = w.ado ??= {projects:{},prs:{}};
      for (const [id,record] of Object.entries(ado.prs)) {
        if (record.project === project && !ids.has(id)) delete ado.prs[id];
      }
      Object.assign(ado.prs,records);
      ado.projects = {...ado.projects,[project]:{lastPollAt:now,seeded:true}};
    });
    if (failed) throw failed;
  };
}

export function createAdapter(ctx) {
  const settings = ctx.config.adapters.ado, api = client(ctx);
  return group('ado-prs',[...new Set(settings.projects)].map(project =>
    poll(`ado:${project}`,ctx,projectPoll(ctx,project,api),{period:settings.pollSec * 1000})));
}
