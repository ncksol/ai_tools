import fs from 'node:fs';
import path from 'node:path';
import { staleRecords } from '../lib/run-attempts.mjs';
import { parseFlags } from '../lib/run-facts.mjs';

// eval-run report job, before `report.mjs build`: remove the downloaded record folders that an attempt's start marker
// makes stale (lib/run-attempts.mjs). EVAL_RUN_ID is this run; a missing folder holds no names.
//   node prune-records.mjs --records DIR --started DIR
const { records, started } = parseFlags(process.argv.slice(2), ['records', 'started']);
const runId = process.env.EVAL_RUN_ID;
if (!/^[1-9][0-9]{0,19}$/.test(runId ?? '')) throw new Error('EVAL_RUN_ID is not a run id');
const names = dir => { try { return fs.readdirSync(dir); } catch (error) { if (error.code === 'ENOENT') return []; throw error; } };
const stale = staleRecords({ recordNames: names(records), startedNames: names(started), runId });
for (const name of stale) {
  fs.rmSync(path.join(records, name), { recursive: true, force: true });
  console.log(`Removed ${name}: a later attempt started its key`);
}
console.log(`${stale.length} stale record(s) removed`);
