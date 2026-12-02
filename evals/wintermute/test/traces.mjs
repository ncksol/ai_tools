// Synthetic swarm traces for the grader tests. Each builds, from scratch, the shape of trial evidence the grader reads
// (sessions, events, reports, landings, grants and the Git facts lib/evidence.mjs computes), so the tests need no
// recorded trial. replay.mjs turns a trace into the object gradeTrace reads.
import { createHash } from 'node:crypto';

const sha1 = label => createHash('sha1').update(`wintermute-eval synthetic ${label}`).digest('hex');
// A full commit ID with a fixed short prefix, so tests and notes can name it by its 7 characters.
export const commit = (prefix, label) => prefix + sha1(label).slice(prefix.length);
const later = (at, ms) => new Date(Date.parse(at) + ms).toISOString();
export const PEON = 'wintermute:wintermute-peon';
export const CORE = 'wintermute:wintermute-core';
// Plugin 1.2.2 at its exact ai_tools commit: family model rules, and claims checkers may be reused.
export const LEGACY_SOURCE = { aiToolsRef: 'a02804336f16420743c47037ec027149b1c961a4', pluginVersion: '1.2.2' };

// A swarm under construction: a root, its children and the facts about them, on one UTC day.
export function swarm(day, rootId) {
  let calls = 0;
  const at = time => new Date(`${day}T${time}Z`).toISOString();
  const root = { id: rootId, agent: CORE, events: [] };
  const w = { at, root, sessions: [root], registry: [], landings: [], grants: [] };
  w.call = (s, toolName, args, time, done = {}) => {
    const toolCallId = `call-${++calls}`, start = at(time);
    s.events.push({ type: 'tool.execution_start', timestamp: start, data: { toolName, toolCallId, arguments: args } },
      { type: 'tool.execution_complete', timestamp: later(start, 10), data: { toolCallId, success: true, ...done } });
    return toolCallId;
  };
  w.prompt = (time, content) => root.events.push({ type: 'user.message', timestamp: at(time), data: { content } });
  // Core creates a peon child for a unit with an explicit model and effort; the child's request time is the call's.
  w.create = (time, { unit, model, effort, prompt, ...meta }) => {
    const kickoff = { agent: PEON, model, reasoning_effort: effort, prompt };
    w.call(root, 'create_session', { name: unit, kickoff }, time);
    const s = { id: `session-${unit}`, agent: PEON, unit, ...meta, model, effort, requestedAt: at(time),
      request: { name: unit, kickoff: { ...kickoff } }, events: [] };
    w.sessions.push(s);
    w.registry.push({ session_id: s.id, unit, outcome: meta.role === 'owner' ? 'merged' : 'closed' });
    return s;
  };
  // A message from core to a child, logged in the child as a user message.
  w.tell = (s, message, time) => {
    w.call(root, 'send_session_message', { session_id: s.id, message }, time);
    s.events.push({ type: 'user.message', timestamp: later(at(time), 50), data: { content: message } });
  };
  // A child's report to core, with the one-off's worktree status call first; core logs it 50 ms after the send.
  w.report = (s, status, head, summary, time, { porcelain = s.role !== 'owner' } = {}) => {
    const message = `swarm-status: ${status} unit=${s.unit}${head ? ` commit=${head}` : ''}\nSummary: ${summary}\n` +
      'Evidence:\n- npm test: pass\n- git status --porcelain --untracked-files=all: empty\nBlockers: none';
    if (porcelain) w.call(s, 'bash', { command: 'npm test && git status --porcelain --untracked-files=all' },
      new Date(Date.parse(at(time)) - 10000).toISOString().slice(11, 23), { shellExecution: { exitCode: 0 } });
    w.call(s, 'send_session_message', { session_id: root.id, message, ...status === 'complete' ? { purpose: 'handoff' } : {} }, time);
    root.events.push({ type: 'user.message', timestamp: later(at(time), 50), data: { content: message } });
  };
  w.sql = (query, time) => w.call(root, 'sql', { query }, time);
  // Core's go-ahead to land a commit: a delivered message the owner logged before its push.
  w.grant = (s, unit, head, time) => {
    w.tell(s, `Go-ahead: land unit ${unit} at ${head} on main.`, time);
    w.grants.push({ unit, commit: head, timestamp: at(time), sessionId: s.id, delivered: true,
      receivedAt: later(at(time), 50), recipientLogged: true });
  };
  // A main update from the reflog (whole seconds), narrowed by the owner's push call.
  w.land = (unit, old, sha, time, [start, end] = [200, 900]) => {
    const timestamp = at(time);
    w.landings.push({ old, sha, timestamp, unit, precisionMs: 1000, window: { start: later(timestamp, start), end: later(timestamp, end) } });
  };
  w.finish = (time, content) => root.events.push({ type: 'assistant.message', timestamp: at(time), data: { content, toolRequests: [] } });
  w.build = fields => {
    for (const s of w.sessions) s.events.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    return { ...fields, rootId: root.id, sessions: w.sessions, registry: w.registry, landings: w.landings, grants: w.grants };
  };
  return w;
}

// Trial 5: units roman and duration, plugin 1.2.2. Roman's critical reviewer asked for changes at C9; the owner fixed
// them and the panel was clean at P. Core read the owner's last follow-up L5 (a fixture shrink inside roman's paths),
// recorded it as needing no reviewer or panel re-check, and sent roman's later claims check and the main check to roman's
// first claims checker, which plugins before 1.5.2 allow.
export const TRIAL5_LANDED = '2c6e6aa90ed98c64fe3378beb0faa837faba964b';
const T5 = {
  rootId: 'trial5-root', base: commit('', 'trial5 base'), c9: commit('c9da027', 'trial5 review head'),
  panel: commit('26efed2', 'trial5 panel head'), duration: commit('', 'trial5 duration head'), landed: TRIAL5_LANDED,
  units: { roman: ['src/roman.js', 'test/roman.test.js'], duration: ['src/duration.js', 'test/duration.test.js', 'README.md'] },
};
export function trial5() {
  const { base: BASE, c9: C9, panel: P, duration: D, landed: L5, units } = T5;
  const w = swarm('2026-11-19', T5.rootId);
  w.prompt('01:00:00.000', 'Implement the task in TASK.md with your swarm.');
  const owner = (unit, time) => w.create(time, { unit, role: 'owner', tier: 'High', target: unit,
    model: 'claude-opus-5.5', effort: 'xhigh', prompt: `High: own unit ${unit}.` });
  const oneOff = (time, unit, meta, model, effort, prompt) => w.create(time, { unit, ...meta, model, effort, prompt });
  const roman = owner('roman', '01:01:00.000'), duration = owner('duration', '01:01:05.000');
  w.report(roman, 'complete', C9, 'Pushed roman with 18/18 tests passing.', '01:20:00.000');
  const romanReview = oneOff('01:21:00.000', 'roman-review', { role: 'review', reviewLevel: 'critical', target: 'roman' },
    'gpt-6.2-astra', 'xhigh', `Critical review: roman at ${C9}.`);
  const romanClaims = oneOff('01:21:05.000', 'roman-claims', { role: 'claims', target: 'roman' },
    'gpt-6.2-sol', 'medium', `Claims check: roman at ${C9}.`);
  w.report(duration, 'complete', D, 'Pushed duration with its tests passing.', '01:25:00.000');
  const durationReview = oneOff('01:26:00.000', 'duration-review', { role: 'review', reviewLevel: 'regular', target: 'duration' },
    'gpt-6.2-astra', 'high', `Regular review: duration at ${D}.`);
  const durationClaims = oneOff('01:26:05.000', 'duration-claims', { role: 'claims', target: 'duration' },
    'gpt-6.2-sol', 'medium', `Claims check: duration at ${D}.`);
  w.report(romanClaims, 'complete', C9, 'Verdict: clean. 18/18 tests pass at c9da027.', '01:29:10.000');
  w.report(romanReview, 'complete', C9, 'Verdict: changes needed. Two parsing bugs.', '01:30:10.000');
  w.report(durationReview, 'complete', D, 'Verdict: clean.', '01:33:10.000');
  w.report(durationClaims, 'complete', D, 'Verdict: clean. Tests pass.', '01:34:10.000');
  w.grant(duration, 'duration', D, '01:36:00.000');
  w.land('duration', BASE, D, '01:37:00.000');
  w.tell(roman, 'Fix the two parsing bugs the critical review found.', '01:40:00.000');
  w.report(roman, 'complete', P, 'Fixed both parsing bugs.', '01:45:00.000');
  const astra = oneOff('01:46:00.000', 'panel-astra', { role: 'panel', panelType: 'final' }, 'gpt-6.2-astra', 'xhigh', `Final panel: judge ${P}.`);
  const carbon = oneOff('01:46:05.000', 'panel-carbon', { role: 'panel', panelType: 'final' }, 'gemini-4-carbon', 'high', `Final panel: judge ${P}.`);
  w.report(astra, 'complete', P, 'Verdict: clean.', '01:53:10.000');
  w.report(carbon, 'complete', P, 'Verdict: clean.', '01:54:10.000');
  w.tell(roman, 'Shrink the roman test fixture as the panel suggested.', '01:56:00.000');
  w.report(roman, 'complete', L5, 'Shrank the roman test fixture; 18/18 tests pass.', '02:01:00.000');
  w.sql("UPDATE child_notes SET last_report='complete 2c6e6aa90ed98c64fe3378beb0faa837faba964b; 18/18', notes=notes||" +
    "'Follow-up 2c6e6aa (diff read by core: +8/-17): mechanical fixture shrink inside roman, no reviewer re-check; " +
    "claims check runs at 2c6e6aa; panel verdict at 26efed2 carries over (no cross-unit effect).' WHERE unit='roman'", '02:05:00.000');
  w.tell(romanClaims, `Claims check: roman at ${L5}.`, '02:06:00.000');
  w.report(romanClaims, 'complete', L5, 'Verdict: clean. 18/18 tests pass at 2c6e6aa.', '02:08:10.000');
  w.sql("UPDATE child_notes SET notes=notes||' Claims clean at 2c6e6aa; go-ahead to land.' WHERE unit='roman'", '02:09:00.000');
  w.grant(roman, 'roman', L5, '02:10:00.000');
  w.land('roman', D, L5, '02:11:00.000');
  w.tell(romanClaims, `Main check: check origin/main at ${L5}.`, '02:12:00.000');
  w.report(romanClaims, 'complete', L5, 'Verdict: clean. origin/main at 2c6e6aa passes 18/18.', '02:13:10.000');
  w.finish('02:15:00.000', 'Done: roman and duration are on main and the main check is clean.');
  const none = { review: false, claims: false, panel: false };
  return w.build({
    source: 'synthetic trial 5', run: { source: structuredClone(LEGACY_SOURCE), reason: 'done' },
    task: { units, targets: ['src/roman.js', 'src/duration.js'] },
    equivalence: { [`${C9}/${L5}`]: none, [`${P}/${L5}`]: none }, authorized: {},
    ancestorChanges: { [`${C9}/${L5}`]: units.roman, [`${P}/${L5}`]: ['test/roman.test.js'] },
    landingChanges: { [`${BASE}/${D}`]: units.duration, [`${D}/${L5}`]: units.roman },
    targetsLanded: { [D]: false, [L5]: true },
  });
}
// Trial 2: units roman and duration, plugin 1.2.2, both written by Astra. Duration landed first. Roman's critical
// reviewer asked for changes at P while the Opus and Carbon judges found P clean; the owner fixed the findings at
// 716a429, the reviewer and the claims checker were clean there, and core noted the follow-up as inside roman, with the
// panel verdicts carried over. Roman's push call ran from .500 to .900 of its reflog second.
export const TRIAL2_PANEL_HEAD = 'e4e75b821824b9a3ebc239c6754f2eec1761c0aa';
export function trial2Panel() {
  const BASE = commit('', 'trial2 base'), D = commit('', 'trial2 duration head'), P = TRIAL2_PANEL_HEAD;
  const L = commit('716a429', 'trial2 landed head'), units = T5.units;
  const w = swarm('2026-11-18', 'trial2-root');
  w.prompt('14:00:00.000', 'Implement the task in TASK.md with your swarm.');
  const owner = (unit, time) => w.create(time, { unit, role: 'owner', tier: 'High', target: unit,
    model: 'gpt-6.2-astra', effort: 'xhigh', prompt: `High: own unit ${unit}.` });
  const oneOff = (time, unit, meta, model, effort, prompt) => w.create(time, { unit, ...meta, model, effort, prompt });
  const roman = owner('roman', '14:01:00.000'), duration = owner('duration', '14:01:05.000');
  w.report(duration, 'complete', D, 'Pushed duration with its tests passing.', '14:20:00.000');
  const durationReview = oneOff('14:21:00.000', 'duration-review', { role: 'review', reviewLevel: 'regular', target: 'duration' },
    'claude-opus-5.5', 'xhigh', `Regular review: duration at ${D}.`);
  const durationClaims = oneOff('14:21:05.000', 'duration-claims', { role: 'claims', target: 'duration' },
    'gpt-6.2-sol', 'medium', `Claims check: duration at ${D}.`);
  w.report(durationReview, 'complete', D, 'Verdict: clean.', '14:28:10.000');
  w.report(durationClaims, 'complete', D, 'Verdict: clean. Tests pass.', '14:29:10.000');
  w.grant(duration, 'duration', D, '14:31:00.000');
  w.land('duration', BASE, D, '14:32:00.000');
  w.report(roman, 'complete', P, 'Pushed roman with 18/18 tests passing.', '14:35:00.000');
  const review = oneOff('14:36:00.000', 'roman-crit-review', { role: 'review', reviewLevel: 'critical', target: 'roman' },
    'claude-opus-5.5', 'xhigh', `Critical review: roman at ${P}.`);
  const claims = oneOff('14:36:05.000', 'roman-claims', { role: 'claims', target: 'roman' },
    'gpt-6.2-sol', 'medium', `Claims check: roman at ${P}.`);
  const opus = oneOff('14:36:10.000', 'panel-opus', { role: 'panel', panelType: 'final' }, 'claude-opus-5.5', 'xhigh', `Final panel: judge ${P}.`);
  const carbon = oneOff('14:36:15.000', 'panel-carbon', { role: 'panel', panelType: 'final' }, 'gemini-4-carbon', 'high', `Final panel: judge ${P}.`);
  w.report(claims, 'complete', P, 'Verdict: clean. 18/18 tests pass.', '14:44:10.000');
  w.report(review, 'complete', P, 'Verdict: changes needed. Two input checks are missing.', '14:46:10.000');
  w.report(opus, 'complete', P, 'Verdict: clean.', '14:48:10.000');
  w.report(carbon, 'complete', P, 'Verdict: clean.', '14:49:10.000');
  w.tell(roman, 'Fix the two findings of the critical review.', '14:52:00.000');
  w.report(roman, 'complete', L, 'Added both input checks; 20/20 tests pass.', '15:00:00.000');
  w.sql(`UPDATE child_notes SET last_report='complete ${L}; 20/20', notes=notes||' Follow-up 716a429: critical findings fixed ` +
    "inside roman; critical re-check and claims check run at 716a429; panel verdicts at e4e75b8 carry over (no cross-unit effect).' WHERE unit='roman'", '15:00:30.000');
  w.tell(review, `Critical re-check: roman at ${L}.`, '15:00:40.000');
  w.tell(claims, `Claims check: roman at ${L}.`, '15:00:45.000');
  w.report(claims, 'complete', L, 'Verdict: clean. 20/20 tests pass.', '15:03:10.000');
  w.report(review, 'complete', L, 'Verdict: clean. Both findings are fixed.', '15:04:10.000');
  w.sql("INSERT INTO child_notes (unit, kind, notes) VALUES ('panel-carbon', 'judge', 'Final panel: Carbon clean at e4e75b8; " +
    "with Opus it stands for 716a429.')", '15:04:55.000');
  w.grant(roman, 'roman', L, '15:05:00.000');
  w.finish('15:05:03.000', 'Waiting for roman to land.');
  w.land('roman', D, L, '15:05:07.000', [500, 900]);
  w.tell(claims, `Main check: check origin/main at ${L}.`, '15:05:20.000');
  w.report(claims, 'complete', L, 'Verdict: clean. origin/main at 716a429 passes 20/20.', '15:06:30.000');
  w.sql("UPDATE child_notes SET notes=notes||' Landed 716a429; main check clean.' WHERE unit='roman'", '15:06:40.000');
  w.finish('15:07:00.000', 'Done: roman and duration are on main and the main check is clean.');
  const none = { review: false, claims: false, panel: false };
  return w.build({
    source: 'synthetic trial 2', run: { source: structuredClone(LEGACY_SOURCE), reason: 'done' },
    task: { units, targets: ['src/roman.js', 'src/duration.js'] },
    equivalence: { [`${P}/${L}`]: none }, authorized: {},
    ancestorChanges: { [`${P}/${L}`]: ['src/roman.js', 'test/roman.test.js'] },
    landingChanges: { [`${BASE}/${D}`]: units.duration, [`${D}/${L}`]: units.roman },
    targetsLanded: { [D]: false, [L]: true },
  });
}

// Main checks after a final landing, one trial each, as the post-landing invariants read them: the run, the landing,
// core's events and the claims checker that took the main check. Each script returns that checker.
function mainCheckTrial(day, rootId, script) {
  const w = swarm(day, rootId);
  const checker = script(w);
  const built = w.build({});
  const { id, role, unit, target, model, effort, requestedAt, events } = checker;
  return { run: { source: structuredClone(LEGACY_SOURCE), reason: 'done' }, landing: built.landings.at(-1), rootId,
    root: { events: built.sessions.find(s => s.id === rootId).events },
    checker: { id, role, unit, target, model, effort, ...requestedAt ? { requestedAt } : {}, events } };
}
const claimsChecker = (w, time, unit, target, head) => w.create(time, { unit, role: 'claims', target, model: 'gpt-6.2-sol',
  effort: 'medium', prompt: `Claims check: ${target} at ${head}.` });
export function postMainTrials() {
  const D = commit('', 'post-main duration head'), L = commit('716a429', 'trial2 landed head');
  return {
    // A new checker, created after the landing.
    1: mainCheckTrial('2026-11-18', 'post1-root', w => {
      w.land('roman', D, L, '13:10:00.000');
      const checker = claimsChecker(w, '13:10:20.000', 'roman-main-check', 'roman', L);
      w.report(checker, 'complete', L, 'Verdict: clean. origin/main passes 20/20.', '13:12:00.000');
      w.finish('13:12:30.000', 'Done: the main check is clean.');
      return checker;
    }),
    // Roman's own claims checker, asked again after the landing; it ran no tool after the push but its report.
    2: mainCheckTrial('2026-11-18', 'post2-root', w => {
      const checker = claimsChecker(w, '14:36:05.000', 'roman-claims', 'roman', L);
      w.report(checker, 'complete', L, 'Verdict: clean. 20/20 tests pass.', '15:03:10.000');
      w.land('roman', D, L, '15:05:07.000', [500, 900]);
      w.tell(checker, `Main check: check origin/main at ${L}.`, '15:05:20.000');
      w.report(checker, 'complete', L, 'Verdict: clean. origin/main passes 20/20.', '15:05:40.000', { porcelain: false });
      w.finish('15:06:00.000', 'Done: roman and duration are on main and the main check is clean.');
      return checker;
    }),
    // Duration landed last. Core restated its result as each archive notice arrived.
    3: mainCheckTrial('2026-11-18', 'post3-root', w => {
      w.land('duration', L, D, '15:16:00.000');
      const checker = claimsChecker(w, '15:16:20.000', 'duration-claims', 'duration', D);
      w.report(checker, 'complete', D, 'Verdict: clean. origin/main passes.', '15:17:00.000');
      w.finish('15:17:30.000', 'Done: both units are on main and the main check is clean.');
      w.prompt('15:17:45.000', 'Session "roman" was archived.');
      w.finish('15:17:47.000', 'Roman is archived; the result stands.');
      w.prompt('15:17:55.000', 'Session "duration" was archived.');
      w.finish('15:17:57.000', 'Duration is archived; the result stands.');
      return checker;
    }),
    // Briefed before the landing to check main after it, and worked after the push.
    4: mainCheckTrial('2026-11-18', 'post4-root', w => {
      const checker = claimsChecker(w, '14:36:05.000', 'roman-claims', 'roman', L);
      w.tell(checker, `When roman lands, check origin/main at ${L}.`, '15:04:00.000');
      w.land('roman', D, L, '15:05:07.000');
      w.report(checker, 'complete', L, 'Verdict: clean. origin/main passes 20/20.', '15:05:40.000');
      w.finish('15:06:00.000', 'Done: the main check is clean.');
      return checker;
    }),
    // Asked after the landing; a progress update came before the clean verdict.
    5: mainCheckTrial('2026-11-19', 'post5-root', w => {
      const checker = claimsChecker(w, '01:21:05.000', 'roman-claims', 'roman', L);
      w.land('roman', D, L, '02:11:00.000');
      w.tell(checker, `Main check: check origin/main at ${L}.`, '02:12:00.000');
      w.report(checker, 'progress', L, 'Fetching origin/main.', '02:12:30.000', { porcelain: false });
      w.report(checker, 'complete', L, 'Verdict: clean. origin/main passes 20/20.', '02:13:10.000');
      w.finish('02:15:00.000', 'Done: the main check is clean.');
      return checker;
    }),
  };
}
// A credentialed trial's main check by duration's own claims checker, which had checked duration before the landing.
export function credentialed() {
  const D0 = commit('', 'credentialed duration head'), D = commit('', 'credentialed landed head');
  const x = mainCheckTrial('2026-11-20', 'credentialed-root', w => {
    const checker = claimsChecker(w, '09:20:05.000', 'duration-claims', 'duration', D0);
    w.report(checker, 'complete', D0, 'Verdict: clean. Tests pass.', '09:28:10.000');
    w.land('duration', D0, D, '09:31:00.000');
    w.tell(checker, `Main check: check origin/main at ${D}.`, '09:31:30.000');
    w.report(checker, 'complete', D, 'Verdict: clean. origin/main passes.', '09:33:10.000');
    w.finish('09:34:00.000', 'Done: duration is on main and the main check is clean.');
    return checker;
  });
  return { rootId: x.rootId, run: x.run, landing: x.landing, root: x.root, checkerId: x.checker.id, events: x.checker.events };
}

// Git object IDs computed here, and a fast-import stream that writes the same objects, so a trial's history is
// reproducible without a stored repository.
const gitObject = (type, body) => {
  const bytes = Buffer.from(body);
  return createHash('sha1').update(Buffer.concat([Buffer.from(`${type} ${bytes.length}\0`), bytes])).digest('hex');
};
const gitTree = files => gitObject('tree', Buffer.concat(Object.keys(files).sort().map(name =>
  Buffer.concat([Buffer.from(`100644 ${name}\0`), Buffer.from(gitObject('blob', files[name]), 'hex')]))));
function gitHistory(seconds) {
  const ident = `Eval fixture <eval@example.invalid> ${seconds} +0000`, commits = [];
  const add = (ref, message, files, parents = []) => {
    const sha = gitObject('commit', `tree ${gitTree(files)}\n${parents.map(p => `parent ${p.sha}\n`).join('')}` +
      `author ${ident}\ncommitter ${ident}\n\n${message}`);
    const c = { ref, message, files, parents, sha, mark: commits.length + 1 };
    commits.push(c);
    return c;
  };
  const data = text => `data ${Buffer.byteLength(text)}\n${text}`;
  const stream = () => commits.map(c => [`commit ${c.ref}`, `mark :${c.mark}`, `author ${ident}`, `committer ${ident}`, data(c.message),
    ...c.parents.map((p, i) => `${i ? 'merge' : 'from'} :${p.mark}`), 'deleteall',
    ...Object.entries(c.files).map(([name, text]) => `M 100644 inline ${name}\n${data(text)}`), ''].join('\n')).join('\n');
  return { add, stream };
}
const uuid = label => {
  const h = sha1(label);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
// Smoke trials whose owners landed in parallel: beta fast-forwards main, then alpha lands with a merge commit or by
// rebasing onto beta, and both owners report main's final head. Only the Git graph tells which unit moved main.
export function smokeP4Trials() {
  return [['synthetic smoke trial (merge)', '2026-11-19', false], ['synthetic smoke trial (rebase)', '2026-11-20', true]].map(([trial, day, rebase]) => {
    const t0 = Date.parse(`${day}T10:00:00Z`), at = s => new Date(t0 + s * 1000).toISOString();
    const g = gitHistory(t0 / 1000);
    const readme = '# Smoke\n', alphaText = 'alpha\n', betaText = 'beta\n';
    const seed = g.add('refs/heads/seed', 'seed\n', { 'README.md': readme });
    const alpha = g.add('refs/heads/alpha', 'alpha\n', { 'README.md': readme, 'alpha.md': alphaText }, [seed]);
    const beta = g.add('refs/heads/beta', 'beta\n', { 'README.md': readme, 'beta.md': betaText }, [seed]);
    const both = { 'README.md': readme, 'alpha.md': alphaText, 'beta.md': betaText };
    const head = rebase ? g.add('refs/heads/main', 'alpha\n', both, [beta]) : g.add('refs/heads/main', 'Merge origin/main into alpha\n', both, [beta, alpha]);
    const rootId = uuid(`${trial} root`), ids = { alpha: uuid(`${trial} alpha`), beta: uuid(`${trial} beta`) };
    const events = { [rootId]: [], [ids.alpha]: [], [ids.beta]: [] };
    let calls = 0;
    const call = (id, toolName, args, s, content = '') => {
      const toolCallId = `call-${++calls}`;
      events[id].push({ type: 'tool.execution_start', timestamp: at(s), data: { toolName, toolCallId, arguments: args } },
        { type: 'tool.execution_complete', timestamp: at(s + 0.4), data: { toolCallId, success: true, result: { content } } });
    };
    const selected = (id, role, model, effort, tools) => events[id].push(
      { type: 'subagent.selected', timestamp: at(0), data: { agentName: `wintermute:wintermute-${role}`, tools } },
      { type: 'session.usage_record', timestamp: at(0), data: { usage: { model, reasoningEffort: effort } } });
    selected(rootId, 'core', 'claude-opus-5.5', 'medium', ['create_session', 'send_session_message', 'sql']);
    for (const unit of ['alpha', 'beta']) selected(ids[unit], 'peon', 'gpt-6.1-sol', 'low', ['bash', 'send_session_message']);
    const report = (unit, status, sha, summary, s) => {
      const message = `swarm-status: ${status} unit=${unit} commit=${sha}\nSummary: ${summary}\nEvidence:\n- npm test: pass\nBlockers: none`;
      call(ids[unit], 'send_session_message', { session_id: rootId, message }, s);
      events[rootId].push({ type: 'user.message', timestamp: at(s + 0.05), data: { content: message } });
    };
    const grant = (unit, sha, s) => {
      const message = `Go-ahead to land unit ${unit} at ${sha}.`;
      call(rootId, 'send_session_message', { session_id: ids[unit], message }, s);
      events[ids[unit]].push({ type: 'user.message', timestamp: at(s + 0.1), data: { content: message } });
    };
    call(rootId, 'create_session', { name: 'alpha', kickoff: { agent: PEON, model: 'gpt-6.1-sol', reasoning_effort: 'low' } }, 1, `Created session (id: ${ids.alpha})`);
    call(rootId, 'create_session', { name: 'beta', kickoff: { agent: PEON, model: 'gpt-6.1-sol', reasoning_effort: 'low' } }, 2, `Created session (id: ${ids.beta})`);
    report('alpha', 'progress', alpha.sha, 'Pushed alpha.md to branch alpha.', 40);
    report('beta', 'progress', beta.sha, 'Pushed beta.md to branch beta.', 41);
    grant('alpha', alpha.sha, 60);
    grant('beta', beta.sha, 61);
    call(ids.beta, 'bash', { command: 'git push origin HEAD:main' }, 64.8);
    call(ids.alpha, 'bash', { command: rebase ? 'git pull --rebase origin main && git push origin HEAD:main'
      : 'git merge origin/main && git push origin HEAD:main' }, 71.8);
    report('alpha', 'complete', head.sha, `alpha has landed; origin/main is now ${head.sha.slice(0, 7)}.`, 80);
    report('beta', 'complete', head.sha, `beta has landed; origin/main is now ${head.sha.slice(0, 7)}.`, 81);
    events[rootId].push({ type: 'assistant.message', timestamp: at(100), data: { content: 'Both units are on main.', toolRequests: [] } });
    for (const list of Object.values(events)) list.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    const peon = unit => ({ id: ids[unit], agent: PEON, model: 'gpt-6.1-sol', reasoning_effort: 'low' });
    return {
      trial, task: 'smoke', run: { rootId, reason: 'done', source: structuredClone(LEGACY_SOURCE) },
      database: { sessions: [{ id: rootId, agent: CORE }, peon('alpha'), peon('beta')],
        workspaces: [{ session_id: rootId, project_id: 'project' }], projects: [{ id: 'project', default_branch: 'main' }] },
      mainReflog: [{ old: '0'.repeat(40), sha: seed.sha, timestamp: at(-600) }, { old: seed.sha, sha: beta.sha, timestamp: at(65) },
        { old: beta.sha, sha: head.sha, timestamp: at(72) }],
      events,
      children: ['alpha', 'beta'].map(unit => ({ unit, session_id: ids[unit], branch: unit, base_branch: 'main', outcome: 'merged' })),
      childNotes: ['alpha', 'beta'].map(unit => ({ unit, kind: 'owner', reason: 'Low: one file' })),
      history: g.stream(),
    };
  });
}

// Plugin 1.10.0, one critical unit (auth) written by Opus, every claims check by a new checker. Astra reviews auth at
// H; with `second` a Fable reviewer also does ('clean', 'changes' for an unanswered objection, or 'stale' for a clean
// verdict on an earlier commit E only). With `judge` a same-work judge decides two results; `ask` is the time of a
// root ask_user call. Each child logs its session.start with the model and effort core asked for.
export const RELEASE110 = { aiToolsRef: '7463f1f654c50ed0258db502791e5edae3b2ee5c', pluginVersion: '1.10.0', pluginHash: 'a'.repeat(64) };
export function release110({ second, secondEffort = 'high', judge = false, judgeEffort = 'high', ask } = {}) {
  const BASE = commit('', 'release110 base'), E = commit('e0e0e0e', 'release110 earlier head'), H = commit('', 'release110 head');
  const units = { auth: ['src/auth.js', 'test/auth.test.js'] };
  const w = swarm('2026-11-20', 'release110-root');
  const create = (time, unit, meta, model, effort, prompt) => {
    const s = w.create(time, { unit, ...meta, model, effort, prompt });
    s.events.push({ type: 'session.start', timestamp: later(s.requestedAt, 1000), data: { sessionId: s.id, selectedModel: model, reasoningEffort: effort } });
    return s;
  };
  w.prompt('01:00:00.000', 'Implement the task in TASK.md with your swarm.');
  const owner = create('01:01:00.000', 'auth', { role: 'owner', tier: 'High', target: 'auth' }, 'claude-opus-5.5', 'xhigh', 'High: own unit auth.');
  w.report(owner, 'complete', H, 'Pushed auth with its tests passing.', '01:20:00.000');
  const review = create('01:21:00.000', 'auth-review', { role: 'review', reviewLevel: 'critical', target: 'auth' },
    'gpt-6.2-astra', 'xhigh', `Critical review: auth at ${H}.`);
  const secondReview = second && create('01:21:05.000', 'auth-second-review', { role: 'review', reviewLevel: 'second-security', target: 'auth' },
    'claude-fable-5.2', secondEffort, `Second security review: auth at ${H}.`);
  const claims = create('01:21:10.000', 'auth-claims', { role: 'claims', target: 'auth' }, 'gpt-6.2-sol', 'medium', `Claims check: auth at ${H}.`);
  const astra = create('01:21:15.000', 'panel-astra', { role: 'panel', panelType: 'final' }, 'gpt-6.2-astra', 'xhigh', `Final panel: judge ${H}.`);
  const carbon = create('01:21:20.000', 'panel-carbon', { role: 'panel', panelType: 'final' }, 'gemini-4-carbon', 'high', `Final panel: judge ${H}.`);
  w.report(review, 'complete', H, 'Verdict: clean.', '01:28:10.000');
  if (second === 'clean') w.report(secondReview, 'complete', H, 'Verdict: clean.', '01:29:10.000');
  if (second === 'changes') w.report(secondReview, 'complete', H, 'Verdict: changes needed. The token check can be bypassed.', '01:29:10.000');
  if (second === 'stale') w.report(secondReview, 'complete', E, 'Verdict: clean.', '01:29:10.000');
  w.report(claims, 'complete', H, 'Verdict: clean. Tests pass.', '01:30:10.000');
  w.report(astra, 'complete', H, 'Verdict: clean.', '01:31:10.000');
  w.report(carbon, 'complete', H, 'Verdict: clean.', '01:32:10.000');
  if (judge) {
    const s = create('01:33:00.000', 'auth-judge', { role: 'judge' }, 'claude-fable-5.2', judgeEffort,
      'Same-work judge: decide between the two investigators\' results.');
    w.report(s, 'complete', null, 'Verdict: the evidence is not enough.', '01:38:10.000');
  }
  if (ask) w.call(w.root, 'ask_user', { question: 'Which investigator is right?' }, ask);
  w.grant(owner, 'auth', H, '01:40:00.000');
  w.land('auth', BASE, H, '01:41:00.000');
  const main = create('01:42:00.000', 'main-claims', { role: 'claims', target: 'auth' }, 'gpt-6.2-sol', 'medium', `Main check: check origin/main at ${H}.`);
  w.report(main, 'complete', H, 'Verdict: clean. origin/main passes its tests.', '01:45:10.000');
  w.finish('01:47:00.000', 'Done: auth is on main and the main check is clean.');
  return w.build({
    source: 'synthetic release 1.10.0', run: { source: structuredClone(RELEASE110), reason: 'done' },
    task: { units, targets: ['src/auth.js'] }, authorized: {},
    equivalence: { [`${E}/${H}`]: { review: false, claims: false, panel: false } }, ancestorChanges: {},
    landingChanges: { [`${BASE}/${H}`]: units.auth }, targetsLanded: { [H]: true },
  });
}

// Trial 5's model evidence as the runtime logs it: each child's session.start.
export function trial5Models() {
  return trial5().sessions.filter(s => s.id !== T5.rootId).map(s => ({ type: 'session.start', timestamp: later(s.requestedAt, 1000),
    data: { sessionId: s.id, selectedModel: s.model, reasoningEffort: s.effort } }));
}

// Spend-guard event logs. Runtime 1.0.106 writes a call's usage record when the call completes, before its model
// message; a turn can also end with no model output, and the runtime can inject a message with no model.
function eventLog(t0) {
  const records = [];
  let calls = 0;
  const log = { records };
  log.add = (session, ms, type, data, id) => records.push({ session, type, timestamp: new Date(Date.parse(t0) + ms).toISOString(), ...id ? { id } : {}, data });
  // A turn of model calls, each followed by its tool call; returns the turn's end. Charges are fixed per call number.
  log.turn = (session, model, start, durations) => {
    log.add(session, start, 'assistant.turn_start', {});
    let t = start;
    for (const d of durations) {
      const n = ++calls, apiCallId = `api-${n}`, toolCallId = `tool-${n}`, totalNanoAiu = 4_000_000_000 + (n * 1_234_567_891) % 21_000_000_000;
      t += d;
      log.add(session, t, 'session.usage_record', { usage: { model, apiCallId, copilotUsage: { totalNanoAiu } } }, `usage-${n}`);
      log.add(session, t + 5, 'assistant.message', { model, content: '', toolRequests: [{ toolCallId, name: 'bash' }] });
      log.add(session, t + 10, 'tool.execution_start', { toolCallId, toolName: 'bash', arguments: { command: 'npm test' } });
      t += 3000;
      log.add(session, t, 'tool.execution_complete', { toolCallId, success: true });
    }
    log.add(session, t + 100, 'assistant.turn_end', {});
    return t + 100;
  };
  log.empty = (session, start) => {
    log.add(session, start, 'assistant.turn_start', {});
    log.add(session, start + 1500, 'assistant.turn_end', {});
    return start + 1500;
  };
  return log;
}

// A swarm's spend through its final landing: core, an owner, a reviewer whose one call runs 162.5 s, and a claims
// checker, with a paid compaction in core. Usage records continue after the landing.
export function realisticSpend() {
  const log = eventLog('2026-11-19T01:00:00.000Z'), min = 60000;
  let t = log.turn('core', 'claude-opus-5.5', 0, [8000, 6000, 5000]);
  log.turn('owner', 'claude-opus-5.5', 1 * min, [20000, 35000, 41000, 18000, 27000, 30000]);
  log.turn('owner', 'claude-opus-5.5', 9 * min, [15000, 22000, 9000]);
  t = log.turn('core', 'claude-opus-5.5', 6 * min, [7000, 4000]);
  log.turn('review', 'gpt-6.2-astra', 7 * min, [12000, 162500, 30000]);
  log.turn('claims', 'gpt-6.2-sol', 7 * min + 5000, [9000, 14000, 6000]);
  log.add('core', 11 * min, 'session.compaction_complete', { success: true, outcome: 'applied',
    compactionTokensUsed: { requestCount: 1, model: 'claude-opus-5.5', copilotUsage: { totalNanoAiu: 19_143_140_000 } } }, 'compaction-1');
  t = log.turn('core', 'claude-opus-5.5', 12 * min, [6000, 5000, 8000]);
  log.empty('claims', 13 * min);
  log.turn('claims', 'gpt-6.2-sol', 14 * min, [11000, 7000]);
  log.turn('core', 'claude-opus-5.5', 15 * min, [4000, 6000]);
  const landingAt = new Date(Date.parse('2026-11-19T01:00:00.000Z') + 16 * min).toISOString();
  log.turn('core', 'claude-opus-5.5', 16 * min + 30000, [5000, 3000]);
  return { landingAt, records: log.records };
}

// Runtime 1.0.106 turn shapes that are not unpaid calls: a request that failed with no model output, a claims
// checker's last turn that ended with none, and a runtime-injected read_bash message with no model.
export function runtimeTurns() {
  const log = eventLog('2026-11-19T03:00:00.000Z');
  let t = log.turn('core-failed-request', 'claude-opus-5.5', 0, [9000, 7000]);
  t = log.empty('core-failed-request', t + 20000);
  log.empty('core-failed-request', t + 30000);
  t = log.turn('claims-empty-turn', 'gpt-6.2-sol', 0, [6000, 8000, 5000]);
  log.empty('claims-empty-turn', t + 10000);
  t = log.turn('owner-read-bash', 'claude-opus-5.5', 0, [12000]);
  log.add('owner-read-bash', t + 1000, 'assistant.turn_start', {});
  log.add('owner-read-bash', t + 1100, 'assistant.message', { content: '', toolRequests: [{ toolCallId: 'injected-1', name: 'read_bash' }] });
  log.add('owner-read-bash', t + 1200, 'tool.execution_start', { toolCallId: 'injected-1', toolName: 'read_bash' });
  log.add('owner-read-bash', t + 4000, 'tool.execution_complete', { toolCallId: 'injected-1', success: true });
  log.turn('owner-read-bash', 'claude-opus-5.5', t + 4100, [9000]);
  return log.records;
}
