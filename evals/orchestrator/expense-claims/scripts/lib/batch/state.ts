// Batch config and state for the overnight runner. Both live as JSON files in the batch folder
// (outside the repo), so a restarted or compacted driver loses nothing.
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Feature } from "../features.ts";
import { KIT_DIR } from "../suite.ts";
import { DEFAULT_PRICING_FILE } from "../usage.ts";
import { LIVE_VARIANTS, liveAgent, variantAgents, type VariantSet } from "../variants.ts";
import type { PolicyCalibration } from "./plan.ts";

export const ORCHESTRATOR_AGENTS = [...LIVE_VARIANTS, ...LIVE_VARIANTS.map(liveAgent)];

export interface BatchConfig {
  id: string;
  createdAt: string;
  dir: string;
  variants: string[];
  variantSet?: VariantSet;
  runsPerVariant: number;
  // How many runs a round may hold; they start together and the next round waits for all of them. Missing means 1.
  parallel?: number;
  model: string;
  effort: string;
  contextTier: string;
  owner: string;
  runsDir: string;
  stateDir: string;
  agentsDir: string;
  appDb: string;
  appPlist: string;
  cliVersionFile: string;
  resultsPath: string;
  // Explicitly reviewed missing results from a named, deliberately abandoned batch.
  ignoredResultsBatches?: string[];
  kitDir: string;
  scoreScript: string;
  newRunScript: string;
  timeoutMin: number;
  stallMin: number;
  idleSettleSec: number;
  swarmSettleSec: number;
  quietWaitMin: number;
  drainMaxMin: number;
  sessionAppearMin: number;
  pollSec: number;
  minFreeGiB: number;
  selfTest: { enabled: boolean; only: boolean; model: string; effort: string; agent: string | null };
  notify: { urlFile: string; envVar: string };
  // The machine-wide file that lets only one batch be active at a time.
  activeGuard: string;
  keepAwake: boolean;
  push: boolean;
  // A dry-run batch never touches GitHub and must never be driven with real app tools.
  dryRun: boolean;
  memoryOffConfirmed: boolean;
}

export type FlagCode =
  | "memory-loaded"
  | "memory-write"
  | "history-query"
  | "plain-text-question"
  | "choice-answer"
  | "answer-retry"
  | "permission-prompt"
  | "open-tool-at-stall"
  | "kickoff-text"
  | "kickoff-shape"
  | "session-settings"
  | "agent-drift"
  | "swarm-not-quiet"
  | "driver-gap"
  | "answer-source-unknown"
  | "score-failed"
  | "score-warning"
  | "commit-failed"
  | "app-db"
  | "clock-jump"
  | "answer-mismatch"
  | "start-failed"
  | "send-failed";

export interface Flag {
  code: FlagCode;
  detail: string;
  at: string;
}

export interface Answer {
  kind: "ask_user" | "plain";
  ref: string;
  row: number;
  text: string;
  choice?: string;
  at: string;
}

export interface FinalMessage {
  messageId: string;
  // The exact timestamp string of the message's last event in events.jsonl. Never re-serialized:
  // score --end-at drops events after it, so even a rounded value can lose the final report.
  timestamp: string;
}

export type RunStatus =
  | "new"
  | "repo"
  | "project"
  | "starting"
  | "running"
  | "ending"
  | "scoring"
  | "scored"
  | "settling"
  | "stopping"
  | "draining"
  | "done"
  | "void";

export interface RunState {
  key: string;
  variant: string;
  n: number;
  features: Feature[];
  calibration: boolean;
  name: string;
  repoDir: string;
  repo: string;
  seedSha?: string;
  status: RunStatus;
  createdAt: string;
  projectId?: string;
  appSessionId?: string;
  sessionId?: string;
  agentRevision?: string;
  agentSha256?: string;
  agentBundleSha256?: string;
  // Live launch closure; absent on older runs whose bundle covered all batch pins.
  agentBundleNames?: string[];
  // When create_session was first issued (the window for finding the session) and last issued.
  startRequestedAt?: string;
  lastStartAt?: string;
  kickoffAt?: string;
  prepared?: boolean;
  preparedSha?: string;
  prompt?: string;
  kickoffChecked?: boolean;
  judged: string[];
  answers: Answer[];
  askAttempts: Record<string, { count: number; at: string }>;
  // The request_id the driver answered for each ask_user call, as reported by get_session.
  requestIds: Record<string, string>;
  // issuedAt is when the send action was issued; the reply is looked for from then, not from when
  // the driver recorded it. deliveredAt is the reply's own timestamp in the run's log.
  plain?: { messageId: string; row: number; text: string; issuedAt?: string; sentAt?: string; deliveredAt?: string; sendAttempts: number };
  answerSource?: string;
  final?: FinalMessage;
  endReason?: "final" | "timeout" | "stalled";
  // When the runner ended a timeout or stall run: its cutoff for permission prompts, saved once.
  endAt?: string;
  endingSince?: string;
  scoredAt?: string;
  scoreExit?: number;
  scoreLog?: string;
  row?: Record<string, string>;
  note?: string;
  hygieneScanned?: boolean;
  committed?: boolean;
  commitAttempts?: number;
  lastCommitAttemptAt?: string;
  notified?: boolean;
  // The flag codes the run's outcome notification carried; later ones go out as late flags.
  notifiedFlags?: string[];
  lateNotified?: string[];
  settlingSince?: string;
  stopSentAt?: string;
  stopAttempts?: number;
  drainingSince?: string;
  flags: Flag[];
  voidReason?: string;
  // Set when the run was voided because create_session was never confirmed: if its session turns
  // up later, no further run may start beside it.
  unconfirmedSince?: string;
  endedAt?: string;
}

export interface SelfTestState {
  nonce: string;
  repoDir: string;
  prompt: string;
  status: "new" | "repo" | "project" | "starting" | "running" | "verify" | "passed" | "failed";
  createdAt: string;
  projectId?: string;
  appSessionId?: string;
  sessionId?: string;
  startRequestedAt?: string;
  lastStartAt?: string;
  answered?: { toolCallId: string; at: string; text: string; requestId?: string };
  // The request_id the driver saw for each ask_user call, kept even when answering failed.
  requestIds?: Record<string, string>;
  askAttempts: number;
  judged: string[];
  final?: FinalMessage;
  checks: { name: string; ok: boolean; detail: string }[];
  failure?: string;
}

export type ActionKind =
  | "trust_projects"
  | "create_trust_session"
  | "archive_trust_session"
  | "add_repository"
  | "create_session"
  | "lookup_session"
  | "answer_question"
  | "judge_idle"
  | "send_message";

export interface PendingAction {
  id: string;
  kind: ActionKind;
  target: "selftest" | "batch" | `provision:${number}` | number;
  issuedAt: string;
  payload: Record<string, unknown>;
  // How often an unconfirmed create_session was issued again after reconciling found no session.
  reissues?: number;
  // When a create_session was first issued: the lower bound for finding its session across every
  // reissue. issuedAt is when it was last issued.
  firstIssuedAt?: string;
}

export interface Pins {
  agents: Record<string, { path: string; sha256: string }>;
  agentRevision?: string | null;
  files: Record<string, string>;
  appVersion: string | null;
  cliVersion: string | null;
}

export interface PricingPin {
  file: string;
  sha256: string;
}

export interface BatchState {
  // The revision this state was loaded at (0 before the first save). See saveState.
  revision?: number;
  phase: "provisioning" | "trust" | "selftest" | "runs" | "finishing" | "done" | "stopped";
  stopReason?: string;
  // The batch stopped because something went wrong, not because it ran out of work or time.
  failed?: boolean;
  // Set when the batch must start no further run, for example after a results commit failed for good.
  fatal?: string;
  // The driver session that runs this batch. Another driver is refused while this one is alive.
  owner: { id: string; since: string; lastSeenAt: string } | null;
  pins: Pins;
  // Absent in pre-upgrade state. Its historical card is still in pins.files.
  pricing?: PricingPin;
  pending: PendingAction | null;
  actionSeq: number;
  recorded: string[];
  selftests: SelfTestState[];
  runs: RunState[];
  // Reserved repos are not attempts until a round consumes them. Never refill after provisioning.
  provisionPlan?: string[];
  provisioned?: RunState[];
  trustWait?: { startedAt?: string; deadlineAt?: string; listed?: boolean; completedAt?: string };
  trustSessions?: { projectId: string; name: string; appSessionId?: string; sessionId?: string; archived?: boolean }[];
  // Indexes into runs of the current round's runs that are not done or void yet.
  active: number[];
  // Set when the batch must stop but runs are still in progress: no new run starts, and the batch
  // stops once those runs end.
  halt?: { reason: string; failure: boolean };
  startFailures: number;
  scoreFailures: number;
  notified: string[];
  caffeinate: { pid: number; until: string } | null;
  lastHeartbeatAt: string | null;
  stopRequested: boolean;
  calibration: string;
  policyCalibration?: PolicyCalibration;
  startedAt: string;
  // The ai_tools commit results.csv was at when the batch started; the report lists commits after it.
  resultsBase?: string;
  finishedAt?: string;
  reportPath?: string;
  warnings: string[];
}

/**
 * The installed Wintermute agents: from its own marketplace (`wintermute@wintermute`) when installed, else from the
 * frozen `wintermute@ai-tools` copy. With neither installed it names the new path, so preflight points at the current install.
 */
export function wintermuteAgentsDir(home: string, exists: (path: string) => boolean = existsSync): string {
  const dir = (marketplace: string) => join(home, ".copilot", "installed-plugins", marketplace, "wintermute", "com.github.copilot", "agents");
  const current = dir("wintermute");
  const legacy = dir("ai-tools");
  return !exists(current) && exists(legacy) ? legacy : current;
}

export function defaultPaths() {
  const home = homedir();
  return {
    batchesDir: join(home, "orch-evals", "batches"),
    runsDir: join(home, "orch-evals"),
    stateDir: join(home, ".copilot", "session-state"),
    agentsDir: wintermuteAgentsDir(home),
    userAgentsDir: join(home, ".copilot", "agents"),
    appDb: join(home, ".copilot", "data.db"),
    appPlist: "/Applications/GitHub.app/Contents/Info.plist",
    cliVersionFile: "/Applications/GitHub.app/Contents/Resources/copilot-sdk/cliVersion.d.ts",
    resultsPath: join(KIT_DIR, "results.csv"),
    ntfyUrlFile: join(home, ".config", "orch-evals", "ntfy-url"),
    activeGuard: join(home, "orch-evals", "active-batch"),
  };
}

export const NTFY_ENV_VAR = "ORCH_EVAL_NTFY_URL";

export function batchId(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}`;
}

export function validateConfig(config: BatchConfig): string[] {
  const problems: string[] = [];
  const names = new Set<string>();
  for (const variant of config.variants) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(variant)) problems.push(`variant "${variant}" must be lowercase letters, digits and hyphens`);
    if (names.has(variant)) problems.push(`variant "${variant}" is listed twice`);
    names.add(variant);
  }
  if (!config.selfTest.only && config.variants.length === 0) problems.push("no variants");
  if (config.variantSet) {
    const labels = Object.keys(config.variantSet.variants);
    if (labels.length !== config.variants.length || labels.some((label) => !names.has(label))) problems.push("variants must match every label in the pinned manifest");
    if (labels.some((label) => label !== config.variantSet!.variants[label].agent)) problems.push("each variant label must equal its agent file ID and name");
    if (config.selfTest.only) problems.push("a variant manifest cannot be used for a self-test-only batch");
  }
  if (!Number.isSafeInteger(config.runsPerVariant) || config.runsPerVariant < 1) problems.push("--runs must be a positive integer");
  if (config.parallel !== undefined) {
    if (!Number.isSafeInteger(config.parallel) || config.parallel < 1) problems.push("--parallel must be a positive integer");
    else if (config.variants.length > 0 && config.parallel > config.variants.length) problems.push("--parallel can't be more than the number of variants");
  }
  const agent = config.selfTest.agent;
  if (agent && (ORCHESTRATOR_AGENTS.includes(agent) || config.variants.includes(agent) ||
      (config.variantSet && variantAgents(config.variantSet).includes(agent)))) {
    problems.push(`the self-test must not use the agent "${agent}": never an orchestrator or a variant under test`);
  }
  if (config.selfTest.only && !config.selfTest.enabled) problems.push("--self-test-only needs the self-test");
  return problems;
}

export const configPath = (dir: string): string => join(dir, "config.json");
export const statePath = (dir: string): string => join(dir, "state.json");

function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, path);
}

export function saveConfig(config: BatchConfig): void {
  mkdirSync(config.dir, { recursive: true });
  writeJsonAtomic(configPath(config.dir), config);
}

export function loadConfig(dir: string): BatchConfig {
  if (!existsSync(configPath(dir))) throw new Error(`No batch at ${dir} (config.json is missing)`);
  return JSON.parse(readFileSync(configPath(dir), "utf8")) as BatchConfig;
}

export class StaleStateError extends Error {}

// A revisions folder holds numbered files (000000001.json, ...); the newest one is the current value.
// Batch state (state/ in the batch folder) and the machine guard (see lock.ts) are kept this way.
const revisionFile = (revDir: string, revision: number): string => join(revDir, `${String(revision).padStart(9, "0")}.json`);

// The newest revision in a revisions folder, or 0 when the folder doesn't exist yet. Any other
// error reading the folder is thrown, never taken to mean there are no revisions.
export function latestRevision(revDir: string): number {
  let names: string[];
  try {
    names = readdirSync(revDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  return names.reduce((max, name) => Math.max(max, Number(/^(\d+)\.json$/.exec(name)?.[1] ?? 0)), 0);
}

export const readRevision = (revDir: string, revision: number): string => readFileSync(revisionFile(revDir, revision), "utf8");

// Compare-and-swap: creates revision base + 1 with link(2), which fails if that file already exists.
// So the write happens only if no other write happened since revision `base` was read. Returns false,
// having written nothing, when the revision is already taken. The file appears complete or not at all.
export function createRevision(revDir: string, base: number, body: string): boolean {
  mkdirSync(revDir, { recursive: true });
  const tmp = join(revDir, `.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tmp, body);
    linkSync(tmp, revisionFile(revDir, base + 1));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(tmp, { force: true });
  }
}

// Every saved state is a numbered revision file in state/, and the newest one is the state.
// state.json is a copy of it for people and tools to read. The runner reads it only for a batch
// saved before revisions existed, that is, when state/ doesn't exist.
export const revisionsDir = (dir: string): string => join(dir, "state");
const KEEP_REVISIONS = 20;

// A save writes only if no other save happened since this state was loaded; otherwise it writes
// nothing and throws StaleStateError. Revision files are numbered without gaps and never deleted
// (old ones are only emptied), so this holds however stale the state is.
export function saveState(dir: string, state: BatchState): void {
  const next = (state.revision ?? 0) + 1;
  if (!createRevision(revisionsDir(dir), next - 1, JSON.stringify({ ...state, revision: next }, null, 2) + "\n")) {
    throw new StaleStateError(`The batch state changed since revision ${next - 1} was read (another process saved it); nothing was written.`);
  }
  state.revision = next;
  writeJsonAtomic(statePath(dir), state);
  // Empty, not delete: the file keeps its revision number taken, so a stale save still fails.
  if (next > KEEP_REVISIONS) writeFileSync(revisionFile(revisionsDir(dir), next - KEEP_REVISIONS), "");
}

export function loadState(dir: string): BatchState {
  const revision = latestRevision(revisionsDir(dir));
  const path = revision > 0 ? revisionFile(revisionsDir(dir), revision) : statePath(dir);
  const state = JSON.parse(readFileSync(path, "utf8")) as BatchState;
  state.revision = revision;
  // A batch saved before rounds kept one run index in current.
  const legacy = state as BatchState & { current?: number | null };
  state.active ??= legacy.current == null ? [] : [legacy.current];
  delete legacy.current;
  // App 1.1.31 renamed path registration; retain the action ID for recording or reconciliation.
  const pending: { kind: string } | null = state.pending;
  if (pending?.kind === "create_project") pending.kind = "add_repository";
  return state;
}

export function initialState(pins: Pins, _selfTest: boolean, now: string): BatchState {
  return {
    phase: "provisioning",
    pins,
    pricing: { file: DEFAULT_PRICING_FILE, sha256: pins.files[DEFAULT_PRICING_FILE] ?? "missing" },
    pending: null,
    actionSeq: 0,
    recorded: [],
    selftests: [],
    runs: [],
    active: [],
    startFailures: 0,
    scoreFailures: 0,
    notified: [],
    caffeinate: null,
    lastHeartbeatAt: null,
    stopRequested: false,
    calibration: "",
    startedAt: now,
    warnings: [],
    owner: null,
  };
}

export function addFlag(target: { flags: Flag[] }, code: FlagCode, detail: string, at: string): void {
  if (target.flags.some((flag) => flag.code === code && flag.detail === detail)) return;
  target.flags.push({ code, detail, at });
}
