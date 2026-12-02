import fs from 'node:fs';
import path from 'node:path';
import { ROOT, taskConfig } from '../lib/tasks.mjs';
import { stageTasks } from '../lib/stage.mjs';
import { parseFlags, requestedTasks, writeFact } from '../lib/run-facts.mjs';

// eval-run: stage the requested tasks into this kit and delete the holdout checkout (lib/stage.mjs).
const { kit, source, holdout, facts } = parseFlags(process.argv.slice(2), ['kit', 'source', 'holdout', 'facts']);
try {
  // taskConfig reads this kit's tasks, so the staged copy is what it validates.
  if (path.resolve(kit) !== path.resolve(ROOT)) throw new Error('--kit must be the kit this script runs from');
  const staged = stageTasks({ kit, source, holdout, tasks: requestedTasks(), validate: taskConfig });
  writeFact(facts, 'stage', { tasks: staged.tasks, hiddenDigest: staged.hiddenDigest, files: staged.files });
  console.log(`Staged ${staged.tasks.join(', ')}: ${staged.files} hidden files, ${staged.hiddenDigest}; holdout checkout removed`);
} catch (error) {
  console.error(`Staging failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  // The hidden files leave the holdout checkout on every path, staged or not.
  fs.rmSync(holdout, { recursive: true, force: true });
}
