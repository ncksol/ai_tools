import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

// eval-run's run job builds each requested task in the pinned kit from two checkouts: the task inputs (task.toml,
// instruction, harness notes, environment and seed) from the commit under test, the hidden tests and reference solution
// from the holdout. It then deletes the holdout checkout, so that no later step or container can reach it, and
// records the hidden-file inventory digest. Only regular files and directories are copied; a link fails the stage.
export const TASK_INPUTS = Object.freeze(['task.toml', 'instruction.md', 'harness', 'environment']);
export const HIDDEN_DIRS = Object.freeze(['tests', 'solution']);

const modeOf = stat => stat.mode & 0o111 ? '100755' : '100644';
function copyRegular(from, to) {
  const stat = fs.lstatSync(from);
  if (stat.isDirectory()) {
    fs.mkdirSync(to);
    for (const name of fs.readdirSync(from).sort()) copyRegular(path.join(from, name), path.join(to, name));
  } else if (stat.isFile()) {
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(to, modeOf(stat) === '100755' ? 0o755 : 0o644);
  } else throw new Error(`Only regular files and directories are staged: ${from}`);
}
function inventory(dir, prefix) {
  const files = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, name), stat = fs.lstatSync(p);
    if (stat.isDirectory()) files.push(...inventory(p, `${prefix}/${name}`));
    else if (stat.isFile()) files.push({ path: `${prefix}/${name}`, mode: modeOf(stat),
      sha256: createHash('sha256').update(fs.readFileSync(p)).digest('hex') });
    else throw new Error(`Only regular files and directories are staged: ${p}`);
  }
  return files;
}
// One line per hidden file, "<mode> <sha256> tasks/<id>/<tests|solution>/<path>", sorted by path.
export function hiddenDigest(files) {
  const lines = [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    .map(f => `${f.mode} ${f.sha256} ${f.path}\n`).join('');
  return `sha256:${createHash('sha256').update(lines).digest('hex')}`;
}
const directory = p => fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory() === true;

// Returns { tasks, hiddenDigest, files }; the holdout checkout is gone afterwards, whether or not staging worked.
export function stageTasks({ kit, source, holdout, tasks, validate }) {
  try {
    const files = [];
    for (const id of tasks) {
      const from = path.join(source, 'tasks', id), dest = path.join(kit, 'tasks', id);
      if (!directory(from)) throw new Error(`Task ${id} is not in the commit under test`);
      fs.rmSync(dest, { recursive: true, force: true });
      fs.mkdirSync(dest, { recursive: true });
      for (const item of TASK_INPUTS) {
        if (!fs.lstatSync(path.join(from, item), { throwIfNoEntry: false })) throw new Error(`Task ${id} has no ${item}`);
        copyRegular(path.join(from, item), path.join(dest, item));
      }
      for (const dir of HIDDEN_DIRS) {
        const hidden = path.join(holdout, 'tasks', id, dir);
        if (!directory(hidden)) throw new Error(`The holdout has no ${dir} for task ${id}`);
        const listed = inventory(hidden, `tasks/${id}/${dir}`);
        if (!listed.length) throw new Error(`The holdout's ${dir} for task ${id} is empty`);
        copyRegular(hidden, path.join(dest, dir));
        files.push(...listed);
      }
      validate(id);
    }
    return { tasks: [...tasks], hiddenDigest: hiddenDigest(files), files: files.length };
  } finally {
    fs.rmSync(holdout, { recursive: true, force: true });
    if (fs.existsSync(holdout)) throw new Error('The holdout checkout could not be removed');
  }
}
