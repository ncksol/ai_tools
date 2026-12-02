import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { trialIdentity, workingTree, rescoreIdentity, recordedFacts, launchDescriptor, LEGACY_LAUNCH, IDENTITY_VERSION } from '../lib/identity.mjs';
import { ROOT } from '../lib/tasks.mjs';
import { compare } from '../lib/statistics.mjs';

const copy = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-identity-'));
  for (const f of ['app-pin.json', 'harness', 'eval-container', 'scripts', 'lib', 'tasks']) fs.cpSync(path.join(ROOT, f), path.join(dir, f), { recursive: true });
  return dir;
};
const E33 = 'e33bb8a7829a36fb35710ae5a77e671876a0a457', A8F = 'a8fd810120a4d2e75afaab8368ed300d1bb37f8e';
const inClone = commit => { try { execFileSync('git', ['-C', ROOT, 'cat-file', '-e', `${commit}^{commit}`], { stdio: 'ignore' }); return true; } catch { return false; } };
// Baseline 44322426474 roman-duration trial 1, as run-host recorded it (identity version 1).
const recordedV1 = commit => ({ app: 'e76e6371040aaa32b8d2b8ee1767f44f63bd19533e69195db426fc055072e5f8', harness: '28f33547ad103be2e3b4138d15a0aea2cdbbbdaaad2237a937e73f25b51c7bbb',
  container: 'sha256:f290e700082827f217a67d63068b63e79682ee5be03abe0e002bd9430724b526', runner: 'arm64/4/16722051072', caps: '15/2700',
  task: '51a387f7b82ba6af6b3444039828a44efd788229c61931343c8d2c4f936bebb2', driver: commit, retryPolicy: 'infra-once-shared-caps-v1' });

test('J3, R4 and R15: a trial identity changes with what the container receives and runs, not with grading or unused files', () => {
  const dir = copy();
  try {
    const before = trialIdentity(workingTree(dir), 'roman-duration');
    assert.equal(before.identityVersion, IDENTITY_VERSION);
    // Grading, and files a trial never receives: the answer sheet, the runner smoke script, the image recipe (the image
    // is identified by its built config digest), hidden tests and grading-only task fields.
    for (const [file, text] of [['lib/trace.mjs', '// grading change'], ['lib/policy.mjs', '// not imported in the container'],
      ['harness/answers.md', 'New answer.'], ['eval-container/app-boot-smoke.sh', '# comment'], ['eval-container/Dockerfile', '# recipe comment'],
      ['tasks/roman-duration/task.toml', 'owner_models = ["sol:low"]'], ['lib/metrics.mjs', '// after the spend guard'],
      ['tasks/roman-duration/tests/added.test.mjs', '// hidden']]) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.appendFileSync(path.join(dir, file), `\n${text}\n`);
    }
    assert.deepEqual(trialIdentity(workingTree(dir), 'roman-duration'), before);
    // What the container receives (kickoff parts, files, seed bytes and modes) and runs (driver, spend guard), and the
    // task fields and effective caps the driver reads.
    for (const [label, change, field] of [
      ['shared kickoff rules', d => fs.appendFileSync(path.join(d, 'harness/kickoff-rules.md'), '\nNew rule.\n'), 'inputs'],
      ['agent instructions', d => fs.appendFileSync(path.join(d, 'harness/instructions.md'), '\nMore.\n'), 'inputs'],
      ['task kickoff notes', d => fs.appendFileSync(path.join(d, 'tasks/roman-duration/harness/kickoff.md'), '\nNote.\n'), 'inputs'],
      ['seed bytes', d => fs.appendFileSync(path.join(d, 'tasks/roman-duration/environment/seed/SPEC.md'), '\nAlso a CLI.\n'), 'inputs'],
      ['seed file mode', d => fs.chmodSync(path.join(d, 'tasks/roman-duration/environment/seed/package.json'), 0o755), 'inputs'],
      ['driver', d => fs.appendFileSync(path.join(d, 'scripts/driver.mjs'), '\n// driver change\n'), 'driver'],
      ['spend guard', d => fs.writeFileSync(path.join(d, 'lib/metrics.mjs'), fs.readFileSync(path.join(d, 'lib/metrics.mjs'), 'utf8').replace('nano / 1e11', 'nano / 1e10')), 'driver'],
      ['effective timeout', d => { const p = path.join(d, 'tasks/roman-duration/task.toml'); fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('timeout_seconds = 2700', 'timeout_seconds = 1800')); }, 'caps'],
      ['app pin', d => { const p = path.join(d, 'app-pin.json'); fs.writeFileSync(p, JSON.stringify({ ...JSON.parse(fs.readFileSync(p, 'utf8')), version: 'other' })); }, 'app'],
    ]) {
      const scratch = copy();
      try {
        change(scratch);
        assert.notEqual(trialIdentity(workingTree(scratch), 'roman-duration')[field], before[field], label);
      } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('J3: run-host assembles the inputs and launch from lib/launch.mjs, the code identity fingerprints', () => {
  const host = fs.readFileSync(path.join(ROOT, 'scripts/run-host.mjs'), 'utf8');
  for (const use of ['kickoffText(', 'INPUT_FILES', 'seedDir(', 'dockerRunArgs(', 'HOST_TIMEOUT_PAD_SECONDS']) assert.ok(host.includes(use), use);
  assert.ok(!host.includes("'--cpus'") && !host.includes('kickoff-rules.md'), 'no second copy of the launch or the kickoff assembly');
  // The baseline descriptor is preserved only for the exact collector launch fragment and approved wrapper bytes.
  assert.deepEqual(launchDescriptor(workingTree(ROOT).read), LEGACY_LAUNCH);
});

test('neither a different Docker limit nor an unrecognized wrapper command is normalized away', async () => {
  const before = trialIdentity(workingTree(ROOT), 'smoke');
  for (const [from, to] of [
    ["'--cpus', '4'", "'--cpus', '3'"],
    ["'--no-warnings', '/harness/scripts/collect-trial.mjs'", "'--trace-warnings', '/harness/scripts/collect-trial.mjs'"],
  ]) {
    const dir = copy();
    try {
      const launch = path.join(dir, 'lib/launch.mjs');
      const source = fs.readFileSync(launch, 'utf8');
      assert.ok(source.includes(from));
      fs.writeFileSync(launch, source.replace(from, to));
      const changed = await import(pathToFileURL(path.join(dir, 'lib/identity.mjs')));
      const after = changed.trialIdentity(changed.workingTree(dir), 'smoke');
      assert.notEqual(after.launch, before.launch, to);
      assert.deepEqual(after, { ...before, launch: after.launch });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('changing only the wrapper source changes the v3 launch identity', () => {
  const tree = workingTree(ROOT);
  const baseline = trialIdentity(tree, 'smoke');
  const wrapper = 'scripts/collect-trial.mjs', source = String(tree.read(wrapper));
  assert.ok(source.includes("stdio: 'inherit'"));
  const changed = timeout => trialIdentity({ ...tree, read: file => file === wrapper
    ? source.replace("stdio: 'inherit'", `stdio: 'inherit', timeout: ${timeout}`) : tree.read(file) }, 'smoke');
  const first = changed(1000);
  assert.notEqual(first.launch, baseline.launch);
  assert.notEqual(first.launch, changed(2000).launch);
  assert.deepEqual(first, { ...baseline, launch: first.launch });
});

test('J4: results recorded at either baseline commit re-score to the current identity, with the image config from its build receipt', t => {
  const commits = [E33, A8F].filter(inClone);
  if (!commits.length) return t.skip('baseline commits are not in this checkout');
  for (const commit of commits) {
    const now = trialIdentity(workingTree(ROOT), 'roman-duration');
    const { identity, note } = rescoreIdentity(recordedV1(commit), ROOT, 'roman-duration', { caps: { budgetUsd: 15, timeoutSeconds: 2700 } });
    assert.equal(note, null);
    for (const k of ['app', 'inputs', 'driver', 'launch', 'task', 'caps', 'identityVersion']) assert.equal(identity[k], now[k], `${commit.slice(0, 7)} ${k}`);
    assert.equal(identity.container, 'sha256:acf83faba48b0a892b7fae4686989cf3014679a03d630c25b015e12f1184855f');
    assert.deepEqual([identity.evalCommit, identity.image, identity.harness], [commit, recordedV1(commit).container, undefined]);
  }
  const { identity, note } = rescoreIdentity({ ...recordedV1(commits[0]), container: 'sha256:' + '9'.repeat(64) }, ROOT, 'smoke');
  assert.equal(identity.container, `unknown:sha256:${'9'.repeat(64)}`);
  assert.match(note, /no build receipt/);
});

test('rescoring refuses a launch it does not recognise and a commit the clone lacks, keeping the recorded identity', t => {
  if (!inClone(E33)) return t.skip('baseline commit is not in this checkout');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-legacy-'));
  try {
    execFileSync('sh', ['-c', `git -C "${ROOT}" archive ${E33} | tar -x -C "${dir}"`]);
    const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@example.invalid', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@example.invalid' } }).trim();
    git('init', '--quiet');
    const host = path.join(dir, 'scripts/run-host.mjs');
    fs.writeFileSync(host, fs.readFileSync(host, 'utf8').replace("'--cpus', '4'", "'--cpus', '2'"));
    git('add', '.'); git('commit', '--quiet', '-m', 'other launch');
    const changed = git('rev-parse', 'HEAD');
    let result = rescoreIdentity(recordedV1(changed), dir, 'roman-duration');
    assert.deepEqual(result.identity, recordedV1(changed));
    assert.match(result.note, /not a recognised one/);
    result = rescoreIdentity(recordedV1('f'.repeat(40)), dir, 'roman-duration');
    assert.match(result.note, /not in this clone/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// Version 1 and 2 results came from the earlier private eval repository, whose commits this repository doesn't have.
test('a legacy result whose eval commit is not in this clone, or that names none, keeps its recorded identity', () => {
  const missing = recordedV1('f'.repeat(40));
  let { identity, note } = rescoreIdentity(missing, ROOT, 'roman-duration');
  assert.deepEqual(identity, missing);
  assert.match(note, /not in this clone/);
  ({ identity, note } = rescoreIdentity({ ...missing, driver: 'local' }, ROOT, 'roman-duration'));
  assert.deepEqual(identity, { ...missing, driver: 'local' });
  assert.match(note, /names no eval commit/);
});

const row = (task, trial, identity, extra = {}) => ({ task, trial, identity, status: 'complete', split: 'regression', passed: true, violations: 0,
  trace: { complete: true, checks: {} }, wallSeconds: 100, costUsd: 1, scorer: `code:${task}`, ...extra });
const v3 = { identityVersion: 3, app: 'a', inputs: 'i', container: 'sha256:c', runner: 'r', caps: '15/2700', task: 't', driver: 'd', launch: 'l' };
const tasks = ['a', 'b', 'c', 'd', 'e', 'f'];

test('compare pairs re-scored results across eval commits and refuses an unconverted row; the retry policy matters only to a retry', () => {
  const baseline = tasks.map(t => row(t, 1, { ...v3, evalCommit: 'e33bb8a', image: 'sha256:1', retryPolicy: 'infra-once-shared-caps-v1' }));
  const candidate = tasks.map(t => row(t, 1, { ...v3, evalCommit: 'a8fd810', image: 'sha256:2', retryPolicy: 'infra-once-shared-caps-v2' }));
  assert.doesNotThrow(() => compare(baseline, candidate));
  const legacy = candidate.map((r, i) => i ? r : { ...r, identity: recordedV1(A8F) });
  assert.throws(() => compare(baseline, legacy), /identity mismatch/i);
  const retriedRow = candidate.map((r, i) => i ? r : { ...r, attempt: { number: 2, final: true } });
  assert.throws(() => compare(baseline, retriedRow), /identity mismatch/i, 'a retry under another retry policy');
});

test('J6: a regrade keeps run-host\'s attempt facts, so compare still pairs the final attempt of a retried trial', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-regrade-'));
  try {
    const attempt = { number: 1, final: false, policy: 'infra-once-shared-caps-v2', retry: 'candidate-a-1-retry' };
    fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ attempt, source: { arm: 'candidate' }, status: 'infra_error' }));
    assert.deepEqual(recordedFacts(dir), { attempt, source: { arm: 'candidate' } });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const identity = { ...v3, retryPolicy: 'infra-once-shared-caps-v2' };
  const baseline = tasks.map(t => row(t, 1, identity));
  const candidate = [...tasks.map(t => row(t, 1, identity, t === 'a' ? { attempt: { number: 2, final: true } } : {})),
    row('a', 1, identity, { status: 'infra_error', attempt: { number: 1, final: false } })];
  assert.doesNotThrow(() => compare(baseline, candidate));
});

test('J7: two unconverted rows pair only when their whole recorded identity matches', () => {
  const v2 = { identityVersion: 2, app: 'a', container: 'sha256:recipe', harness: 'h', runner: 'r', caps: '15/2700', task: 't', driver: 'd', launch: 'l' };
  const baseline = tasks.map(t => row(t, 1, { ...v2, evalCommit: 'e33bb8a', image: 'sha256:1' }));
  assert.doesNotThrow(() => compare(baseline, tasks.map(t => row(t, 1, { ...v2, evalCommit: 'a8fd810', image: 'sha256:2' }))));
  assert.throws(() => compare(baseline, tasks.map(t => row(t, 1, { ...v2, harness: 'other instructions' }))), /identity mismatch/i);
});

test('G4: a legacy retry re-scores with the caps its identity recorded, or not at all', t => {
  if (!inClone(E33)) return t.skip('baseline commit is not in this checkout');
  const now = trialIdentity(workingTree(ROOT), 'roman-duration');
  let { identity, note } = rescoreIdentity(recordedV1(E33), ROOT, 'roman-duration');
  assert.deepEqual([identity.caps, note], [now.caps, null], 'no driver caps: the identity\'s 15/2700');
  ({ identity, note } = rescoreIdentity({ ...recordedV1(E33), caps: '20/3600' }, ROOT, 'roman-duration'));
  assert.equal(identity.caps, '15/2700', 'recorded task caps, capped as the driver caps them');
  const { caps, ...uncapped } = recordedV1(E33);
  ({ identity, note } = rescoreIdentity(uncapped, ROOT, 'roman-duration'));
  assert.deepEqual(identity, uncapped);
  assert.match(note, /no recorded caps/);
});
