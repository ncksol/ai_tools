import {fault, poll} from '../lib/poll.mjs';
import {columns, marks} from '../lib/sqlite.mjs';

const maxFlags = 500, maxAge = 7 * 86400000;
const sessionCursor = '(updated_at > ? OR (updated_at = ? AND id > ?))';
const after = (date, id) => [date, date, id];

function excludedSessions({config, deps}) {
  const excluded = new Set((config.excludedSessionIds ?? []).filter(Boolean).map(id => id.toLowerCase()));
  const self = deps.sessionId.toLowerCase();
  if (!config.dryRun && (!excluded.has(self) || excluded.size < 2)) {
    throw fault('exclusions-required', {permanent: true});
  }
  excluded.add(self);
  return id => excluded.has(id.toLowerCase());
}

function observe(flags, row, cutoff) {
  if (Date.parse(row.updated_at) >= cutoff && (row.was_interrupted === 0 || row.was_interrupted === 1)) {
    flags.set(row.id, {interrupted: row.was_interrupted, seenAt: row.updated_at});
  } else flags.delete(row.id);
}

async function seed(get, isExcluded, cutoff) {
  const [activity] = await get('SELECT created_at, id FROM activity_items ORDER BY created_at DESC, id DESC LIMIT 1');
  const sessions = await get(`SELECT id, was_interrupted, updated_at FROM sessions
    WHERE archived_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT 500`);
  const flags = new Map();
  for (const row of sessions) if (!isExcluded(row.id)) observe(flags, row, cutoff);
  return {activityCreatedAt: activity?.created_at ?? '', activityId: activity?.id ?? '',
    sessionsUpdatedAt: sessions[0]?.updated_at ?? '', sessionsId: sessions[0]?.id ?? '',
    sessionFlags: Object.fromEntries(flags)};
}

async function boundedFlags(get, flags, page) {
  if (flags.size <= maxFlags) return Object.fromEntries(flags);
  const protectedIds = new Set();
  if (page.length === maxFlags) {
    // Reserve old flags for known sessions on later pages, even if their IDs sort before this page's tail.
    const visited = new Set(page.map(r => r.id)), unseen = [...flags.keys()].filter(id => !visited.has(id));
    if (unseen.length) {
      const last = page.at(-1);
      const later = await get(`SELECT id FROM sessions WHERE archived_at IS NULL AND ${sessionCursor}
        AND id IN (${marks(unseen)})`, [...after(last.updated_at, last.id), ...unseen]);
      for (const r of later) protectedIds.add(r.id);
    }
  }
  const newest = [...flags].sort(([a, x], [b, y]) => Number(protectedIds.has(b)) - Number(protectedIds.has(a)) ||
    Date.parse(y.seenAt) - Date.parse(x.seenAt) || (a < b ? 1 : a > b ? -1 : 0));
  return Object.fromEntries(newest.slice(0, maxFlags));
}

export async function scan(ctx, commit, stats) {
  const {config, deps, state, clock} = ctx, isExcluded = excludedSessions(ctx);
  const {dbPath: file, activityTypes: types, emitInterrupted} = config.adapters.copilotDataDb;
  const db = deps.sqlite, get = (sql, params) => db.all(file, sql, params);
  if (!stats.checked) {
    await columns(db, file, 'activity_items', ['id', 'session_id', 'workspace_id', 'activity_type', 'created_at']);
    await columns(db, file, 'workspaces', ['id', 'session_id']);
    await columns(db, file, 'sessions', ['id', 'updated_at', 'was_interrupted', 'archived_at', ...(config.includeTitles ? ['title'] : [])]);
    stats.checked = true;
  }
  const old = state.watermarks.copilotDataDb, cutoff = clock() - maxAge;
  if (!old) {
    const mark = await seed(get, isExcluded, cutoff);
    commit([], w => { w.copilotDataDb = mark; });
    return;
  }

  const events = [], mark = {...old};
  const activity = types.length ? await get(`SELECT a.id, a.session_id, w.session_id AS workspace_session_id,
    a.activity_type, a.created_at FROM activity_items a LEFT JOIN workspaces w ON w.id = a.workspace_id
    WHERE (a.created_at > ? OR (a.created_at = ? AND a.id > ?))
    AND a.activity_type IN (${marks(types)}) ORDER BY a.created_at, a.id LIMIT 200`,
  [...after(old.activityCreatedAt, old.activityId), ...types]) : [];
  let unattributed = 0;
  for (const r of activity) {
    mark.activityCreatedAt = r.created_at;
    mark.activityId = r.id;
    const id = r.session_id ?? r.workspace_session_id;
    if (!id) { unattributed++; continue; }
    if (!isExcluded(id)) events.push({source: 'copilot-session', kind: 'activity', eventKey: `copilot-session:activity:${r.id}`,
      occurredAt: r.created_at, ref: {sessionId: id, activityType: r.activity_type}, summary: r.activity_type});
  }

  const page = await get(`SELECT id, was_interrupted, updated_at${config.includeTitles ? ', title' : ''} FROM sessions
    WHERE archived_at IS NULL AND ${sessionCursor} ORDER BY updated_at, id LIMIT 500`, after(old.sessionsUpdatedAt, old.sessionsId));
  const entries = Object.entries(old.sessionFlags);
  const flags = new Map(entries.filter(([id, v]) => !isExcluded(id) && Date.parse(v.seenAt) >= cutoff));
  if (!page.length && !activity.length && entries.length === flags.size) return;
  for (const r of page) {
    mark.sessionsUpdatedAt = r.updated_at;
    mark.sessionsId = r.id;
    if (isExcluded(r.id)) continue;
    if (emitInterrupted && flags.get(r.id)?.interrupted === 0 && r.was_interrupted === 1) {
      events.push({source: 'copilot-session', kind: 'interrupted', eventKey: `copilot-session:interrupted:${r.id}:${r.updated_at}`,
        occurredAt: r.updated_at, ref: {sessionId: r.id}, summary: 'Session interrupted',
        ...(config.includeTitles && typeof r.title === 'string' ? {title: r.title} : {})});
    }
    observe(flags, r, cutoff);
  }
  mark.sessionFlags = await boundedFlags(get, flags, page);
  commit(events, w => {
    w.copilotDataDb = mark;
    stats.unattributed = (stats.unattributed ?? 0) + unattributed;
  });
  if (activity.length === 200 || page.length === maxFlags) return 0;
}

export function createAdapter(ctx) {
  excludedSessions(ctx);
  const c = ctx.config.adapters.copilotDataDb;
  return poll('copilot-data-db', ctx, (put, stats) => scan(ctx, put, stats),
    {watchFile: c.dbPath, throttle: 500, period: c.safetyPollSec * 1000});
}
