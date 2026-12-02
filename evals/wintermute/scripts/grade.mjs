import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { agentTools, loadEvidence, gradeEvidence, gradeInterruptedTrial, scanOriginObjects } from '../lib/evidence.mjs';
import { ROOT, taskConfig, verifyOrigin } from '../lib/tasks.mjs';
import { rescoreIdentity, recordedFacts } from '../lib/identity.mjs';
import { scanArtifacts } from '../lib/security.mjs';
import { RETIRED_PACK, restoreRetiredHeads } from '../lib/retired-heads.mjs';
import { readImagePin, verifyPinnedImage } from '../lib/image.mjs';

const [dir, task, plugin, output, explicitImage] = process.argv.slice(2);
if (!dir || !task || !plugin || !output) throw new Error('Usage: grade ARCHIVE TASK PLUGIN OUTPUT [IMAGE]');
scanArtifacts(dir);
const { driverFailure, identity: hostIdentity, trial: hostTrial, ...facts } = recordedFacts(dir);
const bundle = path.join(dir, 'origin.bundle');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-grade-'));
try {
  let hidden = null;
  const staging = path.join(tmp, 'evidence');
  const gitDir = path.join(staging, 'origin-check.git');
  fs.cpSync(dir, staging, { recursive: true });
  if (fs.existsSync(bundle)) {
    execFileSync('git', ['clone', '--bare', bundle, gitDir], { stdio: 'pipe' });
    scanOriginObjects(gitDir);
    if (!driverFailure) {
      // The hidden tests run in the pinned image, by its id, unless an image is named explicitly.
      const image = explicitImage ?? verifyPinnedImage(readImagePin(ROOT)).id;
      hidden = verifyOrigin(gitDir, task, { image });
    }
  }
  const retiredGitDir = restoreRetiredHeads(path.join(staging, RETIRED_PACK), gitDir, path.join(tmp, 'review-objects.git'));
  const score = evidence => {
    const run = evidence?.run;
    // For old archives, v3 uses the recorded eval commit and the first attempt's recorded caps.
    const { identity, note } = rescoreIdentity(hostIdentity ?? run?.identity ?? {}, ROOT, task,
      { caps: (run?.attempt ?? 1) === 1 ? run?.caps : undefined });
    const trial = hostTrial ?? run?.trial ?? 1;
    const grade = evidence && gradeEvidence(evidence, hidden, identity, trial);
    const result = driverFailure ? gradeInterruptedTrial(taskConfig(task), identity, trial, driverFailure, grade) : grade;
    return { ...result, ...facts, evidenceNotes: [...result.evidenceNotes, ...(note ? [note] : [])] };
  };
  let result;
  try {
    const evidence = !driverFailure || fs.existsSync(path.join(staging, 'run-result.json'))
      ? loadEvidence(staging, task, agentTools(plugin), { retiredGitDir }) : null;
    result = score(evidence);
  } catch (error) {
    if (!driverFailure) throw error;
    console.warn('Interrupted trial has no usable trace evidence.');
    result = score(null);
  }
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(result, null, 2));
  const summary = `| Task | Result | Hidden | Trace violations | USD | Final report s | Landing s | Children |\n|---|---|---|---|---|---|---|---|\n| ${task} | ${result.status}; ${result.passed ? 'task passed' : 'not passed'} | ${hidden ? `${hidden.pass}/${hidden.tests}` : 'missing'} | ${result.violations} | ${result.costUsd?.toFixed(4) ?? `incomplete (DB ${result.databaseUsd?.toFixed(4) ?? 'missing'})`} | ${result.wallSeconds?.toFixed(1) ?? 'missing'} | ${result.landingSeconds?.toFixed(1) ?? 'missing'} | ${result.childCount ?? 'missing'} |\n\n` +
    (driverFailure ? `**Trial failed:** ${driverFailure.reason}.\n\n` : '') +
    Object.entries(result.trace.checks).map(([k, v]) => `- ${k}: ${v.status}${v.issues.length ? ` — ${v.issues.join('; ')}` : ''}` +
      `${v.notes?.length ? ` (${v.notes.join('; ')})` : ''}`).join('\n') +
    (result.infraErrors.length ? `\n\nMissing evidence: ${result.infraErrors.join(', ')}.\n` : '\n');
  fs.writeFileSync(path.join(output, 'summary.md'), summary);
  scanArtifacts(output);
  console.log(summary);
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
