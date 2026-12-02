import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PATTERNS, REJECTION_CODES, SCHEMAS } from './eval-run-codes.mjs';

// eval-run's gate (decision 6 of ncksol/ai_tools#163): validates the dispatch inputs and proves that the commit under
// test and the pinned eval-run commit are each on main, or the head of an open ncksol/ai_tools PR, before the run job
// gets a secret or the hidden files. It runs pinned code only and never runs or checks out the commit under test.

export const REPO = 'ncksol/ai_tools';
export const REPO_URL = `https://github.com/${REPO}`;
const PR_NUMBER = /^[1-9][0-9]{0,8}$/;
const MAX_TASKS = 10, MAX_OPEN_PR_PAGES = 10;

// Each input is validated alone; an invalid one is null in the gate record and is never echoed.
export function parseInputs(env) {
  const raw = name => env[`EVAL_INPUT_${name}`] ?? '';
  const sha = PATTERNS.sha.test(raw('SHA')) ? raw('SHA') : null;
  const prText = raw('PR').trim();
  const pr = prText === '' ? null : PR_NUMBER.test(prText) ? Number(prText) : undefined;
  const mode = ['check', 'trials'].includes(raw('MODE')) ? raw('MODE') : null;
  const list = raw('TASKS').split(',').map(t => t.trim());
  const tasks = list.length >= 1 && list.length <= MAX_TASKS && list.every(t => PATTERNS.task.test(t)) &&
    new Set(list).size === list.length ? list : null;
  const trials = /^[1-5]$/.test(raw('TRIALS').trim()) ? Number(raw('TRIALS').trim()) : null;
  const baseline = raw('BASELINE') === 'true' ? true : raw('BASELINE') === 'false' ? false : null;
  const inputs = { sha, pr: pr ?? null, mode, tasks, trials, baseline };
  const valid = sha !== null && pr !== undefined && mode !== null && tasks !== null && trials !== null && baseline !== null;
  return { inputs, valid, prValid: pr !== undefined };
}

export function matrixFor(inputs, ok) {
  if (!ok) return { include: [] };
  if (inputs.mode === 'check') return { include: [{ key: 'check', task: '', trial: 0 }] };
  return { include: inputs.tasks.flatMap(task => Array.from({ length: inputs.trials },
    (_, i) => ({ key: `${task}_${i + 1}`, task, trial: i + 1 }))) };
}

// GitHub REST reads. Returns { status, body } for 200 and 404; anything else throws, so the gate reports gate_error.
export function createApi({ token, fetchImpl = fetch, base = 'https://api.github.com' } = {}) {
  return async route => {
    const response = await fetchImpl(`${base}${route}`, { headers: { Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(30000) });
    if (response.status === 404) return { status: 404, body: null };
    if (response.status !== 200) throw new Error(`GitHub API ${route} returned ${response.status}`);
    return { status: 200, body: await response.json() };
  };
}

// Git proofs against the repository itself: main's full history in a fresh bare repository (no partial clone, so a
// fork commit can never be fetched lazily by its SHA), and branch heads from ls-remote.
export function createGit({ url = REPO_URL, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-gate-')) } = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (args, { check = true } = {}) => {
    const run = spawnSync('git', args, { env, encoding: 'utf8', timeout: 300000, maxBuffer: 16 * 1024 * 1024 });
    if (run.error) throw run.error;
    if (check && run.status !== 0) throw new Error(`git ${args[0] === '--git-dir' ? args[2] : args[0]} failed`);
    return run;
  };
  let fetched = false;
  const fetchMain = () => {
    if (fetched) return;
    git(['init', '-q', '--bare', dir]);
    git(['--git-dir', dir, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', url, '+refs/heads/main:refs/remotes/origin/main']);
    fetched = true;
  };
  return {
    onMain(sha) {
      if (!PATTERNS.sha.test(sha)) return false;
      fetchMain();
      if (git(['--git-dir', dir, 'cat-file', '-e', `${sha}^{commit}`], { check: false }).status !== 0) return false;
      const ancestor = git(['--git-dir', dir, 'merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main'], { check: false });
      if (ancestor.status === 0) return true;
      if (ancestor.status === 1) return false;
      throw new Error('git merge-base failed');
    },
    headOf(branch) {
      const ref = `refs/heads/${branch}`;
      if (typeof branch !== 'string' || !branch || git(['check-ref-format', ref], { check: false }).status !== 0) return null;
      const lines = git(['ls-remote', url, ref]).stdout.split('\n').filter(Boolean).map(l => l.split('\t'));
      const match = lines.filter(([, name]) => name === ref);
      return match.length === 1 && PATTERNS.sha.test(match[0][0]) ? match[0][0] : null;
    },
    cleanup() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

const sameRepoHead = pull => pull?.head?.repo?.full_name === REPO;

// The open same-repository PR whose head is `sha`, confirmed by the branch's current head, or null.
async function openPrWithHead(api, git, sha) {
  for (let page = 1; page <= MAX_OPEN_PR_PAGES; page++) {
    const { status, body } = await api(`/repos/${REPO}/pulls?state=open&per_page=100&page=${page}`);
    if (status !== 200 || !Array.isArray(body)) throw new Error('Unexpected open PR list');
    for (const pull of body) {
      if (pull?.head?.sha === sha && sameRepoHead(pull) && Number.isInteger(pull.number) &&
          git.headOf(pull.head.ref) === sha) return pull.number;
    }
    if (body.length < 100) return null;
  }
  throw new Error('Too many open PRs to search');
}

export const pinProven = gate => gate.pin.onMain === true || Number.isInteger(gate.pin.pr);

// Whether the reject job posts this decision: a rejection code from a proven pin. Everything else that isn't accepted
// (pin_not_allowed, gate_error) is silent and fails the gate job.
export const postsRejection = gate => !gate.ok && REJECTION_CODES.includes(gate.code) && pinProven(gate);

export function commentTarget(pull, trackingIssue) {
  if (pull && Number.isInteger(pull.number)) return { kind: 'pr', number: pull.number };
  if (Number.isInteger(trackingIssue) && trackingIssue > 0) return { kind: 'issue', number: trackingIssue };
  return { kind: 'none', number: null };
}

export function readTrackingIssue(kitRoot) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(kitRoot, 'eval-run.json'), 'utf8')).trackingIssue;
    return Number.isInteger(value) && value > 0 ? value : null;
  } catch { return null; }
}

// Checks run in a fixed order (pin, inputs, sha, baseline); the first failure is the code. The pin comes first: only a
// proven pin's decision is posted (REJECTION_CODES), and a rejected pin's run gets no secret, write token or holdout
// access at all. Errors from the API or Git propagate: the caller turns them into gate_error.
export async function decide({ env, api, git, trackingIssue = null }) {
  const { inputs, valid, prValid } = parseInputs(env);
  const pinSha = env.EVAL_PIN_SHA ?? '';
  const gate = { schema: SCHEMAS.gate, ok: false, code: 'invalid_input', inputs,
    sha: { onMain: null, pr: null }, pin: { sha: PATTERNS.sha.test(pinSha) ? pinSha : null, onMain: null, pr: null },
    keys: [], comment: commentTarget(null, trackingIssue) };
  const finish = code => {
    gate.code = code;
    gate.ok = code === 'accepted';
    gate.keys = matrixFor(inputs, gate.ok).include.map(entry => entry.key);
    return { gate, matrix: matrixFor(inputs, gate.ok) };
  };
  if (env.EVAL_WORKFLOW_REPOSITORY !== REPO || gate.pin.sha === null) return finish('pin_not_allowed');
  gate.pin.onMain = git.onMain(gate.pin.sha);
  if (!gate.pin.onMain) {
    gate.pin.pr = await openPrWithHead(api, git, gate.pin.sha);
    if (gate.pin.pr === null) return finish('pin_not_allowed');
  }

  // The comment goes to the PR named in `pr` whenever it exists in ncksol/ai_tools, even when the run is refused.
  const pull = prValid && inputs.pr !== null ? (await api(`/repos/${REPO}/pulls/${inputs.pr}`)).body : null;
  if (pull && pull.number !== inputs.pr) throw new Error('Unexpected PR response');
  gate.comment = commentTarget(pull, trackingIssue);

  if (!valid) return finish('invalid_input');

  // With `pr`, the PR rules apply even to a commit on main, so a result is never posted on a PR whose head it isn't.
  gate.sha.onMain = git.onMain(inputs.sha);
  if (inputs.pr === null) {
    if (!gate.sha.onMain) return finish('sha_not_allowed');
  } else {
    if (!pull || pull.state !== 'open' || !sameRepoHead(pull)) return finish('sha_not_allowed');
    if (pull.head.sha !== inputs.sha || git.headOf(pull.head.ref) !== inputs.sha) return finish('head_mismatch');
    gate.sha.pr = inputs.pr;
  }

  if (inputs.baseline && (inputs.mode !== 'trials' || inputs.pr !== null || !gate.sha.onMain || !gate.pin.onMain)) {
    return finish('baseline_not_allowed');
  }
  return finish('accepted');
}
