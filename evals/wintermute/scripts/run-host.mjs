import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync, execFileSync } from 'node:child_process';
import { ROOT, taskConfig, verifyOrigin } from '../lib/tasks.mjs';
import { agentTools, loadEvidence, gradeEvidence, gradeInterruptedTrial, scanOriginObjects } from '../lib/evidence.mjs';
import { validateCredential, scanArtifacts, assertCleanBytes } from '../lib/security.mjs';
import { retainTrial } from '../lib/retention.mjs';
import { cleanupTrial } from '../lib/cleanup.mjs';
import { accountClientId, accountGate, preflightVerdict, readWsFrames, recordedSessions } from '../lib/account.mjs';
import { trialSummary, preflightSummary } from '../lib/summary.mjs';
import { RETRY_POLICY, trialCaps, attemptSpend, retryDecision } from '../lib/retry.mjs';
import { trialIdentity, workingTree } from '../lib/identity.mjs';
import { readImagePin, verifyPinnedImage } from '../lib/image.mjs';
import { kickoffText, INPUT_FILES, seedDir, dockerRunArgs, HOST_TIMEOUT_PAD_SECONDS, COLLECTOR_MOUNTS } from '../lib/launch.mjs';
import { CAPTURE_DONE, RETIRED_PACK, restoreRetiredHeads } from '../lib/retired-heads.mjs';

const task = taskConfig(process.env.EVAL_TASK ?? 'smoke');
const trial = Number(process.env.EVAL_TRIAL ?? 1);
const arm = process.env.EVAL_ARM ?? 'candidate';
// Account preflight: boot the pinned App with the seeded credential and stop before any session.
const preflight = process.env.EVAL_PREFLIGHT === '1';
const ref = process.env.AI_TOOLS_REF;
if (!/^[a-f0-9]{40}$/.test(ref ?? '') || !/^[a-zA-Z0-9_-]{1,32}$/.test(arm) || !Number.isInteger(trial) || trial < 1 || trial > 5) throw new Error('Invalid eval identity');
const credential = validateCredential(process.env.COPILOT_EVAL_PAT);
delete process.env.COPILOT_EVAL_PAT;
// Only the pinned image runs a trial: anything else is refused before the trial starts. Trials use its id, which a
// later tag move can't change.
const imagePin = readImagePin(ROOT);
const { id: image, config: imageConfig } = verifyPinnedImage(imagePin, process.env.EVAL_IMAGE || imagePin.tag);
const source = path.resolve(process.env.PLUGIN_SOURCE ?? 'plugin-source');
const resultsRoot = path.resolve(process.env.EVAL_RESULTS_ROOT ?? path.join(os.homedir(), 'wintermute-eval/results'));
if (resultsRoot === ROOT || resultsRoot.startsWith(ROOT + path.sep)) throw new Error('Retained results must be outside the job workspace');
const runId = process.env.GITHUB_RUN_ID
  ? `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT ?? '1'}` : String(Date.now());
if (!/^\d+(?:-\d+)?$/.test(runId)) throw new Error('Invalid result run identity');
const trialBase = preflight ? `${arm}-account-preflight` : `${arm}-${task.id}-${trial}`;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wintermute-trial-'));
const hash = dir => {
  const sum = crypto.createHash('sha256');
  for (const f of fs.readdirSync(dir, { recursive: true }).sort()) {
    const p = path.join(dir, f);
    if (fs.lstatSync(p).isSymbolicLink()) throw new Error('Source link refused');
    if (fs.statSync(p).isFile()) sum.update(f).update(fs.readFileSync(p));
  }
  return sum.digest('hex');
};
const names = [];
let current;
// Each attempt has its own output folder, container and retained trial; a retry is kept as <trial>-retry.
function startAttempt(number) {
  const raw = path.join(temp, number === 1 ? 'raw' : `raw-${number}`);
  fs.mkdirSync(raw);
  const trialId = number === 1 ? trialBase : `${trialBase}-retry`;
  const name = `wintermute-eval-${crypto.randomUUID()}`;
  names.push(name);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT,
    `container_name=${name}\n${number === 1 ? `temp_dir=${temp}\n` : ''}`);
  current = { number, raw, trialId, output: path.join(resultsRoot, runId, trialId), name };
  return current;
}
startAttempt(1);
let exitCode = 1;
let identity = {};
let publishing = false;
// A graded attempt not yet published. A later host error publishes this grade, never a generic infra result.
let pending = null;
const exactSecrets = credential ? [credential] : [];
function driverInterruption(raw, run, runResultExists) {
  const stderr = run.stderr?.split(/\r?\n/) ?? [];
  const file = path.join(raw, 'driver-exit.json');
  let exit = null;
  if (fs.existsSync(file)) {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      const code = value?.exitCode, signal = value?.signal;
      const normalCode = Number.isInteger(code) && code >= 0 && code <= 255;
      const knownSignal = typeof signal === 'string' && Object.hasOwn(os.constants.signals, signal);
      if (value?.schema !== 1 || typeof value.runResultExists !== 'boolean' ||
          !(signal === null && (normalCode || code === null) || code === null && knownSignal)) {
        throw new Error('Invalid driver exit record');
      }
      exit = { exitCode: code, signal, runResultExists: value.runResultExists };
    } catch {
      console.warn('Could not read the trial driver exit record.');
    }
  }
  if (exit?.signal || stderr.includes('Trial driver ended by a signal.')) {
    return { reason: exit?.signal ? `Trial driver ended by ${exit.signal}` : 'Trial driver ended by a signal; no usable signal record', exit };
  }
  // A spawnSync error/signal is from the host's Docker process. Docker reserves 125–127 for startup failures;
  // those same codes can come from the driver once the wrapper has started.
  const startupStatus = [125, 126, 127].includes(run.status);
  const wrapperStarted = stderr.includes('Trial wrapper starting driver.');
  if (run.error || run.signal || startupStatus && !wrapperStarted && !exit) return null;
  const ordinaryExit = exit && stderr.includes('Trial driver exit recorded.') && exit.runResultExists === runResultExists &&
    (exit.exitCode === run.status || exit.exitCode === null && wrapperStarted && [126, 127].includes(run.status));
  if (!ordinaryExit && (!runResultExists || run.status > 128)) {
    return { reason: `Could not verify how the trial driver ended (Docker exit ${run.status ?? 'unknown'})`, exit };
  }
  return null;
}

function publish(result, summary) {
  const { raw, trialId } = current;
  publishing = true;
  fs.writeFileSync(path.join(raw, 'results.json'), JSON.stringify(result, null, 2));
  fs.writeFileSync(path.join(raw, 'summary.md'), summary);
  // Regenerate after host-side grading; do not retain the driver's now-stale manifest.
  fs.rmSync(path.join(raw, 'MANIFEST.sha256'), { force: true });
  const files = scanArtifacts(raw, exactSecrets);
  fs.writeFileSync(path.join(raw, 'MANIFEST.sha256'), files.sort().map(f =>
    `${crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')}  ${path.relative(raw, f)}`).join('\n') + '\n');
  const retained = retainTrial(resultsRoot, runId, trialId, raw, {
    keepRuns: Number(process.env.EVAL_RESULTS_KEEP_RUNS ?? 20), exactSecrets,
  });
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `results_path=${path.join(retained.path, 'results.json')}\n`);
  console.log(summary);
  if (retained.pruned.length) console.log(`Retention removed old managed result runs: ${retained.pruned.join(', ')}`);
  publishing = false;
  pending = null;
}
try {
  const actualRef = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (actualRef !== ref) throw new Error('Plugin checkout does not match requested SHA');
  const pin = JSON.parse(fs.readFileSync(path.join(ROOT, 'app-pin.json'), 'utf8'));
  if (preflight && !credential) throw new Error('Account preflight needs COPILOT_EVAL_PAT');
  if (credential) accountClientId(pin);
  let oracleFile = null;
  if (!preflight) {
    oracleFile = path.join(ROOT, 'oracle-results', `${task.id}.json`);
    if (!fs.existsSync(oracleFile)) throw new Error('Missing oracle results; run scripts/oracle.mjs with --image and --output oracle-results');
    const oracle = JSON.parse(fs.readFileSync(oracleFile, 'utf8'));
    if (oracle.task !== task.id || oracle.seed.passed !== false || oracle.reference.passed !== true ||
        oracle.seed.network !== 'none' || oracle.reference.network !== 'none') throw new Error('Task oracles did not pass in network-free containers');
  }
  const plugin = path.join(temp, 'plugin');
  const pluginDest = path.join(plugin, 'ghcp/plugins/wintermute');
  fs.mkdirSync(path.dirname(pluginDest), { recursive: true });
  fs.cpSync(path.join(source, 'ghcp/plugins/wintermute'), pluginDest, { recursive: true, dereference: false });
  const version = JSON.parse(fs.readFileSync(path.join(pluginDest, 'plugin.json'), 'utf8')).version;
  fs.mkdirSync(path.join(plugin, '.github/plugin'), { recursive: true });
  fs.writeFileSync(path.join(plugin, '.github/plugin/marketplace.json'), JSON.stringify({ name: 'ai-tools',
    owner: { name: 'ncksol' }, plugins: [{ name: 'wintermute', source: './ghcp/plugins/wintermute', version }] }));
  const pluginHash = hash(pluginDest);
  const coreAgent = fs.readFileSync(path.join(pluginDest, 'com.github.copilot/agents/wintermute-core.agent.md'));
  const coreAgentSha256 = crypto.createHash('sha256').update(coreAgent).digest('hex');
  // Version 3 names what changes a trial's behaviour (lib/identity.mjs); the eval commit and image id are provenance.
  identity = {
    ...trialIdentity(workingTree(ROOT), task.id), container: imageConfig, image,
    runner: `${os.arch()}/${os.cpus().length}/${os.totalmem()}`,
    evalCommit: execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    credentialType: credential ? 'fine-grained-pat' : 'absent',
    requestedRootModel: 'claude-opus-5.5', requestedRootEffort: 'medium', node: process.version,
    switches: 'headless=1,disable_ask=1', costFormula: 'dedup-usage-compaction-nano-aiu-v1', retryPolicy: RETRY_POLICY,
  };
  // The container's inputs, as lib/launch.mjs defines them and trial identity fingerprints them.
  const input = path.join(temp, 'input');
  fs.mkdirSync(input);
  fs.cpSync(path.join(ROOT, seedDir(task.id)), path.join(input, 'seed'), { recursive: true });
  for (const [from, to] of INPUT_FILES) fs.copyFileSync(path.join(ROOT, from), path.join(input, to));
  const { dir: ignored, ...taskMetadata } = task;
  fs.writeFileSync(path.join(input, 'kickoff.md'), kickoffText(p => fs.readFileSync(path.join(ROOT, p)), task.id));

  const collectorHash = crypto.createHash('sha256');
  for (const file of COLLECTOR_MOUNTS) collectorHash.update(file).update('\0').update(fs.readFileSync(path.join(ROOT, file))).update('\0');
  const collectorSha256 = collectorHash.digest('hex');

  function runAttempt(caps) {
    const { raw, name, number } = current;
    fs.writeFileSync(path.join(input, 'config.json'), JSON.stringify({ task: taskMetadata, trial, identity, attempt: number, caps,
      mode: preflight ? 'preflight' : 'trial',
      modelLogin: 'ncksol', outputUid: process.getuid(), outputGid: process.getgid() }));
    const run = spawnSync('docker', dockerRunArgs({ name, plugin, input, raw, root: ROOT, image }), {
        input: credential ?? '', encoding: 'utf8', timeout: (task.timeout_seconds + HOST_TIMEOUT_PAD_SECONDS) * 1000,
        maxBuffer: 8 * 1024 * 1024,
      });
    // The raw folder is the container's /out, so the oracle result joins it only after the container has exited.
    // Whatever the container left at that path (a file or a link) is replaced, never written through.
    if (oracleFile) {
      const dest = path.join(raw, 'oracle.json');
      fs.rmSync(dest, { recursive: true, force: true });
      fs.copyFileSync(oracleFile, dest, fs.constants.COPYFILE_EXCL);
    }
    // Quarantine the container output until its inflated Git objects have been scanned.
    const exported = path.join(raw, RETIRED_PACK), capture = path.join(temp, `retired-heads-${number}.pack`);
    if (fs.lstatSync(exported, { throwIfNoEntry: false })) fs.renameSync(exported, capture);
    fs.writeFileSync(path.join(raw, 'container.log'), `${run.stdout ?? ''}${run.stderr ?? ''}`);
    scanArtifacts(raw, exactSecrets);
    const runFile = path.join(raw, 'run-result.json');
    const hasRunResult = fs.existsSync(runFile);
    const driverFailure = preflight ? null : driverInterruption(raw, run, hasRunResult);
    if (!hasRunResult && !driverFailure) throw new Error('Container did not export its run result');
    let driver = null;
    if (hasRunResult) {
      try { driver = JSON.parse(fs.readFileSync(runFile, 'utf8')); }
      catch (error) {
        if (!driverFailure) throw error;
        console.warn('Interrupted trial has an unreadable driver result.');
      }
    }
    const trialSource = { aiToolsRef: ref, pluginVersion: version, pluginHash, coreAgentSha256, arm };
    fs.writeFileSync(path.join(raw, 'wintermute-core.agent.md'), coreAgent);
    if (driver) {
      driver.source = trialSource;
      fs.writeFileSync(runFile, JSON.stringify(driver, null, 2));
    }
    return { run, driver, capture, driverFailure, trialSource };
  }

  function retainCapture({ run, capture }, origin) {
    const { raw, number } = current;
    const record = { schema: 1, collectorSha256, status: 'unavailable', reason: 'Capture did not complete; see container.log' };
    let reviewGitDir = null;
    if (!run.error && run.stdout?.trimEnd().split('\n').at(-1) === CAPTURE_DONE) {
      try {
        if (!fs.existsSync(capture)) throw new Error('Missing captured pack');
        reviewGitDir = restoreRetiredHeads(capture, origin, path.join(temp, `review-objects-${number}.git`), exactSecrets);
        assertCleanBytes(fs.readFileSync(capture), exactSecrets);
        fs.copyFileSync(capture, path.join(raw, RETIRED_PACK), fs.constants.COPYFILE_EXCL);
        const hasBundle = fs.existsSync(path.join(raw, 'origin.bundle'));
        record.status = reviewGitDir ? 'saved' : hasBundle ? 'empty' : 'no_origin';
        delete record.reason;
      } catch {
        reviewGitDir = null;
        record.reason = 'Captured pack failed validation (Git integrity, size or credential scan)';
        console.warn(`${record.reason}; keeping the trial without supplemental Git evidence.`);
      }
    }
    fs.writeFileSync(path.join(raw, 'retired-heads.json'), JSON.stringify(record, null, 2));
    return reviewGitDir;
  }

  function gradeTrial(attempt) {
    const { run, driver, driverFailure, trialSource } = attempt;
    const { raw, number } = current;
    const origin = path.join(raw, 'origin-check.git');
    const bundle = path.join(raw, 'origin.bundle');
    const hasBundle = fs.existsSync(bundle);
    try {
      if (hasBundle && driverFailure) {
        // The driver may have died before finishing its export. Do not publish its primary Git bundle unchecked.
        const quarantine = path.join(temp, `interrupted-${number}.bundle`);
        fs.renameSync(bundle, quarantine);
        try {
          execFileSync('git', ['clone', '--bare', quarantine, origin], { stdio: 'pipe' });
          scanOriginObjects(origin, exactSecrets);
          fs.renameSync(quarantine, bundle);
        } catch {
          fs.rmSync(origin, { recursive: true, force: true });
          console.warn('Discarding the interrupted trial\'s primary Git bundle because it could not be verified.');
        }
      } else if (hasBundle) execFileSync('git', ['clone', '--bare', bundle, origin], { stdio: 'pipe' });
      const retiredGitDir = retainCapture(attempt, origin);
      const hidden = hasBundle && !driverFailure ? verifyOrigin(origin, task.id, { image }) : null;
      let grade;
      if (driver) {
        try { grade = gradeEvidence(loadEvidence(raw, task.id, agentTools(pluginDest), { retiredGitDir }), hidden, identity, trial); }
        catch (error) {
          if (!driverFailure) throw error;
          console.warn('Interrupted trial has no usable trace evidence.');
        }
      }
      if (driverFailure) return { result: { ...gradeInterruptedTrial(task, identity, trial, driverFailure, grade), source: trialSource }, exit: 1 };
      const result = { ...grade, source: trialSource };
      const exit = run.status === 0 && result.passed && result.violations === 0 &&
        result.trace.complete && result.status === 'complete' ? 0 : 1;
      return { result, exit };
    } finally {
      if (hasBundle) fs.rmSync(origin, { recursive: true, force: true });
    }
  }
  const summarise = result => trialSummary(result, { taskId: task.id, trial, arm, resultsPath: path.join(current.output, 'results.json') });

  const caps = trialCaps(task);
  const first = runAttempt(caps);
  const { run, driver, driverFailure } = first;
  if (preflight || !driverFailure && driver.reason === 'credential_missing') retainCapture(first);
  if (preflight) {
    const frames = readWsFrames(current.raw) ?? [];
    const gate = accountGate(frames);
    const sessions = recordedSessions(current.raw, frames);
    const verdict = preflightVerdict(gate, sessions);
    if (driver.reason !== 'preflight') verdict.reasons.push(`driver: ${driver.error ?? driver.reason}`);
    const passed = verdict.passed && driver.reason === 'preflight';
    const result = { schema: 1, mode: 'preflight', identity, app: driver.app, source: driver.source, credential: driver.credential,
      status: passed ? 'preflight_passed' : gate.status === 'failed' || gate.account ? 'account_gate_failed' : 'infra_error',
      passed, reasons: verdict.reasons, accountGate: gate, sessions };
    exitCode = run.status === 0 && passed ? 0 : 1;
    publish(result, preflightSummary(result, { arm, resultsPath: path.join(current.output, 'results.json') }));
  } else if (!driverFailure && driver.reason === 'credential_missing') {
    const result = { schema: 1, task: task.id, trial, identity, status: 'credential_missing',
      passed: false, credential: 'absent', app: driver.app, source: driver.source,
      boot: 'passed', pluginInstall: 'passed', costUsd: null };
    exitCode = run.status === 0 ? 0 : 1;
    publish(result, summarise(result));
  } else {
    let { result, exit } = gradeTrial(first);
    pending = { result, number: 1 };
    exitCode = exit;
    let spend = null, decision;
    try { decision = retryDecision(result, () => (spend = attemptSpend(current.raw)), caps, driver); }
    catch (error) { decision = { retry: false, reason: `retry accounting failed (${String(error.message ?? error).split('\n')[0].slice(0, 120)})` }; }
    result.attempt = { number: 1, final: !decision.retry, policy: RETRY_POLICY, caps, countedUsd: spend?.usd ?? null,
      retry: decision.retry ? `${trialBase}-retry` : null, retryDecision: decision.reason };
    exitCode = exit;
    publish(result, summarise(result));
    if (decision.retry) {
      const previous = { trial: trialBase, status: result.status, termination: result.termination,
        infraErrors: result.infraErrors, countedUsd: decision.spentUsd, agentSeconds: decision.usedSeconds };
      startAttempt(2);
      const retry = runAttempt(decision.caps);
      ({ result, exit } = gradeTrial(retry));
      result.attempt = { number: 2, final: true, policy: RETRY_POLICY, caps: decision.caps, retryOf: trialBase, previous };
      pending = { result, number: 2 };
      exitCode = exit;
      publish(result, summarise(result));
    }
  }
} catch (error) {
  if (publishing) throw error;
  fs.writeFileSync(path.join(current.raw, 'host-error.log'), `${error.stack ?? error}\n`);
  exitCode = 1;
  if (pending) {
    const { result, number } = pending;
    result.attempt = { ...result.attempt, number, final: true, policy: RETRY_POLICY, retry: null,
      retryDecision: `not retried: host error after grading (${String(error.message ?? error).split('\n')[0].slice(0, 120)}); see host-error.log` };
    publish(result, trialSummary(result, { taskId: task.id, trial, arm, resultsPath: path.join(current.output, 'results.json') }));
  } else publish({ schema: 1, task: task.id, trial, identity, status: 'infra_error', passed: false,
    infraErrors: ['Host setup or grading failed; see host-error.log'], costUsd: null, wallSeconds: null,
    violations: null, trace: { complete: false, checks: {} },
    attempt: { number: current.number, final: true, policy: RETRY_POLICY, ...(current.number > 1 ? { retryOf: trialBase } : {}),
      retryDecision: 'host setup or grading failures are not retried' } },
  `### ${preflight ? 'Account preflight' : `${task.id}, trial ${trial}`}, ${arm}${current.number > 1 ? ', attempt 2 (retry)' : ''}\n\n` +
  '**Infrastructure failure:** host setup or grading failed; see `host-error.log`. ' +
  `Task, cost, time and invariants are not fully evaluable. Results: \`${path.join(current.output, 'results.json')}\`\n\n`);
  console.error('Host setup or grading failed; scanned diagnostics were retained.');
} finally {
  for (const name of names) spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
  try { cleanupTrial(temp, image); }
  catch (error) {
    console.error(`Trial cleanup failed at ${temp}: ${error.message}`);
    exitCode = 1;
  }
}
process.exitCode = exitCode;
