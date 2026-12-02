import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { retainTrial } from '../lib/retention.mjs';

test('runner retention keeps recent runs and pinned baselines without touching unmanaged data', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-retain-'));
  const root = path.join(tmp, 'results'), source = path.join(tmp, 'source');
  fs.mkdirSync(source); fs.writeFileSync(path.join(source, 'results.json'), '{"passed":true}');
  try {
    retainTrial(root, '100-1', 'candidate-smoke-1', source, { keepRuns: 2 });
    fs.writeFileSync(path.join(root, '100-1', '.keep'), 'baseline');
    retainTrial(root, '200-1', 'candidate-smoke-1', source, { keepRuns: 2 });
    fs.mkdirSync(path.join(root, '999-1')); fs.writeFileSync(path.join(root, '999-1', 'unrelated'), 'keep');
    const saved = retainTrial(root, '300-1', 'candidate-smoke-1', source, { keepRuns: 2 });
    assert.ok(fs.existsSync(path.join(saved.path, 'results.json')));
    retainTrial(root, '400-1', 'candidate-smoke-1', source, { keepRuns: 2 });
    assert.ok(fs.existsSync(path.join(root, '100-1', 'candidate-smoke-1', 'results.json')));
    assert.equal(fs.existsSync(path.join(root, '200-1')), false);
    assert.ok(fs.existsSync(path.join(root, '300-1')));
    assert.ok(fs.existsSync(path.join(root, '400-1')));
    assert.ok(fs.existsSync(path.join(root, '999-1', 'unrelated')));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('retention rejects traversal, links, duplicate trials and credential-bearing output', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-retain-'));
  const root = path.join(tmp, 'results'), source = path.join(tmp, 'source');
  fs.mkdirSync(source); fs.writeFileSync(path.join(source, 'results.json'), '{}');
  try {
    assert.throws(() => retainTrial(root, '../elsewhere', 'smoke-1', source), /identity/i);
    retainTrial(root, '100-1', 'smoke-1', source);
    assert.throws(() => retainTrial(root, '100-1', 'smoke-1', source), /existing/i);
    fs.writeFileSync(path.join(source, 'secret.log'), 'github_pat_' + 'x'.repeat(75));
    assert.throws(() => retainTrial(root, '200-1', 'smoke-1', source), /credential/i);
    assert.equal(fs.existsSync(path.join(root, '200-1', 'smoke-1')), false);
    fs.unlinkSync(path.join(source, 'secret.log'));
    fs.symlinkSync(source, path.join(root, '300-1'));
    assert.throws(() => retainTrial(root, '300-1', 'smoke-1', source), /link/i);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
