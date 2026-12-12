import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAdapter as copilotAdapter, scan as copilot} from '../adapters/copilot-data-db.mjs';
import {createAdapter as noteAdapter, scan as notes} from '../adapters/usernoted.mjs';
import {defaults} from '../lib/config.mjs';
import {createSqliteReader, openTarget} from '../lib/guarded-sqlite.mjs';
import {createReader, marks} from '../lib/sqlite.mjs';

const t0 = '2026-01-05T10:00:00.000Z', t1 = '2026-01-05T11:00:00.000Z';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'event-router-db-')), dir = path.join(root, 'current');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'db'), db = new DatabaseSync(file), reader = createReader();
  const config = structuredClone(defaults), state = {watermarks: {}}, events = [], stats = {};
  config.adapters.usernoted.dbPath = config.adapters.copilotDataDb.dbPath = file;
  config.excludedSessionIds = ['coordinator'];
  const ctx = {config, state, deps: {sqlite: reader, sessionId: 'watcher'}, clock: () => Date.parse(t1), log() {},
    emit(xs, advance) {
      events.push(...xs);
      advance(state.watermarks);
      return {accepted: xs.length, duplicate: 0, rejected: 0};
    }};
  t.after(() => { reader.close(); if (db.isOpen) db.close(); fs.rmSync(root, {recursive: true, force: true}); });
  return {dir, file, db, reader, ctx, events, stats, scan: fn => fn(ctx, ctx.emit, stats)};
}

function notificationSchema(db) {
  db.exec(`CREATE TABLE app(app_id INTEGER PRIMARY KEY, identifier TEXT);
    INSERT INTO app VALUES (1,'com.microsoft.teams2'), (2,'com.microsoft.outlook'), (3,'other');
    CREATE TABLE records(rec_id INTEGER PRIMARY KEY, app_id INTEGER, request_date REAL, delivered_date REAL);
    CREATE VIEW record AS SELECT *, json('private blob') AS data FROM records`);
}

function copilotSchema(db, withTitle = false) {
  db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY, session_id TEXT);
    CREATE TABLE activities(id TEXT PRIMARY KEY, session_id TEXT, workspace_id TEXT, activity_type TEXT, created_at TEXT);
    CREATE VIEW activity_items AS SELECT *, json('private preview') AS preview, json('private metadata') AS metadata_json FROM activities;
    CREATE TABLE sessions(id TEXT PRIMARY KEY, was_interrupted INTEGER, updated_at TEXT, archived_at TEXT${withTitle ? ', title TEXT' : ''})`);
}

test('guarded opens read rollback and cold WAL databases without creating side files', async t => {
  const {file, db, reader, dir} = fixture(t);
  assert.equal(openTarget(file), null);
  db.exec('CREATE TABLE sample(n); INSERT INTO sample VALUES (42)');
  assert.deepEqual(await reader.all(file, 'SELECT n FROM sample'), [{n: 42}]);
  assert.deepEqual(reader.status(), {backend: 'node:sqlite', lastPath: 'plain'});

  const cold = path.join(dir, 'cold #1'), writer = new DatabaseSync(cold);
  writer.exec('PRAGMA journal_mode=WAL; CREATE TABLE sample(n); INSERT INTO sample VALUES(10)');
  writer.close();
  for (const [wal, shm] of [[false, false], [false, true], [true, false]]) {
    if (wal) fs.writeFileSync(cold + '-wal', '');
    if (shm) fs.writeFileSync(cold + '-shm', '');
    assert.deepEqual(await reader.all(cold, 'SELECT n FROM sample'), [{n: 10}]);
    assert.equal(reader.status().lastPath, 'immutable');
    assert.equal(fs.existsSync(cold + '-wal'), wal);
    assert.equal(fs.existsSync(cold + '-shm'), shm);
    if (shm) fs.unlinkSync(cold + '-shm');
  }
  fs.writeFileSync(cold + '-shm', '');
  assert.equal(openTarget(cold).live, true); // Even a zero-length WAL may have a live writer.
  fs.unlinkSync(cold + '-shm');
  fs.writeFileSync(cold + '-wal', 'not empty');
  await assert.rejects(reader.all(cold, 'SELECT n FROM sample'), {name: 'UnsafeReadError'});
  assert.equal(reader.status().lastPath, 'refused');
  assert.equal(fs.existsSync(cold + '-shm'), false);
  assert.equal(fs.readFileSync(cold + '-wal', 'utf8'), 'not empty');
  fs.unlinkSync(cold + '-wal');
  fs.symlinkSync(cold + '-wal', cold + '-wal');
  assert.throws(() => openTarget(cold), {code: 'ELOOP'}); // A failed stat is not a missing file.
});

test('live WAL handle sees commits, drops on read failure and reopens on inode change', async t => {
  const {file, dir, db} = fixture(t), reader = createSqliteReader();
  t.after(() => reader.close());
  const rows = () => reader.read(file, h => h.all('SELECT n FROM sample ORDER BY n'));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE sample(n); INSERT INTO sample VALUES (1)');
  assert.deepEqual(await rows(), [{n: 1}]);
  db.exec('INSERT INTO sample VALUES (2)');
  assert.deepEqual(await rows(), [{n: 1}, {n: 2}]);
  assert.equal(reader.lastPath, 'live');
  assert.equal(reader.opened, 1);
  await assert.rejects(reader.read(file, h => h.all('DELETE FROM sample')), /readonly/i);
  assert.equal(reader.openConnections, 0);
  assert.deepEqual(await rows(), [{n: 1}, {n: 2}]);
  assert.equal(reader.opened, 2);

  db.close();
  // Rotate the whole database family: an old WAL beside a new main file is not a valid replacement.
  fs.renameSync(dir, dir + '-old');
  fs.mkdirSync(dir);
  const other = new DatabaseSync(file);
  other.exec('CREATE TABLE sample(n); INSERT INTO sample VALUES (3)');
  other.close();
  assert.deepEqual(await rows(), [{n: 3}]);
  assert.equal(reader.lastPath, 'plain');
  assert.equal(reader.openConnections, 0);
});

for (const backend of ['node', 'cli']) {
  test(`reader (${backend}): one binding per element and strict parameter shapes`, async t => {
    if (backend === 'cli') {
      try { execFileSync('sqlite3', ['-version'], {stdio: 'pipe'}); }
      catch (e) { if (e.code === 'ENOENT') return t.skip('sqlite3 is not installed'); throw e; }
    }
    const {db, file} = fixture(t), reader = createReader({backend});
    t.after(() => reader.close());
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE items(id TEXT); INSERT INTO items VALUES ('a.b'),('c-d'),('e:f')");
    const ids = ['a.b', 'c-d', 'e:f'];
    assert.deepEqual(await reader.all(file, `SELECT id FROM items WHERE id IN (${marks(ids)}) ORDER BY id`, ids),
      [{id: 'a.b'}, {id: 'c-d'}, {id: 'e:f'}]);
    assert.deepEqual(reader.status(), {backend: backend === 'cli' ? 'sqlite3-cli' : 'node:sqlite', lastPath: 'live'});
    assert.deepEqual(await reader.all(file, 'SELECT ? AS a, ? AS b, ? AS c', [-2.5, 0, '2026-01-01T10:00:00+02:00']),
      [{a: -2.5, b: 0, c: '2026-01-01T10:00:00+02:00'}]);
    for (const value of ["a'b", 'x;y', 'x\n', '\x00', Infinity, null, ['a', 'b']]) {
      await assert.rejects(reader.all(file, 'SELECT ?', [value]), /parameter/);
    }
    await assert.rejects(reader.all(file, 'SELECT ?', []), /parameter/);
    await assert.rejects(reader.all(file, 'SELECT 1', [2]), /parameter/);
    await assert.rejects(reader.all(file, 'SELECT ?', Array(1)), /parameter/);
    if (backend === 'cli') {
      db.close();
      reader.close();
      const auto = createReader({nodeVersion: '22.14.0'});
      t.after(() => auto.close());
      assert.deepEqual(await auto.all(file, 'SELECT count(*) AS n FROM items'), [{n: 3}]);
      assert.deepEqual(auto.status(), {backend: 'sqlite3-cli', lastPath: 'immutable'});
    }
  });
}

test('CLI rechecks side files immediately before executing a query', async t => {
  const {file, db} = fixture(t), reader = createSqliteReader({backend: 'cli'});
  t.after(() => reader.close());
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE sample(n)');
  // Use a separate cold WAL image; never remove a live writer's shared memory.
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const cold = file + '-cold';
  fs.copyFileSync(file, cold);
  await assert.rejects(reader.read(cold, h => {
    fs.writeFileSync(cold + '-wal', 'data');
    return h.all('SELECT n FROM sample');
  }), {name: 'UnsafeReadError'});
  assert.equal(fs.existsSync(cold + '-shm'), false);
});

test('usernoted seeds silently, maps bundles and emits distinct dated keys after a reset', async t => {
  const {db, ctx, events, scan} = fixture(t);
  notificationSchema(db);
  db.exec('INSERT INTO records VALUES (8,1,1,2)');
  await scan(notes);
  assert.equal(events.length, 0);
  db.exec('INSERT INTO records VALUES (9,3,2,3), (10,1,4,5.25), (11,2,6,NULL)');
  await scan(notes);
  assert.deepEqual(events.map(e => [e.source, e.kind, e.eventKey, e.occurredAt, e.ref]), [
    ['teams', 'notification', 'teams:10:5.25', '2001-01-01T00:00:05.250Z', {recId: 10}],
    ['outlook', 'notification', 'outlook:11:6', '2001-01-01T00:00:06.000Z', {recId: 11}],
  ]);
  db.exec('DELETE FROM records; INSERT INTO records VALUES (1,1,7,8)');
  await scan(notes);
  assert.equal(ctx.state.watermarks.usernoted.recId, 1);
  assert.equal(events.length, 2);
  db.exec('INSERT INTO records VALUES (10,1,9,10)');
  await scan(notes);
  assert.equal(events.at(-1).eventKey, 'teams:10:10');
  assert.deepEqual(ctx.state.watermarks.usernoted, {recId: 10, deliveredDate: 10});
  await scan(notes);
  assert.equal(events.length, 3);
});

test('schema guard names incompatible databases and does not advance watermarks', async t => {
  const {db, scan, ctx} = fixture(t);
  db.exec('CREATE TABLE record(rec_id, app_id, request_date); CREATE TABLE app(app_id, identifier)');
  for (const fn of [notes, copilot]) await assert.rejects(scan(fn), {tag: 'schema-changed'});
  assert.deepEqual(ctx.state.watermarks, {});
});

test('usernoted drains a bounded page from its last returned record', async t => {
  const {db, ctx, events, scan} = fixture(t);
  notificationSchema(db);
  await scan(notes);
  db.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<201)
    INSERT INTO records SELECT n, 2, n, n FROM seq`);
  assert.equal(await scan(notes), 0);
  assert.equal(ctx.state.watermarks.usernoted.recId, 200);
  assert.equal(await scan(notes), undefined);
  assert.equal(events.at(-1).eventKey, 'outlook:201:201');
  assert.equal(new Set(events.map(e => e.eventKey)).size, 201);
  assert.equal(events.length, 201);
});

test('empty filter lists skip the IN query but still monitor session transitions', async t => {
  const {db, ctx, events, scan, reader} = fixture(t);
  notificationSchema(db); copilotSchema(db);
  ctx.config.adapters.usernoted.bundleIds = {};
  ctx.config.adapters.copilotDataDb.activityTypes = [];
  ctx.deps.sqlite = {all(file, sql, params) {
    assert.doesNotMatch(sql, /\bIN\s*\(\s*\)/i);
    return reader.all(file, sql, params);
  }};
  db.prepare('INSERT INTO sessions VALUES (?,0,?,NULL)').run('worker', t0);
  await scan(notes); await scan(copilot);
  db.exec('INSERT INTO records VALUES (1,1,1,2)');
  db.prepare("UPDATE sessions SET was_interrupted=1, updated_at=?").run(t1);
  await scan(notes); await scan(copilot);
  assert.deepEqual(events.map(e => e.kind), ['interrupted']);
});

test('live scans refuse absent, self-only or coordinator-only exclusions before reading', async t => {
  const {ctx, scan} = fixture(t);
  ctx.config.dryRun = false;
  for (const exclusions of [undefined, [], ['watcher'], ['coordinator'], ['watcher', 'WATCHER']]) {
    ctx.config.excludedSessionIds = exclusions;
    await assert.rejects(scan(copilot), {tag: 'exclusions-required'});
  }
});

test('activity cursor drains a timestamp tie, attributes workspace rows and skips private or excluded data', async t => {
  const {db, ctx, stats, events, scan} = fixture(t);
  copilotSchema(db);
  ctx.config.excludedSessionIds = ['COORDINATOR'];
  db.exec("INSERT INTO workspaces VALUES ('mine','watcher'), ('theirs','worker'), ('unknown',NULL)");
  const add = db.prepare('INSERT INTO activities VALUES (?,?,?,?,?)');
  add.run('old', 'worker', null, 'agent_error', t0);
  await scan(copilot);
  assert.equal(events.length, 0);
  for (let i = 0; i < 198; i++) add.run(String(i).padStart(3, '0'), 'watcher', null, 'agent_asking', t1);
  add.run('a', 'worker', 'mine', 'agent_error', t1); // Explicit session wins.
  add.run('b', null, 'theirs', 'pr_merged', t1);
  add.run('c', null, 'mine', 'pr_merged', t1);
  add.run('d', 'coordinator', 'theirs', 'agent_plan_ready', t1);
  add.run('e', null, null, 'pr_merged', t1);
  add.run('f', null, 'unknown', 'pr_merged', t1);
  add.run('g', 'worker', null, 'agent_idle', t1);
  assert.equal(await scan(copilot), 0);
  assert.equal(ctx.state.watermarks.copilotDataDb.activityId, 'b');
  await scan(copilot); await scan(copilot);
  assert.equal(ctx.state.watermarks.copilotDataDb.activityId, 'f');
  assert.equal(stats.unattributed, 2);
  assert.deepEqual(events.map(e => [e.eventKey, e.ref]), [
    ['copilot-session:activity:a', {sessionId: 'worker', activityType: 'agent_error'}],
    ['copilot-session:activity:b', {sessionId: 'worker', activityType: 'pr_merged'}],
  ]);
});

test('interrupted edges survive a LIMIT 500 timestamp tie, without replay or unknown baselines', async t => {
  const {db, ctx, events, scan} = fixture(t);
  copilotSchema(db);
  const add = db.prepare('INSERT INTO sessions VALUES (?,?,?,NULL)');
  for (let i = 0; i < 502; i++) add.run('s' + String(i).padStart(3, '0'), 0, t0);
  await scan(copilot);
  assert.equal(events.length, 0);
  assert.equal(Object.keys(ctx.state.watermarks.copilotDataDb.sessionFlags).length, 500);
  db.prepare('UPDATE sessions SET was_interrupted=1, updated_at=?').run(t1);
  assert.equal(await scan(copilot), 0);
  assert.equal(ctx.state.watermarks.copilotDataDb.sessionsId, 's499');
  await scan(copilot); await scan(copilot);
  assert.equal(ctx.state.watermarks.copilotDataDb.sessionsId, 's501');
  assert.deepEqual(events.map(e => e.ref.sessionId), Array.from({length: 500}, (_, i) => 's' + String(i + 2).padStart(3, '0')));
});

test('a later timestamp on the continuation page preserves an earlier-sorting session baseline', async t => {
  const {db, events, scan} = fixture(t);
  copilotSchema(db);
  const add = db.prepare('INSERT INTO sessions VALUES (?,?,?,NULL)');
  add.run('a', 0, t0);
  await scan(copilot);
  for (let i = 0; i < 500; i++) add.run('n' + i, 0, t1);
  db.exec("UPDATE sessions SET updated_at='2026-01-05T11:00:01.000Z', was_interrupted=1 WHERE id='a'");
  await scan(copilot); await scan(copilot);
  assert.deepEqual(events.map(e => e.ref.sessionId), ['a']);
});

test('interruption requires an observed 0-to-1 transition on an included active session', async t => {
  const {db, ctx, events, scan} = fixture(t);
  copilotSchema(db, true);
  const add = db.prepare("INSERT INTO sessions VALUES (?,?,?,NULL,'example title')");
  for (const id of ['worker', 'watcher', 'coordinator', 'archived']) add.run(id, 0, t0);
  add.run('already', 1, t0);
  ctx.config.includeTitles = true;
  await scan(copilot);
  db.exec("UPDATE sessions SET archived_at=updated_at WHERE id='archived'");
  db.prepare('UPDATE sessions SET was_interrupted=1, updated_at=?').run(t1);
  add.run('new', 1, t1);
  await scan(copilot);
  assert.deepEqual(events.map(e => [e.eventKey, e.title]), [[`copilot-session:interrupted:worker:${t1}`, 'example title']]);
  ctx.config.adapters.copilotDataDb.emitInterrupted = false;
  db.exec("UPDATE sessions SET was_interrupted=0, updated_at='2026-01-05T11:01Z' WHERE id='worker'");
  await scan(copilot);
  db.exec("UPDATE sessions SET was_interrupted=1, updated_at='2026-01-05T11:02Z' WHERE id='worker'");
  await scan(copilot);
  assert.equal(events.length, 1);
  ctx.clock = () => Date.parse(t1) + 8 * 86400000;
  await scan(copilot);
  assert.deepEqual(ctx.state.watermarks.copilotDataDb.sessionFlags, {});
});

for (const [name, create, schema, throttle, period] of [
  ['usernoted', noteAdapter, notificationSchema, 250, 60000],
  ['copilot-data-db', copilotAdapter, copilotSchema, 500, 30000],
]) {
  test(`${name} watches the directory, throttles db and WAL changes, and polls after silence`, async t => {
    const {db, ctx, dir} = fixture(t);
    schema(db);
    let now = Date.parse(t1), timer, change, closed = false;
    ctx.clock = () => now;
    ctx.deps.watch = (d, cb) => {
      assert.equal(d, dir); change = cb;
      return Object.assign(new EventEmitter(), {close() { closed = true; }});
    };
    ctx.deps.timers = {
      setTimeout(run, delay) { return timer = {run, at: now + delay}; },
      clearTimeout(v) { if (v === timer) timer = null; },
    };
    const tick = async () => { const {at, run} = timer; now = at; await run(); };
    const adapter = create(ctx);
    adapter.start(); await tick();
    assert.equal(adapter.status().state, 'ok');
    change('change', 'db-shm');
    assert.equal(timer.at, now + period);
    change('rename', 'db-wal'); change('change', 'db');
    assert.equal(timer.at, now + throttle);
    await tick();
    assert.equal(timer.at, now + period);
    await tick();
    assert.equal(adapter.status().lastRunAt, new Date(now).toISOString());
    adapter.stop();
    assert.equal(closed, true);
    assert.equal(timer, null);
  });
}
