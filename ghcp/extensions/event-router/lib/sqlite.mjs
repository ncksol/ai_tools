import {executor} from './exec.mjs';
import {checkParams, createSqliteReader} from './guarded-sqlite.mjs';
import {fault} from './poll.mjs';

export const marks = values => values.map(() => '?').join(',');

export function createReader(options = {}) {
  const proc = options.execFileImpl ? null : executor();
  const reader = createSqliteReader({...options, execFileImpl: options.execFileImpl ?? ((cmd, args, opts, cb) => {
    proc.run(cmd, args, opts.timeout, {maxBuffer: opts.maxBuffer}).then(out => cb(null, out), err => cb(err));
  })});
  let backend = 'none';
  return {
    async all(file, sql, params = []) {
      checkParams(sql, params);
      const rows = await reader.read(file, handle => {
        backend = handle.backend === 'node' ? 'node:sqlite' : 'sqlite3-cli';
        return handle.all(sql, params);
      });
      if (rows === null) throw fault('missing-db');
      return rows;
    },
    close() { proc?.stop(); reader.close(); },
    status: () => ({backend, lastPath: reader.lastPath}),
  };
}

const tables = new Set(['record', 'app', 'activity_items', 'workspaces', 'sessions']);
export async function columns(db, file, table, required) {
  if (!tables.has(table)) throw Error('unknown-sql-table');
  const names = new Set((await db.all(file, `PRAGMA table_info(${table})`)).map(row => row.name));
  if (required.some(name => !names.has(name))) throw fault('schema-changed');
}
