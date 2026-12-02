import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { staleRecords } from '../lib/run-attempts.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/prune-records.mjs', import.meta.url));
const RUN = '9001';

test('a record older than the newest attempt that started its key is stale', () => {
  const recordNames = [`eval-records_${RUN}_1_smoke_1`, `eval-records_${RUN}_2_smoke_1`, `eval-records_${RUN}_1_smoke_2`,
    `eval-records_${RUN}_2_check`, `eval-records_${RUN}_1_check`];
  const startedNames = [`eval-started_${RUN}_1_smoke_1`, `eval-started_${RUN}_2_smoke_1`,
    // Attempt 3 started smoke_1 but its record never arrived: neither older record may stand in for it.
    `eval-started_${RUN}_3_smoke_1`, `eval-started_${RUN}_1_smoke_2`, `eval-started_${RUN}_2_check`];
  assert.deepEqual(staleRecords({ recordNames, startedNames, runId: RUN }).sort(),
    [`eval-records_${RUN}_1_check`, `eval-records_${RUN}_1_smoke_1`, `eval-records_${RUN}_2_smoke_1`]);
});

test('records with no newer start, other runs and odd names are left for the report to judge', () => {
  const recordNames = [`eval-records_${RUN}_1_smoke_1`, `eval-records_9002_1_smoke_1`, 'eval-records_9001_1_smoke_1 ',
    `eval-records_${RUN}_01_smoke_1`, 'notes'];
  const startedNames = [`eval-started_9002_5_smoke_1`, `eval-started_${RUN}_x_smoke_1`, `eval-started_${RUN}_2_smoke_1.zip`,
    `eval-started_${RUN}_1_smoke_1`];
  assert.deepEqual(staleRecords({ recordNames, startedNames, runId: RUN }), []);
  assert.deepEqual(staleRecords({ recordNames, startedNames: [], runId: RUN }), []);
});

test('prune-records removes the stale record folders and keeps the rest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-prune-test-'));
  try {
    const records = path.join(dir, 'records'), started = path.join(dir, 'started');
    for (const name of [`eval-records_${RUN}_1_smoke_1`, `eval-records_${RUN}_2_smoke_2`]) {
      fs.mkdirSync(path.join(records, name), { recursive: true });
      fs.writeFileSync(path.join(records, name, 'record.json'), '{}');
    }
    for (const name of [`eval-started_${RUN}_2_smoke_1`, `eval-started_${RUN}_2_smoke_2`]) fs.mkdirSync(path.join(started, name), { recursive: true });
    const run = (env = { EVAL_RUN_ID: RUN }) => spawnSync(process.execPath, [SCRIPT, '--records', records, '--started', started],
      { encoding: 'utf8', env: { ...process.env, ...env } });
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(fs.readdirSync(records), [`eval-records_${RUN}_2_smoke_2`]);
    assert.match(result.stdout, new RegExp(`eval-records_${RUN}_1_smoke_1`));
    assert.notEqual(run({ EVAL_RUN_ID: '' }).status, 0, 'a run id is required');
    // A missing started folder (no marker downloaded) prunes nothing.
    fs.rmSync(started, { recursive: true });
    assert.equal(run().status, 0);
    assert.deepEqual(fs.readdirSync(records), [`eval-records_${RUN}_2_smoke_2`]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
