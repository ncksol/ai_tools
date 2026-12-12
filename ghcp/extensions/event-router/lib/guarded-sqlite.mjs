import {execFile} from 'node:child_process';
import {closeSync, openSync, readSync, statSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

export class UnsafeReadError extends Error {
  constructor() {
    super('WAL has data but no shared memory; database cannot be read safely');
    this.name = 'UnsafeReadError';
  }
}

function stat(file) {
  try { return statSync(file, {bigint: true}); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

// Inspect the header without asking SQLite to open the file and create side files.
export function openTarget(file) {
  let fd;
  try { fd = openSync(file, 'r'); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  const header = Buffer.alloc(100);
  try {
    if (readSync(fd, header, 0, 100, 0) !== 100 || header.toString('latin1', 0, 16) !== 'SQLite format 3\0') return null;
  } finally { closeSync(fd); }
  if (header[18] !== 2) return {target: file, immutable: false};
  const wal = stat(file + '-wal');
  if (wal && stat(file + '-shm')) return {target: file, immutable: false, live: true};
  if (wal && wal.size !== 0n) throw new UnsafeReadError();
  return {target: pathToFileURL(file).href + '?immutable=1', immutable: true};
}

export function checkParams(sql, params) {
  // Only constant adapter SQL is accepted by callers; no question marks occur inside SQL literals.
  if (!Array.isArray(params) || (sql.match(/\?/g)?.length ?? 0) !== params.length) throw Error('invalid-sql-parameter');
  for (const v of params) {
    if (!Number.isFinite(v) && (typeof v !== 'string' || /[^A-Za-z0-9._:+-]/.test(v))) throw Error('invalid-sql-parameter');
  }
}

function bindLiterals(sql, params) {
  checkParams(sql, params);
  let i = 0;
  return sql.replace(/\?/g, () => {
    const v = params[i++];
    return typeof v === 'number' ? String(v) : `'${v}'`;
  });
}

function supportsUri(version) {
  const [major, minor] = version.split('.').map(Number);
  return major > 23 || (major === 23 && minor >= 10) || (major === 22 && minor >= 15);
}

let nodeModule;
function loadNodeSqlite() {
  return nodeModule ??= import('node:sqlite').catch(e => {
    if (e.code === 'ERR_UNKNOWN_BUILTIN_MODULE') return null;
    throw e;
  });
}

function cliQuery(exec, cmd, target, sql) {
  return new Promise((resolve, reject) => {
    exec(cmd, ['-readonly', '-json', '-cmd', 'PRAGMA query_only = 1', target, sql],
      {timeout: 30000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8'}, (err, output) => {
        if (err) {
          reject(Object.assign(Error('sqlite3-failed'), {code: err.code}));
          return;
        }
        try { resolve(output.trim() ? JSON.parse(output) : []); }
        catch { reject(Error('invalid-sqlite3-json')); }
      });
  });
}

export function createSqliteReader({backend = 'auto', sqlite3Path = 'sqlite3', execFileImpl = execFile,
  nodeVersion = process.versions.node} = {}) {
  if (!['auto', 'node', 'cli'].includes(backend)) throw Error('invalid-sqlite-backend');
  const held = new Map();
  let lastPath = null, opened = 0, closed = false;
  function drop(file, entry) {
    if (!entry || held.get(file) !== entry) return;
    held.delete(file);
    entry.db.close();
  }
  function targetFor(file) {
    if (closed) throw Error('sqlite-reader-closed');
    try {
      const target = openTarget(file);
      lastPath = !target ? null : target.live ? 'live' : target.immutable ? 'immutable' : 'plain';
      return target;
    } catch (e) {
      if (e instanceof UnsafeReadError) lastPath = 'refused';
      throw e;
    }
  }

  return {
    async read(file, fn) {
      const sqlite = backend === 'cli' ? null : await loadNodeSqlite();
      if (closed) throw Error('sqlite-reader-closed');
      const identity = stat(file);
      let entry = held.get(file);
      if (entry && (!identity || entry.ino !== identity.ino || entry.dev !== identity.dev)) {
        drop(file, entry);
        entry = null;
      }
      let db, pooled = false;
      if (entry) {
        lastPath = 'live';
        db = entry.db;
        pooled = true;
      } else {
        const target = targetFor(file);
        if (!target) return null;
        if (!sqlite || (target.immutable && !supportsUri(nodeVersion))) {
          if (backend === 'node') throw Error('node-sqlite-unavailable');
          return fn({backend: 'cli', all(sql, params = []) {
            const text = bindLiterals(sql, params);
            // A CLI process cannot hold a connection between queries.
            const current = targetFor(file);
            if (!current) throw Error('missing-db');
            return cliQuery(execFileImpl, sqlite3Path, current.target, text);
          }});
        }
        // No await from guard to first read. A closing writer can still win this narrow race.
        db = new sqlite.DatabaseSync(target.target, {readOnly: true});
        try {
          db.exec('PRAGMA query_only = 1');
          if (target.live) {
            db.prepare('SELECT count(*) FROM sqlite_schema').get();
            entry = {db, ino: identity?.ino, dev: identity?.dev};
            held.set(file, entry);
            pooled = true;
            opened++;
          }
        } catch (e) { db.close(); throw e; }
      }
      try {
        return await fn({backend: 'node', async all(sql, params = []) {
          try { return db.prepare(sql).all(...params).map(row => ({...row})); }
          catch (e) { if (pooled) drop(file, entry); throw e; }
        }});
      } catch (e) { if (pooled) drop(file, entry); throw e; }
      finally { if (!pooled) db.close(); }
    },
    close() {
      closed = true;
      for (const [file, entry] of held) drop(file, entry);
    },
    get opened() { return opened; },
    get openConnections() { return held.size; },
    get lastPath() { return lastPath; },
  };
}
