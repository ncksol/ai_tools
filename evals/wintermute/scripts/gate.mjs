import fs from 'node:fs';
import { ROOT } from '../lib/tasks.mjs';
import { commentTarget, createApi, createGit, decide, matrixFor, parseInputs, postsRejection, readTrackingIssue }
  from '../lib/gate.mjs';
import { SCHEMAS } from '../lib/eval-run-codes.mjs';

// eval-run's gate job: node scripts/gate.mjs, with the inputs in EVAL_INPUT_* (README, "eval-run"). It writes the job
// outputs ok, code, reject, matrix and gate. It exits 0 when the run job (ok) or the reject job (reject) takes over,
// and 1 for pin_not_allowed and gate_error, which end the run here with the code in the job summary only.
const env = process.env;
const trackingIssue = readTrackingIssue(ROOT);
const git = createGit();
let result;
try {
  result = await decide({ env, api: createApi({ token: env.GH_TOKEN }), git, trackingIssue });
} catch {
  // Never print the error: it can hold API or Git text. The code says what happened.
  const { inputs } = parseInputs(env);
  result = { gate: { schema: SCHEMAS.gate, ok: false, code: 'gate_error', inputs, sha: { onMain: null, pr: null },
    pin: { sha: null, onMain: null, pr: null }, keys: [], comment: commentTarget(null, trackingIssue) },
  matrix: matrixFor(inputs, false) };
} finally { git.cleanup(); }

const { gate, matrix } = result;
const reject = postsRejection(gate);
const lines = [`ok=${gate.ok}`, `code=${gate.code}`, `reject=${reject}`, `matrix=${JSON.stringify(matrix)}`,
  `gate=${JSON.stringify(gate)}`];
if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, lines.join('\n') + '\n');
else console.log(lines.join('\n'));
console.log(`Gate: ${gate.code}`);
if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### eval-run gate: \`${gate.code}\`\n`);
if (!gate.ok && !reject) process.exitCode = 1;
