import {fault, poll} from '../lib/poll.mjs';
import {columns, marks} from '../lib/sqlite.mjs';

const pageSize = 200;

export async function scan({config, deps, state}, commit, stats) {
  const {dbPath: file, bundleIds} = config.adapters.usernoted, db = deps.sqlite;
  if (!stats.checked) {
    await columns(db, file, 'record', ['rec_id', 'app_id', 'delivered_date', 'request_date']);
    await columns(db, file, 'app', ['app_id', 'identifier']);
    stats.checked = true;
  }
  const [tail] = await db.all(file, 'SELECT rec_id, delivered_date FROM record ORDER BY rec_id DESC LIMIT 1');
  const maxId = tail?.rec_id ?? 0, old = state.watermarks.usernoted;
  if (!old || maxId < old.recId) {
    commit([], w => { w.usernoted = {recId: maxId, deliveredDate: tail?.delivered_date ?? null}; });
    return;
  }
  const ids = Object.keys(bundleIds);
  if (maxId === old.recId || !ids.length) return;
  const rows = await db.all(file, `SELECT r.rec_id, a.identifier, r.delivered_date, r.request_date
    FROM record r JOIN app a ON a.app_id = r.app_id
    WHERE r.rec_id > ? AND a.identifier IN (${marks(ids)}) ORDER BY r.rec_id LIMIT 200`, [old.recId, ...ids]);
  if (!rows.length) return;
  const events = rows.map(r => {
    const source = bundleIds[r.identifier], seconds = r.delivered_date ?? r.request_date;
    if (!Number.isFinite(seconds)) throw fault('invalid-notification-date');
    return {source, kind: 'notification', eventKey: `${source}:${r.rec_id}:${seconds}`,
      occurredAt: new Date((seconds + 978307200) * 1000).toISOString(),
      ref: {recId: r.rec_id}, summary: `${source} notification`};
  });
  const last = rows.at(-1);
  commit(events, w => { w.usernoted = {recId: last.rec_id, deliveredDate: last.delivered_date}; });
  if (rows.length === pageSize) return 0;
}

export function createAdapter(ctx) {
  const c = ctx.config.adapters.usernoted;
  return poll('usernoted', ctx, (put, stats) => scan(ctx, put, stats),
    {watchFile: c.dbPath, throttle: 250, period: c.safetyPollSec * 1000});
}
