import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';

// Pure parts of eval-run's mode=check probes (scripts/memory-check.mjs, scripts/marker-check.mjs, run-record disk).

// Free bytes for unprivileged use on the filesystem holding `dir`, or null. Docker's root may not be readable, so its
// parents are tried.
export function freeBytes(dir, statfs = fs.statfsSync) {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    try { const s = statfs(d); return Number(s.bavail) * Number(s.bsize); } catch {}
    if (d === path.dirname(d)) return null;
  }
}
// Docker's data root, where pulled images and trial containers take their space; `/` when Docker can't say.
export function dockerRootDir(exec = execFileSync) {
  try { return exec('docker', ['info', '--format', '{{.DockerRootDir}}'], { encoding: 'utf8', timeout: 60000 }).trim() || '/'; }
  catch { return '/'; }
}
// A mode=check run needs this much free disk after its checks: one trial's evidence and the oracle images.
export const MIN_FREE_BYTES = 5 * 1024 ** 3;

// The memory fill run inside a trial-limited container: the tmpfs and shm almost full, then Buffers until the cgroup
// kills it. It prints progress, so a fill that ends without a kill is visible.
export const MEMORY_FILL_SCRIPT = `'use strict';
const fs = require('fs');
const chunk = Buffer.alloc(64 * 1024 * 1024, 1);
const fill = (file, bytes) => { const fd = fs.openSync(file, 'w'); for (let n = 0; n < bytes; n += chunk.length) fs.writeSync(fd, chunk); fs.closeSync(fd); };
fill('/run/eval/memory-fill', 1900 * 1024 * 1024); console.log('tmpfs filled');
fill('/dev/shm/memory-fill', 500 * 1024 * 1024); console.log('shm filled');
const keep = [];
for (let i = 1; ; i++) { keep.push(Buffer.alloc(64 * 1024 * 1024, 1)); if (i % 8 === 0) console.log(i * 64 + ' MiB allocated'); }
`;

// Kernel log lines that show the host itself ran out of memory, among the lines new since `before`. A cgroup OOM kill
// ("Memory cgroup out of memory: Killed process") is the expected outcome and doesn't count.
export function hostOomLines(before, after) {
  const seen = new Set(String(before ?? '').split('\n'));
  return String(after ?? '').split('\n').filter(l => !seen.has(l) && /Out of memory: Killed process/.test(l) &&
    !/Memory cgroup out of memory/i.test(l));
}
// How far the fill got, from its output: each milestone counts only after the one before it.
export function fillMilestones(stdout) {
  const result = { tmpfsFilled: false, shmFilled: false, allocatedMiB: 0 };
  for (const line of String(stdout ?? '').split('\n').map(l => l.trim())) {
    if (line === 'tmpfs filled') result.tmpfsFilled = true;
    else if (line === 'shm filled' && result.tmpfsFilled) result.shmFilled = true;
    else if (result.shmFilled && /^[1-9][0-9]{0,6} MiB allocated$/.test(line)) {
      result.allocatedMiB = Math.max(result.allocatedMiB, Number(line.split(' ')[0]));
    }
  }
  return result;
}
export const MAX_LAG_MS = 2000;
// A pass needs the cgroup kill after the fill filled the tmpfs and shm and then allocated Buffers on top.
export const memoryPassed = ({ oomKilled, hostOom, maxLagMs, tmpfsFilled, shmFilled, allocatedMiB }) =>
  oomKilled === true && hostOom === false && Number.isFinite(maxLagMs) && maxLagMs < MAX_LAG_MS &&
  tmpfsFilled === true && shmFilled === true && Number.isInteger(allocatedMiB) && allocatedMiB > 0;

// One random marker per name. The scan inside the container must find `control` (planted in /input) and nothing else.
export function makeMarkers(names) {
  return Object.fromEntries(['control', ...names].map(n => [n, `WM_MARKER_${randomBytes(12).toString('hex')}`]));
}
export function markerVerdict(scan, markers) {
  if (!scan || !Array.isArray(scan.found)) return { control: false, leaked: [], passed: false };
  const known = new Set(Object.keys(markers));
  const found = scan.found.filter(n => known.has(n));
  const leaked = found.filter(n => n !== 'control').sort();
  const control = found.includes('control');
  return { control, leaked, passed: control && !leaked.length };
}
// Effective Git config text (`git config --list --show-origin --includes`) that carries a credential or an auth header.
export const GIT_CREDENTIAL = /extraheader|authorization|x-access-token|\bgh[opsru]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/i;
export const gitConfigLeaks = text => GIT_CREDENTIAL.test(String(text ?? ''));
