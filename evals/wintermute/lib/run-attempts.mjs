import { PATTERNS } from './eval-run-codes.mjs';

// eval-run's report reads the records of every attempt of its run and keeps the newest per key. A rerun attempt whose
// record upload failed would leave an older attempt's record as the newest, standing in for an execution it doesn't
// describe. Each run job uploads an `eval-started_<run>_<attempt>_<key>` marker before any protected step, so a record
// older than the newest attempt that started its key is stale: it is removed, and the key ends `missing`.
export function staleRecords({ recordNames, startedNames, runId }) {
  const newest = new Map();
  for (const name of startedNames) {
    const match = PATTERNS.startedArtifact.exec(name);
    if (!match || match[0] !== name || match[1] !== runId) continue;
    newest.set(match[3], Math.max(newest.get(match[3]) ?? 0, Number(match[2])));
  }
  return recordNames.filter(name => {
    const match = PATTERNS.recordArtifact.exec(name);
    return match && match[0] === name && match[1] === runId && Number(match[2]) < (newest.get(match[3]) ?? 0);
  });
}
