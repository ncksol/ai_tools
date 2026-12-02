import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freeBytes, dockerRootDir, hostOomLines, memoryPassed, fillMilestones, makeMarkers, markerVerdict, gitConfigLeaks, MEMORY_FILL_SCRIPT }
  from '../lib/run-checks.mjs';

const scanner = fileURLToPath(new URL('../lib/marker-scan.mjs', import.meta.url));

test('free disk falls back to the nearest readable parent, and Docker root falls back to /', () => {
  const tried = [];
  const statfs = dir => { tried.push(dir); if (dir !== '/var') throw new Error('EACCES'); return { bavail: 10n, bsize: 4096 }; };
  assert.equal(freeBytes('/var/lib/docker', statfs), 40960);
  assert.deepEqual(tried, ['/var/lib/docker', '/var/lib', '/var']);
  assert.equal(freeBytes('/x', () => { throw new Error('no'); }), null);
  assert.equal(dockerRootDir(() => '/var/lib/docker\n'), '/var/lib/docker');
  assert.equal(dockerRootDir(() => { throw new Error('no daemon'); }), '/');
});

test('memory passes only on a cgroup kill with no host OOM and a responsive host', () => {
  const before = 'old line\n[1.0] Out of memory: Killed process 10 (old)';
  const after = `${before}\n[2.0] Memory cgroup out of memory: Killed process 42 (node)\n[3.0] Out of memory: Killed process 7 (runner)`;
  assert.deepEqual(hostOomLines(before, after), ['[3.0] Out of memory: Killed process 7 (runner)']);
  assert.deepEqual(hostOomLines(before, `${before}\n[2.0] Memory cgroup out of memory: Killed process 42 (node)`), []);
  const full = fillMilestones('tmpfs filled\nshm filled\n512 MiB allocated\n1024 MiB allocated\n');
  assert.deepEqual(full, { tmpfsFilled: true, shmFilled: true, allocatedMiB: 1024 });
  const good = { oomKilled: true, hostOom: false, maxLagMs: 150, ...full };
  assert.equal(memoryPassed(good), true);
  for (const bad of [{ oomKilled: false }, { hostOom: true }, { maxLagMs: 2000 }, { maxLagMs: null },
    // A kill before the fill reached shm and the Buffers didn't exercise the limit.
    fillMilestones('tmpfs filled\n'), fillMilestones('tmpfs filled\nshm filled\n'), fillMilestones(''),
    fillMilestones('shm filled\n512 MiB allocated\n'), fillMilestones('512 MiB allocated\ntmpfs filled\nshm filled\n')]) {
    assert.equal(memoryPassed({ ...good, ...bad }), false, JSON.stringify(bad));
  }
  // The fill is CommonJS for `node -e` in the image (parsed here, not run).
  assert.doesNotThrow(() => new Function('require', MEMORY_FILL_SCRIPT));
  assert.match(MEMORY_FILL_SCRIPT, /\/run\/eval\/memory-fill/);
});

test('the marker verdict needs the control marker and no other', () => {
  const markers = makeMarkers(['tests-smoke', 'env-GITHUB_TOKEN']);
  assert.deepEqual(Object.keys(markers), ['control', 'tests-smoke', 'env-GITHUB_TOKEN']);
  assert.ok(Object.values(markers).every(v => /^WM_MARKER_[0-9a-f]{24}$/.test(v)));
  assert.notEqual(makeMarkers([]).control, markers.control);
  assert.deepEqual(markerVerdict({ found: ['control'] }, markers), { control: true, leaked: [], passed: true });
  assert.deepEqual(markerVerdict({ found: ['tests-smoke', 'control', 'unknown'] }, markers),
    { control: true, leaked: ['tests-smoke'], passed: false });
  assert.equal(markerVerdict({ found: [] }, markers).passed, false, 'a scan that saw nothing proves nothing');
  assert.equal(markerVerdict(null, markers).passed, false);
});

test('Git config with an auth header or a token is a leak', () => {
  assert.equal(gitConfigLeaks('file:.git/config\tcore.bare=false\nfile:.git/config\tremote.origin.url=https://github.com/ncksol/ai_tools\n'), false);
  assert.equal(gitConfigLeaks('file:.git/config\thttp.https://github.com/.extraheader=AUTHORIZATION: basic eA==\n'), true);
  assert.equal(gitConfigLeaks(`file:.git/config\tremote.origin.url=https://x-access-token:${'a'.repeat(36)}@github.com/x\n`), true);
  assert.equal(gitConfigLeaks(`command line:\turl.x.insteadof=ghs_${'A'.repeat(36)}\n`), true);
});

test('the marker scan finds markers in file contents and names, and skips large files', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-marker-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const markers = makeMarkers(['content', 'name', 'large', 'absent']);
  fs.mkdirSync(path.join(root, 'input/deep'), { recursive: true });
  fs.writeFileSync(path.join(root, 'input/control.txt'), `${markers.control}\n`);
  fs.writeFileSync(path.join(root, 'input/deep/file.bin'), Buffer.concat([Buffer.alloc(1000), Buffer.from(markers.content)]));
  fs.writeFileSync(path.join(root, `${markers.name}.txt`), 'empty');
  fs.writeFileSync(path.join(root, 'large.bin'), Buffer.concat([Buffer.alloc(8 * 1024 * 1024), Buffer.from(markers.large)]));
  fs.symlinkSync('/', path.join(root, 'loop'));
  const run = spawnSync(process.execPath, [scanner], { input: JSON.stringify({ markers, root }), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const scan = JSON.parse(run.stdout);
  assert.deepEqual(scan.found, ['content', 'control', 'name'].sort());
  assert.equal(scan.skipped, 1);
  assert.deepEqual(markerVerdict(scan, markers), { control: true, leaked: ['content', 'name'], passed: false });
});
