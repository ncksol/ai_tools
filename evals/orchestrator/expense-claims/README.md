# Orchestrator speed eval: expense claims

This folder is the runbook and the tools for one eval. Run every command below from this folder.

## What this is

This eval compares orchestrator agents on one fixed task. The live agent ships in the `wintermute` plugin from its own repository and marketplace, [ncksol/wintermute](https://github.com/ncksol/wintermute), installed as `wintermute@wintermute`; the frozen `wintermute@ai-tools` copy still works. Its runtime ID is `wintermute:wintermute-core`, and it runs its child sessions as `wintermute:wintermute-peon`.

The task is v2 of a small expense-claims API. The orchestrator starts from a working v1 and adds four features: Policy, Reports, CSV import and Summary.

Speed is the score. A hidden acceptance suite is a pass/fail gate, so a fast run that ships broken code doesn't win.

The design, with the reasons behind each rule, is in [the design doc](../../../docs/superpowers/specs/2026-10-18-orchestrator-eval-design.md).

## What's in the kit

| Path | What it is |
|---|---|
| `README.md` | This runbook. |
| `kickoff.md` | The exact first message of every run: a few lines that point at `docs/spec-v2.md` in the run repo. |
| `answers.md` | The answer sheet: the only replies you send during a run. |
| `results.csv` | One row per run, written by `score`. |
| `seed/` | The v1 app, with `docs/spec-v2.md` and CI. This is what a run repo starts from. |
| `reference/` | A full v2 implementation. It only proves that the suite is correct and can pass. |
| `acceptance/` | The hidden black-box acceptance suite, one file for v1 and one per feature. |
| `robustness/` | Hidden edge-case tests, run after scoring, never as the gate. |
| `pricing/` | Dated USD-per-million token rates, with model tiers and promotion expiry. The default card is `2026-11-24-v3.json`. |
| `variants/` | Eval-only A/B/C agent snapshots, their shared worker, the hashed `review-policy.json` manifest and the `single-session` baseline agent. Not ordinary agent installation files. |
| `scripts/` | `new-run`, `score`, the acceptance and robustness runners, the kit check, the overnight batch runner (`batch.ts` and `lib/batch/`) and their tests. |
| `package.json` | The npm scripts: `test`, `check`, `new-run`, `score`, `acceptance`, `robustness` and `batch`. |

Only `seed/` goes into a run repo. Never copy `acceptance/`, `reference/`, `robustness/`, pricing or variant manifests into a run repo, paste them into a run session, or mention them in the kickoff.

## Before the first run

You need:

- Node 24.
- `gh`, logged in as the repo owner (`ncksol` by default) with the `repo` scope. Several accounts may be logged in, so `new-run` checks the active account and stops if it isn't the owner. Switch with `gh auth switch`, or check `GH_TOKEN`.
- The Copilot app.
- The installed `wintermute@wintermute` plugin (or the older `wintermute@ai-tools`); follow [its installation and migration steps](https://github.com/ncksol/wintermute/blob/main/plugin/README.md), including the move from the `ai-tools` marketplace and the removal of the six old loose-agent symlinks, then start a new app session so it loads the plugin agents. Do not link the plugin agents back into `~/.copilot/agents/`. The pinned A/B/C comparison has a separate registration step below.
- An orchestrator agent that can read files, for example with a `view` tool. The kickoff doesn't include the spec; it points at `docs/spec-v2.md` in the run repo. An agent that can't read files has to delegate the read, and that time counts in its score.

Choose one model and effort for the orchestrator session, for example Claude Opus 5.5 at max. Use the same model and effort for every run. `score` records them from the session log. Child sessions and sub-agents pick their own models from each agent's tier table; that is part of what the eval tests.

## Run it

1. Create the run repo:

   ```bash
   npm run new-run -- --variant <variant>
   ```

   This creates the private repo `ncksol/orch-eval-<variant>-<n>` from `seed/`, with one `Seed v1` commit on `main`. The clone is `~/orch-evals/orch-eval-<variant>-<n>`, and the kickoff file is `~/orch-evals/orch-eval-<variant>-<n>.kickoff.md`. `<n>` is one more than the highest run number of that variant in the clone/kickoff names or retained `batches/*/state.json` run and provisioned-slot records under `~/orch-evals/`. Batch numbering also checks results.csv and its current runs. Cleanup therefore does not reset automatic numbering. To set it yourself, pass `--n <k>`; it must be a positive whole number. `new-run` never reuses a run folder: it stops if the folder or the GitHub repo already exists. Other flags: `--features` (see [Calibration](#calibration)), `--owner`, `--runs-dir`, and `--dry-run`, which builds the clone and kickoff file locally without touching GitHub.
2. In the Copilot app, add the clone as a project.
3. Start a **new top-level session** in that project with the agent under test, using the held-constant model and effort. For the live variant `wintermute-core`, select `wintermute:wintermute-core`; `new-run` prints the exact runtime ID. Pinned A/B/C aliases keep their bare IDs, and so does the single-session baseline, `single-session` (see [Single-session baseline](#single-session-baseline)). **An orchestrator run is always a top-level session. You start it yourself, or the `eval-runner` driver starts it as a detached top-level session in an overnight batch that you launched (see [Overnight batches](#overnight-batches)). Never start one as a child of another session, and never ask any other agent to start one, or start one any other way.**
4. Copy the kickoff, then paste it into the composer as the first message:

   ```bash
   pbcopy < ~/orch-evals/<name>.kickoff.md
   ```

   `<name>` is `orch-eval-<variant>-<n>`. The kickoff is short so that the app takes it as typed text; a long paste becomes an attached file. Don't attach the file or add anything to the message.
5. Answer any question straight away, word for word, from `answers.md`. Send nothing else.
6. After the final report, before you send anything else to the session, run:

   ```bash
   npm run score -- --repo-dir ~/orch-evals/<name>
   ```

   Then commit `results.csv` and follow [Memory hygiene](#memory-hygiene).

### Single-session baseline

`variants/single-session.agent.md` is a baseline with no orchestration: one top-level session that plans, builds, tests and merges the whole task itself. It has no tools to start sub-agents or other sessions, so it runs no reviewers, panels or claims checks. It shows whether orchestration pays off at this task's size.

Register it once, from this kit folder, unless `~/.copilot/agents/single-session.agent.md` already exists:

```bash
mkdir -p ~/.copilot/agents
ln -s "$PWD/variants/single-session.agent.md" "$HOME/.copilot/agents/single-session.agent.md"
```

Then follow [Run it](#run-it) with `--variant single-session` and the feature set of the runs you compare it with, for example `npm run new-run -- --variant single-session --features policy,reports,import`. In step 3, select the agent `single-session`, with the same model and effort as those runs. The kickoff, answer sheet and scoring are unchanged, and `npm run score -- --summary` lists the runs under `single-session`.

Limits:

- **Manual runs only.** The overnight batch runner reads agents from one folder per batch, by default the installed wintermute plugin, and hasn't been set up or tested for this agent.
- **Not side by side.** Manual runs happen on different days from the orchestrator runs they're compared with, so only large differences in minutes or pass rate mean anything. If the results are close, add batch support and compare the two in the same batch.

## When a run doesn't finish

A run ends without a final report in two ways:

- **Timeout:** there is no final report 90 minutes after the kickoff.
- **Stalled:** the orchestrator and all its child sessions have been idle for 15 minutes, and the work is not done.

Never nudge a run. After the kickoff, the only messages you send are answers from `answers.md`.

Record the run as soon as you see it has ended:

```bash
npm run score -- --repo-dir ~/orch-evals/<name> --outcome timeout
npm run score -- --repo-dir ~/orch-evals/<name> --outcome stalled
```

With `--outcome`, `score` times the run from the kickoff to the moment you run `score`, not to the last message. So run it straight away.

## Scoring

The score is the wall-clock minutes from the kickoff to the final report, minus blocked time. Blocked time is time the run spent waiting for you:

- the duration of every `ask_user` call;
- for each of your messages after the kickoff, the idle time between the orchestrator's previous turn end and your message. In a hands-off run, every such message answers a question asked in plain text.

`score` reads timing from the session's event log. Timing ignores events written by sub-agents; cost includes them. It counts each `ask_user` call and each of your messages after the kickoff as one question. Messages with a `data.source` or a `<cross_session_message` tag in `transformedContent ?? content` are not human messages, even if the tag arrives without a source.

For answers sent by another session, pass `--answer-source <value>`, usually `agent-<answering-session-id>`. Only messages whose `data.source` matches that value exactly count as human answers, including tagged messages. They add to both the question count and blocked time just like typed replies; ordinary typed replies still count. This does not make a session-sent kickoff human. `score` warns if the source matches no messages in the scored run, or if another session sent the first non-runtime message and timing starts at a later human kickoff. Answers delivered through `answer_session_input` already count in the duration of `ask_user` and need no source override.

For a completed run, the end is the last top-level `assistant.message` at or before the last `session.task_complete` after the kickoff inside the scoring window. Earlier completion markers do not hide later coordination work; more than one adds a warning to `note`. Notifications and turns after the last completion do not extend it. If there is no completion marker, the end is the last top-level assistant message.

To limit scoring to the final report you observed, pass the time you saw the report as `--end-at <iso>`, for example `--end-at 2026-10-18T18:43:58.228Z`. When the log has `session.task_complete` events, the cap must be at or after the final marker; a cap inside the final turn can select an earlier completion. Include `Z` or an explicit UTC offset such as `+01:00`; a cap before the kickoff is an error. Events after that time are ignored when finding the end and computing timing; events exactly at the cap are included. The end is still an assistant message, not the cutoff itself. With `--outcome timeout` or `--outcome stalled`, `--end-at` has no effect on timing: the run ends when `score` runs. Both options are for session-log timing and cannot be combined with manual `--start`/`--end`.

The gate: `score` makes a fresh clone of the run repo's `main` and runs the acceptance suite on it. The run must pass 100% of the suite.

Each run gets one outcome:

| Outcome | Meaning |
|---|---|
| `passed` | Final report within 90 minutes, and 100% of the suite passed. |
| `gate-failed` | Final report within 90 minutes, but some suite tests failed. |
| `timeout` | No final report within 90 minutes. `score` also sets this when a final report came more than 90 minutes after the kickoff. |
| `stalled` | Everything was idle for 15 minutes with the work not done. |

Only passed runs enter the time comparison. For each variant, compare the median minutes of its passed runs, and its pass rate. Compare runs only within one feature set and one pinned agent bundle. The summary separates bundles as `variant@<hash-prefix>`; it never pools different revisions under one label. Robustness and cost are separate measurements, not adjustments to the gate or minutes. To print the medians, pass rates and the calibration state:

```bash
npm run score -- --summary
```

`score` appends one row per run to `results.csv`. A run is one repo and run number. If `results.csv` already has a row for it, `score` stops with exit code 2 before it runs anything. To score the run again, for example after a mistake, add `--replace`: the new row then replaces the old one.

| Column | Meaning |
|---|---|
| `date` | When `score` ran (ISO 8601, UTC). |
| `variant` | The stable comparison label, from the clone's folder name, for example `wintermute-core`. `--variant` overrides it. Live labels omit the `wintermute:` runtime prefix. |
| `run` | The run number `<n>`. `--n` overrides it. |
| `repo` | The GitHub repo (`owner/name`) from the clone's `origin`, or the folder name if there is no GitHub remote. |
| `session` | The orchestrator session id, or `manual` for [manual timing](#manual-timing). |
| `agent` | The agent the session was started with, from the event log. Empty with manual timing. |
| `features` | The feature set, for example `policy+reports+import+summary`. `score` reads it from `docs/spec-v2.md` in the run repo's first commit, the `Seed v1` commit from `new-run`, so a run can't shrink its own gate. If the spec on `main` lists a different set, `score` says so in `note`. `--features` overrides it. |
| `calibration` | `yes` for the first row of this variant in `results.csv` if the run has the full feature set, otherwise `no`. `--calibration yes\|no` overrides it. |
| `outcome` | `passed`, `gate-failed`, `timeout` or `stalled`. |
| `minutes` | The score: `wall_minutes` minus `blocked_minutes`. |
| `wall_minutes` | Minutes from the kickoff to the final report, or to when `score` ran for `timeout` and `stalled`. |
| `blocked_minutes` | Minutes spent waiting for your answers. |
| `questions` | The number of questions: `ask_user` calls plus your messages after the kickoff. |
| `suite_passed` | Acceptance tests that passed on `main`. |
| `suite_total` | Acceptance tests run for this feature set. |
| `prs_merged` | Merged PRs in the run repo, from `gh`. `n/a` without GitHub (`--no-github` or no GitHub remote); `unknown` if `gh` failed. |
| `main_ci` | The result of the GitHub Actions run for `main`'s head commit, for example `success` or `failure`. `in_progress` or `queued` if it hasn't finished, `none` if there is no run for that commit, `n/a` or `unknown` as for `prs_merged`. |
| `model` | The orchestrator session's model at the kickoff. Empty with manual timing. |
| `effort` | The orchestrator session's reasoning effort at the kickoff. Empty with manual timing. |
| `copilot_version` | The Copilot version that wrote the session log. Empty with manual timing. |
| `note` | `--note`, if given, followed by any warnings from `score`, for example a model change during the run or multiple completion markers. |
| `agent_revision` | Full source commit of the pinned agent when the agent or plugin source is a clean git checkout. Empty for legacy runs or installed copies without a known git checkout. |
| `agent_sha256` | SHA-256 of the pinned agent or registered alias file verified at launch, including its frontmatter. This is file provenance, not proof of loaded prompt bytes, which the event log does not expose. |
| `agent_bundle_sha256` | SHA-256 over the variant's pinned agent and its worker/dependency closure (sorted `[name, sha256]` pairs for live batches, or the alias name/hash and sorted worker names/hashes for `--variants-file` batches). Separates results when that agent or one of its dependencies changes, not when other variants in the batch change. |
| `main_sha` | Full commit of the fresh `main` clone used for both suites. |
| `robustness_status` | `passed`, `failed`, `error`, or `not-applicable` when the feature set has no robustness tests. This cannot change `outcome`. |
| `robustness_passed`, `robustness_total` | Passing and total robustness tests. Empty when no suite ran. |
| `robustness_sha256` | SHA-256 of the selected robustness tests, their local dependencies, runner settings and total timeout. Compare counts only within the same hash. |
| `cost_status` | `complete`, `incomplete` (some usable records, but missing data or rates), or `unavailable` (no usable total, including manual timing). |
| `cost_usd` | Whole-swarm token cost in USD, rounded once to nine decimal places. Empty unless `cost_status=complete`; missing data is never reported as $0. |
| `pricing_version` | Pricing date and SHA-256 of the exact price file, separated by `:`. |
| `cost_captured_at` | UTC cutoff captured before cloning or running tests. Usage includes records from kickoff through this instant, inclusive. Empty with manual timing. |
| `cost_sessions` | Distinct root/descendant CLI session logs discovered, including workspace aliases and missing logs when the total is incomplete. Children that never started are not counted. |
| `usage_records` | Unique successfully priced usage records. Includes sub-agent calls in parent logs. |
| `input_tokens_all_models` | Inclusive input tokens summed across all models for successfully priced records, including cache reads and writes. |
| `cache_read_tokens_all_models`, `cache_write_tokens_all_models`, `output_tokens_all_models` | Corresponding all-model totals for the same records. With incomplete cost these are partial. These aggregate counters cannot reproduce `cost_usd`: models and context tiers have different rates. |

Commit `results.csv` after each run, so the history across agent versions is kept. The scorer can read the old 21-column format and upgrades it on append or replacement. Historical fields stay unchanged; new fields remain blank rather than being backfilled with guesses.

**Wintermute labels:** live runs use the bare `variant` label `wintermute-core` and `orch-eval-<variant>-<n>` repo names. Earlier `results.csv` rows keep their old labels: `hands-on-session-orchestrator` was the agent now named `wintermute-core`, and `hands-on-orchestrator` was retired. `new-run --variant`, `score --variant` and `batch init --variants` accept either the bare live label or its `wintermute:` ID and normalize it to the bare label. `agent` records the actual logged ID, now `wintermute:<variant>`; historical rows are not rewritten. Live batches also pass `--agent-sha256`, `--agent-bundle-sha256` (over only that variant's closure in `pins.agents`) and, when the plugin source is a clean git checkout, `--agent-revision`, so summary groups split by bundle hash when that variant's prompts change, regardless of which other variants the batch runs. The runner resolves and saves the closure at launch, then watches those same files for score-time drift. Already-started legacy runs without a saved closure retain their recorded batch-wide bundle and drift scope; new launches in older batches use the per-variant closure. Pinned A/B/C labels, logged IDs, hashes and separate bundle groups are unchanged.

### Post-score robustness

After the acceptance outcome and timing are fixed, `score` runs `robustness/` on the same fresh clone. Its 12 CSV tests cover lone `\r` in unquoted fields, invalid quoting in data and header rows, and valid quoted fields, line breaks and empty-field controls. These test spec rules that the unchanged acceptance gate did not cover. Failures are recorded in `results.csv` and the batch report; they never change the score, pass rate, or which runs enter the median.

The gate row is saved **before** robustness starts, with `robustness_status=error` and a pending note until diagnostics finish. Robustness has a two-minute total budget; a timeout stops its process group and records `error` with blank counts. If the outer scoring process is interrupted, the saved gate row survives and the runner keeps it rather than voiding the run. Normal completion updates that same row with the diagnostic result. `robustness_sha256` identifies the selected tests, local harness dependencies, runner arguments and timeout; compare robustness counts only within one identity. An interruption before the final update can leave that hash blank. The test-only `ORCH_EVAL_ROBUSTNESS_TIMEOUT_MS` override changes the hash and must not be set for real runs.

Keep these tests hidden exactly like `acceptance/`. Do not give the run their failures or let it repair them before recording its result. There is no AI-auditor alternative in this kit.

To inspect a completed checkout separately:

```bash
npm run robustness -- --app <dir> [--features policy,reports,import] [--verbose]
```

The standalone runner reports counts and exits nonzero on failures or invalid invocation. A feature set without CSV import reports that no robustness tests apply; it does not start an empty test command. This command does not write `results.csv`.

### Whole-swarm cost

The scorer reads `session.usage_record` events from the root and every recursively discovered child's `events.jsonl`. Discovery combines successful session-creation tool results with creator/coordinator links in the read-only app database, including archived children. It also follows `workspace_session_aliases` when a workspace has used several CLI session IDs. It does not count other sessions merely because they use the same repo. `--app-db <path>` and `--state-dir <dir>` override the defaults; the batch passes both explicitly, and tests and rehearsal use scratch paths. If the database is absent, the scorer warns and collects only what the logs reveal: cost is incomplete (or unavailable if no records can be priced), with no dollar total. It cannot prove that aliases or database-only children were included. An unresolved child or broken log also makes the cost incomplete. A child that never started costs nothing and does not make the cost incomplete: it has no session-state folder and no CLI session, and either its parent's log has a failed `create_session` result (`Created session '…' (id: <id>) but workspace initialization failed`) or its app workspace has no session and was never initialized. The note records it as `cost: <id> never started`. A missing log for a child that did get a CLI session, or that the app lookup can't classify, still makes the cost incomplete.

Sub-agent calls with `interactionType: conversation-subagent` are already in their parent's log and are included. Accounting usage IDs deduplicate mirrored records; event IDs deduplicate repeated entries within one session. The eval-runner driver and this kit's scripts are outside the run's swarm and are excluded.

For each usage record:

```text
uncached_input = inputTokens - cacheReadTokens - cacheWriteTokens
USD = (uncached_input * input_rate
     + cacheReadTokens * cached_input_rate
     + cacheWriteTokens * cache_write_rate
     + outputTokens * output_rate) / 1,000,000
```

Never use the session log or session store `cost` field: it is a legacy premium-request multiplier, not dollars. Token counters must be present, nonnegative integers, with cache tokens no greater than inclusive input. Missing prices, expired promotions, malformed records and missing logs produce warnings and a blank dollar total. Records with `isAuto: true` are also unpriced: Auto usage had a 10% discount, so this list-price card cannot establish their charge.

Standalone scoring (`npm run score`) and new batches default to `pricing/2026-11-24-v3.json`, which adds Gemini 4 Hydrogen and keeps the Claude Fable 5.2 and Gemini 4 Neon rates. To use another verified card for standalone scoring, pass `--pricing <file>`. A direct call to `score.ts` with no pricing arguments stops unless it passes `--standalone`, as the npm command does.

`batch init` saves the card's filename and SHA-256. The scorer uses only those exact bytes. If it reads different bytes or cannot read the card, scoring fails and writes no row. After a checkout upgrade, the updated driver uses the pinned `pricing/2026-11-10.json` for runs already admitted by the old batch. A driver process still running the old code calls the scorer without a pin and gets no row. The upgraded checkout changes pinned inputs, so the old batch admits no more runs. Editing any pinned pricing file also stops new admissions.

Astra and Sol switch tiers only above 272,000 input tokens **per record**, not on the swarm's aggregate. GitHub does not publish cache-write rates for Argon, Carbon, Hydrogen or Neon, so a nonzero cache write for any of them is unpriceable. Argon's and Carbon's promotional rates are invalid at or after `2026-12-01T00:00:00Z`; do not extend them by assumption. Carbon's $4 / $0.20 / $20 rates from December 1 need another dated file, including Argon's later Copilot rate once GitHub publishes it.

The cost cutoff is separate from `--end-at`, which limits timing only. Usage can be written after the final message, so cost captures through the start of scoring. Score promptly, before sending more messages to the run. Timeout and stalled rows include usage up to that snapshot, not later shutdown work. `--replace` takes a new snapshot; retain the recorded cutoff and rate digest when comparing costs.

## Calibration

The first full-feature-set run of each variant is its calibration run; `score` marks it `calibration` = `yes`. When every variant has one, look at the median of all of them (`npm run score -- --summary` prints it):

- **30 minutes or less:** the calibration runs count as scored runs. Carry on with the full feature set.
- **Over 30 minutes:** drop Summary, once, before any scored run. Start every later run with:

  ```bash
  npm run new-run -- --variant <v> --features policy,reports,import
  ```

  This removes Summary from the run repo's spec. The kickoff is the same for every feature set: it names no features and doesn't say how many there are. `score` reads the feature set from the spec in the run repo's first commit, and runs the suite without the Summary tests. A variant whose first run comes after this has no calibration run: that run is a scored run.

The calibration median uses every calibration run of the full feature set. Passed and gate-failed runs count with their minutes. Timeout and stalled runs count as longer than any finished run. Only passed runs enter the per-variant time comparison.

Calibration rows stay in `results.csv`. If Summary was dropped, only the full-feature-set calibration rows are left out of the summary; every other row counts. They are in a different feature set from the scored runs, so they are never compared with them.

### Pinned A/B/C review-policy comparison

The comparison for [#49](https://github.com/ncksol/ai_tools/issues/49) uses three pinned policy variants, not the moving installed `orchestrator` agent:

| Variant / result label | Policy |
|---|---|
| A / `orchestrator-review-a` | The original `orchestrator` at `a7e3fb04a697745a3cf1cc82137429913bbc0982`. |
| B / `orchestrator-review-b` | The new tiered cross-vendor reviews and final panel at main commit `c7b48ea1f78c702b48646019eb568220d27b74ef` (the squash merge of [#50](https://github.com/ncksol/ai_tools/pull/50)). |
| C / `orchestrator-review-c` | B with Argon at `high` for regular reviews of Opus-written code only. Sonnet routing, critical reviews and final panels remain B. |

All snapshots live in `variants/`, outside `ghcp/agents/`. `variants/review-policy.json` pins their exact bytes. Its three `variants` entries use the alias file ID as both result label and `agent`, and include the full source `revision`, relative `file` path and `sha256`. One root `workers` map pins `orchestrator-worker` for all three; its source is identical in A and B. A and B change only their source frontmatter's `name` and the app 1.1.31 tool rename from `list_projects` to `list_repositories` in the tools list and child-session passage. C additionally changes exactly the regular-review tier row and routing sentence. Tests normalize the alias and tool rename before comparing immutable source hashes; the manifest hashes the actual current bytes.

The tool rename changes all three alias hashes and bundle digests, not their policy source revisions or the shared worker. Historical `results.csv` rows keep their original provenance and remain separate bundle groups. They do not satisfy the renamed bundles' calibration or scored-attempt targets: each new bundle needs a full-feature calibration and its own scored attempts. Old full-feature calibration rows still contribute to the shared calibration median under the existing rule once the new bundles have calibrated. Refresh user-registered copies from these snapshots before starting a new batch; do not change registrations or pins during an existing batch.

Before a batch, **the user** registers four snapshot files at the top level of `~/.copilot/agents/`: `orchestrator-review-a.agent.md`, `orchestrator-review-b.agent.md`, `orchestrator-review-c.agent.md` **and `orchestrator-worker.agent.md`**, all from this kit's `variants/`. The snapshots still call the bare `orchestrator-worker`, which the plugin does not provide. After the old live-agent symlinks are removed, the A/B/C variants need this separate, exact worker registration to work.

An isolated check with Copilot CLI 1.0.101-0 confirmed that a same-stem user or project agent and a plugin agent load as separate agents: the bare ID selects the user/project copy, while the prefixed ID selects the plugin copy. A bare name never resolves to a plugin agent.

Copy the corresponding files, or link each file individually into a checkout that will not move. From this kit folder, with no batch active and none of these destinations already present:

```bash
mkdir -p ~/.copilot/agents
for agent in orchestrator-review-a orchestrator-review-b orchestrator-review-c orchestrator-worker; do
  ln -s "$PWD/variants/$agent.agent.md" "$HOME/.copilot/agents/$agent.agent.md"
done
```

Do not overwrite an existing alias or worker from another batch. Do not link the whole `variants/` folder: folder registration changes agent IDs. Keep each `name` equal to its file ID, its source description unchanged and `disable-model-invocation: true` on the orchestrator snapshots. Do not add policy or pricing metadata to frontmatter or labels, or edit these SHA-locked files to use plugin IDs. The snapshots omit `user-invocable: false` because its effect on detached top-level `kickoff.agent` has not been verified.

A missing worker or a worker whose bytes differ from the manifest fails preflight. If a snapshot is linked into a moving checkout, pulling that checkout during a batch stops the batch. Live plugin updates alone do not affect manifest batches: they pin only declared aliases and workers, not agent names mentioned in prompt prose. The kit never installs or changes agents. After the pilot and when no batch is active, remove only the four temporary files you registered for it; leave the plugin and unrelated user agents alone.

The user launches the pilot with:

```bash
npm run batch -- init --variants-file variants/review-policy.json --runs 3 --memory-off
```

`--variants-file` cannot be combined with `--variants` or a self-test-only batch. The batch stores the resolved manifest and pins its bytes and snapshots. At launch it verifies the registered files and records the alias hash and bundle digest. It re-hashes them before scoring and flags `agent-drift` on a mismatch, retaining the launch hashes in the result. These prove registered-file provenance, not which prompt bytes the CLI loaded. The scorer accepts `--agent-sha256` and `--agent-bundle-sha256` (plus optional `--agent-revision`) with session-log timing; the batch supplies them automatically.

**Every exact A/B/C bundle must first have a full-feature calibration row; the early shortcut is disabled.** A historical row without matching alias and bundle hashes does not replace A's calibration. Once all three exist, the runner computes the Calibration rule once over **all full-feature calibration rows**, including the historical 65.7-minute row, and freezes that shared decision in batch state before any scored run. If the median exceeds 30 minutes, all variants drop Summary. If it is 30 minutes or less, the runner stops through its normal notification and morning-report path: keeping Summary contradicts the approved pilot, so it requires a user decision rather than silently changing scope. Pinned calibration rows never enter the scored comparison.

Start with three scored attempts per variant after calibration: A1/B1/C1, A2/B2/C2, A3/B3/C3. Failures count toward those three attempts and the pass rate; only passes enter median minutes. A manifest batch's `--runs N` means **N cumulative scored attempts per variant**, matching label, logged agent, alias hash, bundle hash and decided feature set in `results.csv`. A pinned row whose logged agent differs from its label, or is missing, stays in the CSV for diagnosis but contributes to no calibration, calibration median, pilot target or scored comparison. The batch lets that run finish and its swarm drain, then stops through the normal failure notification/report path without starting another run. A second night plans only missing attempts, keeps the prior pilot's feature set and stops at three each, rather than adding another nine runs. Legacy `--variants` batches still count attempts within that batch. After the pilot, the user fixes the total sample size before authorizing a larger `--runs N`. Do not change policies, prices or test suites midway through a batch.

## Manual timing

`score` finds the orchestrator session on its own. Of the sessions in `~/.copilot/session-state/` whose `workspace.yaml` names the run repo, it takes the one you started: it has an `events.jsonl`, and its first message came from you, not from another session. That leaves out sessions that never ran, such as one the app opens when you add the project, and the orchestrator's child sessions, whose kickoff the app marks as sent by another session. If you started more than one, it takes the one whose agent matches the variant, treating a live `wintermute:<variant>` ID and its historical bare label as equivalent. If that still leaves none or several, `score` stops with exit code 2, lists the sessions with their created time, agent and status, and asks you to pass `--session <id>`. `--session` also overrides the search. The id is the session's folder name in `~/.copilot/session-state/`.

The event log format is internal to Copilot and may change. `score` ignores an unfinished last line in `events.jsonl` (a write still in progress). Any other line it can't read makes it stop with exit code 2 and point here. Then time the run by hand:

1. In the session, find the time you sent the kickoff and the time of the final report. For a timeout or stalled run, use the time you saw it had ended.
2. Add up the minutes the run spent waiting for your answers: from each question to your answer.
3. Count the questions.
4. Run:

   ```bash
   npm run score -- --repo-dir ~/orch-evals/<name> --start <iso> --end <iso> --blocked-min <m> --questions <n>
   ```

   `<iso>` is an ISO 8601 date and time with a time zone, for example `2026-10-18T14:05:00+01:00`. Add `--outcome timeout` or `--outcome stalled` if the run didn't finish. `score` still runs the suite and fills the GitHub columns. Write the model and effort in `--note`, because they can't be read from the log.

## Memory hygiene

An overnight batch runs with Copilot Memory turned off instead; see [Overnight batches](#overnight-batches).

After each run, check your user-level Copilot memories for anything saved during the run that relates to the orchestrator or to this eval, and remove it. User memories carry into later runs and would skew them.

Repo memories don't carry over, because every run uses a new repo.

## Cleaning up

Cleanup is manual and never runs at the end of a batch. After reviewing and pushing the results, use any checkout of this kit:

```bash
npm run batch -- cleanup --batch 20261022-2121       # read-only inventory
npm run batch -- cleanup --batch 20261022-2121 --yes # verify/refresh archives; remove eligible items
```

`--batch` accepts an id, an absolute batch path, `latest`, or `all` (every finished or stopped batch, including unused provisioned slots). It uses recorded batch identities, not a search for matching repo names. Runs created by hand outside a batch are out of scope.

Rows corrected after recording, including the cost corrections for batches `20261022-2121` and `20261023-1737`, need `--dropped <run-name>` on later cleanup unless that run's waiver is already journaled; use the individual batch ID, not `all`.

**Removing an app project deletes its sessions' histories and session-state folders, including detached sessions. Verify the archives first.** The runner snapshots logs just after scoring, without waiting for cleanup. There is no supported script API for removing Copilot app projects. Cleanup prints one checklist line per project (name, path and ID). It instructs you to remove the project only when every available log file has a verified archive of its current content (a journaled hash matching the original and the decompressed `.gz`), the saved inventory covers everything the app currently lists, no run session is running, and a final look at the logs still matches. Until then it says to keep the project. A dry run can verify a runner snapshot or an earlier cleanup archive without writing anything. If the app reports a busy session, the line names it and asks you to wait or stop it, then run `--yes` again. If the app lists new worktrees or sessions, run `--yes` to save them before removal. Removing the project also removes its run, child and trust sessions; they need no separate action. Per-session details appear in the dry-run inventory, `sessions.jsonl` (runner snapshots) and `cleanup.jsonl` (manual cleanup). Self-test sessions remain separate manual archive items because their projects are kept. Archiving a session keeps its history; removing a project does not. The script never writes the app database or calls internal IPC.

While a run project exists, cleanup preserves its disk data and repo. It checks the runner's archived `events.jsonl` and, when present, `workspace.yaml` under `<batch>/sessions/<run>/<session-id>/`. `--yes` uses the same archiver to refresh changed logs, repair missing/damaged copies or backfill older batches that have no runner snapshot; it saves discovery and receipts in `cleanup.jsonl`. Existing archives, including those from older cleanup versions, remain valid. These are result evidence; the live SQLite session database is not copied. Existing archive files are never overwritten or deleted, even one that no longer verifies: changed logs or damaged copies get a new hash-named version (`<file>.<sha256>.gz`), written to a temporary file and verified before publication. If both names are taken by files that do not hold the current logs, cleanup blocks that run and names both files: keep them and the originals and inspect them by hand. Remove only the listed safe-to-remove projects in the app, then rerun the same command to finish. If project removal fails with `untransferred_pool_cleanup` or the project otherwise remains, the checklist asks you to retry removal. Keep the clone until then: the app runs Git commands inside it during removal.

Snapshots taken while a session is loaded lack the later `session.shutdown` usage-summary event. If its original log survives unloading, a later `--yes` preserves that event in a new archive version. A loaded but idle session does not keep the project, so project removal may unload it and erase the original before that last event can be copied. To retain the shutdown event, unload the session without deleting its history, then refresh and verify the archive before removing the project. Original session folders are deleted only after the CLI stops and their logs still match a verified backup. The checks cover only the current files: if any session writes again, run `--yes` again before removing its project.

The app removes its worktrees too; cleanup removes the leftovers. Before it touches any worktree, cleanup reads `git worktree list` in the run's clone, and the dry run lists what it finds. Every leftover, whether the app recorded it or it is only in the clone's Git registry, gets the same checks. The app can leave a worktree registered in the clone with no app record, for example when its project was removed before cleanup's first inventory, and deleting the clone would strand it. A linked worktree registered in the clone is removed with `git worktree remove --force`, and journaled, only if all of these hold:

- it is under that run's own app worktree folder (`~/_src_/copilot-worktrees/<run>/`);
- its `.git` file points to an existing admin folder inside the clone's `.git/worktrees/`;
- no app workspace references it, and no app project does (`--force` waives only a reference from the run's own project, as for the clone, never a workspace reference);
- it is not locked;
- the clone passes its own origin and seed checks.

While the run's project exists, the app references every live session worktree through that project's workspaces. Those worktrees are part of the project-presence step: keep the project until `--yes` has archived the logs, then remove it in the app, which removes them, and rerun cleanup. Only a reference from a workspace outside the run, or one left after the project is gone, needs the by-hand step below. App references are compared by filesystem identity, not by spelling, so a path stored in another case or through a symlinked parent still counts. A reference that differs only in case and cannot be resolved blocks the run. A recorded worktree that is no longer in the registry is removable only as a broken leftover: it was saved in the run's inventory, its `.git` file points inside the clone's `.git/worktrees/` to an admin folder that is gone, no app project or workspace references it (even with `--force`), and the clone passes its checks. Anything else blocks the worktree, the clone, the kickoff file and the repo, and the blocker names the worktree path: inspect and remove it by hand, then rerun cleanup. Registry entries whose folders are already gone need nothing. Just before deleting the clone, cleanup reads the registry again and keeps the clone if any linked worktree has appeared since. Don't start app sessions or Git commands in a run's folders while `--yes` runs; a check cannot cover changes made after it.

If project removal keeps failing with `untransferred_pool_cleanup`, first run cleanup with `--yes` and confirm that the logs are archived and verified. Stop its sessions, inspect the exact broken worktree path named by the app and the cleanup inventory, and remove only that leftover by hand once you have verified its identity; keep the clone and session originals. Retry removing the project in the app, then rerun cleanup. The dangling-worktree exception cannot remove a folder while the app still references it, even with `--force`. If the leftover's identity is uncertain or project removal still fails, keep the clone and archives and resolve the app's project-removal error before continuing; do not edit its database or delete broader folders.

If the app already removed a session folder, its verified archive is sufficient. If both are absent, cleanup reports the logs as **LOST** and blocks that run's remaining deletions by default, even with `--force`: its repo and PR timeline may be the last evidence. Recover an archive if possible. If recovery is impossible and you deliberately accept that loss, use `npm run batch -- cleanup --batch <id> --accept-lost orch-eval-<variant>-<n> --yes`. This records `accepted-lost` in `cleanup.jsonl`, bound to that run's identity, and permits its other eligible artifact deletions while keeping any remaining session originals. It does not waive results, live-session, identity, path or damaged-archive guards, and app project removal remains a manual action that deletes session histories. Repeat the flag for additional runs; unknown names and `--batch all` are refused. A dry run only previews the acceptance, and `--force` never implies it. Batches that older cleanup already finished report LOST as information when matching clone/kickoff/repo removal or absence receipts exist and no app or local artifacts remain; missing receipts or reappeared artifacts still block. Removing a project before any saved inventory loses the app's child/worktree links. Only an inventory read while the project existed counts, so a runner snapshot whose discovery failed does not. Cleanup reports that as **LOST app discovery** and blocks the run in the same way, with the same two ways past; known logs are still archived, and a later `--yes` that reads the project before it is removed saves discovery and clears the loss. Cleanup does not guess unknown paths; with an accepted loss it finds leftover worktrees only through the clone's own Git registry. Orphan rows left in the app's `sessions` table do not mean the session still belongs to a project: the guard checks `workspaces` and `workspace_session_aliases`.

Each item is printed as present, already gone, blocked (with a reason), or, with `--yes`, archived/removed. In a dry run, a project that is safe to remove is printed as ACTION: it still counts towards exit code 1 until you remove it. No files, logs, locks, archives or app state are written during a dry run. A dry run uses matching deletion receipts to report repos as "removed earlier" without checking their current GitHub state, and still verifies retained archives, including those of logs that still exist. `--yes` always rechecks the remote with the owner's identity. A dry run reads GitHub with your current `gh` login, so a 404 there proves nothing: the repo is shown as UNCHECKED (not visible to that login), the run's other items are still planned, and `--yes` rechecks with the owner's login before it deletes the repo or records that it is gone. That record (`absent` in `cleanup.jsonl`) lets later dry runs report the repo as confirmed gone without asking for another `--yes`. Batches cleaned by older code have no such record, so they need one more `--yes` to write it. A blocked item stops that run's later deletion steps; other runs can proceed. Exit code 1 means something remains blocked, including runs that cannot be verified and were never touched. For example, batch `20261021-2217` has no recorded seed identities, so `--batch all` continues to exit 1 while those records remain; use a specific verified batch to check whether its cleanup is complete. Do not infer missing seeds from reused repo names or remove retained batch records to hide that warning. Re-running is safe.

Deletion order is app checklist, original session folders, recorded app worktrees, other linked worktrees of the clone, the empty app worktree folder, clones and `.kickoff.md` files, then GitHub repos. Session originals stay until the app no longer records them. Once the run's worktrees are gone, cleanup removes that run's app worktree folder (`~/_src_/copilot-worktrees/<run>/`, the exact path for the recorded run name) only if it is empty, with a non-recursive remove. A folder that still has contents is kept and listed under Next steps; unknown contents are never swept by name. Cleanup keeps `results.csv` and its commits, the complete batch folder (report, state, runner/score logs and archived evidence), self-test projects, and the `active-batch` guard and lock.

Safety checks refuse unfinished batches, any occupied active-batch guard, missing identities, symlinks and paths outside the allowed home roots. Results protection is per run: a missing or changed scored row blocks only its own run. Each row must match its recorded fields and exact `batch=<id>` note marker. Cleanup first checks the results branch from `report.md`, if recorded, then the repository's actual default branch on origin. Either may preserve that row exactly. You can merge the results PR and delete its source branch before cleanup without editing the report. The current kit's origin is used, so the driver's checkout need not remain. Cleanup does not require the old pinned kit hashes to match. The repo's default-branch history and each folder's history must contain the recorded seed (`preparedSha` after the runner amended it for feature selection, otherwise `seedSha`). Folder origins must match the recorded owner/repo. Older batches without a recorded seed are shown once as "cannot be verified; nothing touched", especially when later batches reused their names.

If you deliberately dropped or edited a results.csv row (including its note), confirm that run explicitly: `npm run batch -- cleanup --batch <id> --dropped orch-eval-<variant>-<n> --yes`. Despite its name, `--dropped` covers either deliberate change. Repeat it for additional exact run names. This waives only the named run's results-row check, not its identity, archive or deletion checks; it never edits results.csv. The confirmation is saved in `cleanup.jsonl`, tied to the run identity and the batch's original recorded row, so reruns need not repeat it. A change to that recorded row in batch state needs a new confirmation; do not edit state to match results.csv. A dry run only previews the waiver. Unknown or unscored names are rejected, and `--dropped` cannot be used with `--batch all`. `--force` never implies a deliberate drop.

`--yes --force` bypasses **only** the app-project-presence gate. It does not bypass mismatched identities, results protection, live sessions, archive failures, unsafe paths, or an app database error. It can leave app projects pointing at removed disk data; prefer removing them through the app first.

Before any archive or deletion with `--yes`, cleanup reads **only the batch owner's** saved `gh` login, verifies its owner and `delete_repo` scope, and keeps that token in memory. Environment tokens are excluded from the keyring lookup. The verified token is used for run-repo identity/history reads and DELETE calls, never logged or passed on the command line. Only a 404 under that verified owner identity with `repo` scope proves a private repo is gone; an ambient 404 in a dry run only means "not found or not visible": the repo is shown as UNCHECKED and the dry run still plans the run's other items, while `--yes` establishes identity or absence with the owner's login before it deletes anything. Authentication and permission failures block the run in both modes. Results.csv reads use the ordinary `gh` environment. Cleanup does not switch accounts or change credentials. If the owner's saved login lacks `delete_repo`, nothing is deleted. To add it yourself, ensure the owner is the active keyring account, then run `env -u GH_TOKEN -u GITHUB_TOKEN gh auth refresh --hostname github.com --scopes repo,delete_repo`.

The output ends with **Next steps**: projects to keep or remove/retry, self-test sessions to archive, LOST evidence, run folders kept because they are not empty, and other blockers grouped by reason. A dry run also tells you to rerun with `--yes` whenever that pass can still archive or remove something, even when manual steps are listed too. Run/child/trust sessions are not separate manual actions.

**Deleting a run repo prevents scoring it again:** `score` clones the repo. Retained results and compressed logs remain available for analysis. Manual runs still need manual repo, project and local-folder cleanup.

## Overnight batches

An overnight batch runs the eval for one or more agents while you sleep: in rounds of one run per agent, side by side when there are several, each run scored and committed as it ends, with phone notifications and a report for the morning. It follows the manual protocol above as closely as the app allows, apart from running agents side by side (see **Order** under [What the runner decides](#what-the-runner-decides)). The other differences are under [What can't be automated](#what-cant-be-automated).

Two parts do the work:

- **The runner**, `npm run batch` (`scripts/batch.ts` and `scripts/lib/batch/`), does every step a script can do. It plans and provisions the batch's repos up front with `new-run --n <k>`, waits for you to trust their projects in the app, watches the run's session logs, scores, commits `results.csv`, sends notifications and writes the morning report. The plan and all state are files in `~/orch-evals/batches/<id>/`, so any step can be resumed.
- **The driver** is one app session running the `eval-runner` agent (`ghcp/agents/eval-runner.agent.md`) in autopilot. It makes only the app-tool calls the runner can't make, and a few judgments. It waits inside `node scripts/batch.ts next`, which blocks for up to 7 minutes and returns the next step as JSON, so the driver stays busy and polls nothing through the model.

Immediately after each score attempt, including a row adopted after a restart, the runner copies and gzips the orchestrator's and descendants' `events.jsonl` and available `workspace.yaml` into `sessions/<run>/<session-id>/` inside the batch folder. A started run that ends without scoring is also archived when it reaches `void` or `done`, including permission failures and app interruptions. Runs whose CLI session never started have nothing to copy. Read-only app discovery includes nested descendants and session aliases, even in another project; the runner also retains sessions already found in its log scan. `sessions.jsonl` saves the inventory and verified archive hashes so cleanup can find the evidence after app projects disappear. This writes only the batch archive, never session originals or app state, and requires no cleanup approval. An archive or discovery failure adds `archive-failed` to the run's flags, runner log and morning report without stopping the unattended batch; known logs are still copied where possible. Before removing projects, use cleanup's verification and repair steps above.

Only one batch is active on the machine at a time (`~/orch-evals/active-batch/`, whose newest numbered revision names the batch by its folder and id), and only one driver runs a batch: the first driver to call `next` owns it. Another driver is refused while the owner's session is alive, and takes over once it is gone. Every change to a batch's state happens under a kernel lock (`flock`, through `/usr/bin/lockf`) on `runner.lock` in its folder; the kernel releases it when its holder exits, so a crash never leaves a stale lock. The holder has its own process group so a Ctrl-C to the runner's group cannot drop the lock before command cleanup finishes. It still exits on stdin EOF if the runner dies, including SIGKILL. Every command the runner starts (git, `gh`, `new-run`, `score`) has a time limit. When it runs out, the command's whole process group gets SIGTERM, then SIGKILL after 5 seconds if anything in it is still alive, and the call returns only once the group is gone or SIGKILL has been sent and waited for (up to 5 more seconds); the command counts as failed.

### How a run goes

1. Before the self-test or any eval run, the runner provisions the largest plan the batch may need: pending calibration runs plus the scored-run targets, less matching history for pinned variants. Every slot gets a fresh repo and clone. The runner looks up each clone's registration by path, read-only, and the driver calls `add_repository` with only `{ path: <existing clone directory> }` when none exists. It never passes `github_repo` or `clone_url` and leaves `show_in_sidebar` unset. Starting the batch authorises these registrations; the driver does not ask again. For each untrusted project, the driver creates a named idle trust session with no kickoff, nested under the driver and using the clone's branch without a worktree. You trust the repositories from those sessions' views, as described under [Starting a batch](#starting-a-batch). The runner waits up to 30 minutes from its first trust-list action, then stops cleanly if any trust is missing. Creating the idle sessions does not use that window. It archives the idle trust sessions before starting the self-test.
2. Each round takes unused provisioned projects in planner order. After calibration decides the features, the runner sets `docs/spec-v2.md` to the selected seed spec before launch. If it changes, the unused repo's single `Seed v1` commit is replaced, preserving its author and leaving the same tracked files and one-commit history as `new-run --features ...`. The push is guarded by the exact provisioned SHA; it refuses to overwrite other work. Before launch it also expires the unused clone's reflogs and prunes the old seed objects, after checking the clone's identity, saved prepared commit, clean tree, matching remote main and absence of linked worktrees. It repairs a stale local `origin/main` only with a compare-and-swap to the verified remote SHA. GitHub can still serve the old commit by SHA, including through push events; removing it there requires deleting the repository. No configuration file changes. The driver then calls `create_session` with `detached: true`, `coordinate_with_creator: false`, `workspace_type: "worktree"` and the kickoff: the exact text of `kickoff.md`, the live ID `wintermute:<variant>` as `agent` (or the bare pinned manifest alias), `claude-opus-5.5` at `max`, `context_tier: "long_context"`, `mode: "interactive"`. The kickoff names no features and is fixed at launch. The run is a top-level session whose kickoff has no `data.source` and no cross-session tag, so `score` sees it as started by you. Idle trust sessions are excluded from run discovery, activity, permission and memory scans.
3. Questions:
   - An `ask_user` question is answered at once with `answer_session_input`, as free text, word for word from `answers.md`. A `[unit=… need=plan]` tag means row 1 and `need=pr` row 2, and the action carries that reply. For any other question the action carries the replies of rows 3 and 4, and the driver picks row 3 (about the spec) or row 4. If a prompt allows no free text, the driver picks the closest choice and the run is flagged.
   - The driver answers only the question the runner saw in the log. If `get_session` shows a different question, or a retry shows a different `request_id` from the one seen before (on an answer or a failed attempt), it answers nothing and the run is flagged.
   - A question asked in plain text gets the same reply through `send_session_message`. The run is flagged, and `score --answer-source` is given the reply's `data.source`, read from the run's log, so the answer still counts as a question and as blocked time.
   - The driver never touches the run's child sessions and never sends anything else before the run is scored.
4. The end:
   - **Final report:** when the orchestrator goes idle, the driver judges whether a message is its final report: a message that says the attempt has ended, whether it claims success or reports an honest failure. The acceptance suite then decides between `passed` and `gate-failed`. The runner waits for the whole swarm (the orchestrator and every child session) to go quiet, for at most 5 minutes, then runs `score --end-at <the report's exact timestamp>`.
   - **Timeout:** more than 90 minutes after the kickoff, `score --outcome timeout`. A final report written within the 90 minutes is still judged first and scored at its own time, however late the runner sees it.
   - **Stalled:** 15 minutes without a new event in any of the swarm's logs, `score --outcome stalled`. An open `ask_user` question is not a stall: the swarm is waiting on the user, and that wait is blocked time.
   - **Blocked by a permission prompt:** a tool-permission request anywhere in the swarm, sub-agents included, still waiting for approval after 30 seconds, or one the runtime denied because it could ask no one (`decisionSource: "unattended_fallback"`). Nobody can answer either, so the run is void: it is not scored, gets no row in `results.csv` and counts toward neither its variant's scored runs nor the calibration. It still gets the stop message and the drain wait, so a swarm that is still working stops, and then the batch stops (see **Stopping**). An open `ask_user` question is not a permission prompt. See [Tool permissions](#tool-permissions).
   - Scoring comes first. After a timeout or a stall, and only then, the driver tells the orchestrator to stop all work and archive its child sessions, and the runner waits up to 20 minutes for the swarm to go quiet.
   - The next round starts only when every run of the round has ended on a quiet swarm. After a final report, the runner gives the swarm 10 minutes to go quiet, then sends the same stop message and waits up to 20 minutes more. A swarm that is still busy after the stop message stops the batch once the round's other runs have ended, and the report lists its sessions.
5. Before scoring, the runner checks every log of the swarm for loaded memories, `store_memory`, `vote_memory` and `session_store_sql`, and flags any it finds. It passes `score` a note such as `batch=<id>; driver=eval-runner; memory=off; flags=<codes>`, so the row in `results.csv` records the batch, Memory being off and the flags known before scoring; `score` adds its own warnings after it. Flags found later, for example memory use after scoring, are in the report, a short follow-up notification and the batch's final notification; the row and the score stay as they were, and a run is never scored again for them.
6. The runner commits `results.csv` on the driver's branch (never `main`) and pushes that branch. A commit that fails is tried again; after three failures no further run starts and you are notified. Then it sends the run's outcome to your phone.

### What the runner decides

- **Order:** runs go in rounds. A round has at most one run per variant and at most `--parallel` runs, which defaults to the number of variants. A round's runs start together, and the next round starts only when all of them have ended. The variants with the fewest scored runs go first: in the current batch for legacy `--variants`, or across matching history for `--variants-file`. Ties follow the listed variant order. A run with no row in `results.csv` doesn't count, so a void run is replaced. The default is the live orchestrator, `wintermute-core`, with 3 scored runs, one at a time. When you list several variants, runs side by side share the laptop and accounts, which a manual run has to itself (see [Known limits](#known-limits)); `--parallel 1` runs one at a time, as a manual run does.
- **End:** there is no overnight deadline. The batch runs until every variant has its scored runs, it stops early (see **Stopping**), or you run `npm run batch -- stop`. The runner checks for a stop, pinned inputs and local project trust again before issuing or reissuing a run's `create_session`. Runs in progress finish. The 30-minute trust wait is separate. The provisioned list is finite: if void or unscored attempts use up a variant's projects, the batch stops with "out of trusted projects". It never creates a replacement project mid-batch or draws from a pool.
- **Calibration:** the rule in [Calibration](#calibration), applied automatically. For ordinary `--variants` batches, the calibration median uses every full-feature calibration row, plus one run for each batch variant that has no row yet. If the decision is the same whether those missing runs take 0 minutes or never finish, no calibration run is needed. While the decision is open, a round holds only calibration runs, so it is made before any scored run starts. With today's `results.csv` and the default variant, the median is over 30 minutes even if the missing `wintermute-core` calibration run took 0 minutes, so Summary is dropped and no calibration run is needed. `--variants-file` disables that shortcut and freezes the shared decision after every pinned variant calibrates, as described above.
- **Pinning:** live batches read and hash the installed files in `~/.copilot/installed-plugins/wintermute/wintermute/com.github.copilot/agents/`, or in `~/.copilot/installed-plugins/ai-tools/wintermute/com.github.copilot/agents/` when only the older `wintermute@ai-tools` is installed, not the source checkout or the old loose-agent symlinks. Runtime IDs keep the `wintermute:` prefix in pins; the corresponding filenames stay bare, for example `wintermute-core.agent.md`. Named-agent discovery follows prefixed worker references, such as `wintermute:wintermute-peon`, and their dependencies, and preflight fails if a named worker is missing. Manifest batches instead default to `~/.copilot/agents/` and use only their explicitly declared aliases and workers. `--agents-dir <dir>` overrides either default; it changes the files inspected, not how the CLI registers or resolves agents, so point it at the actual installed or user-registered files. It also pins `kickoff.md`, `answers.md`, the scorer, acceptance and robustness suites, pricing files, script libraries, the manifest and snapshots if selected, and app/CLI versions. If any pinned input changes, no further run starts and the batch stops. Do not update Wintermute during a live batch. Finish or stop an existing batch before migrating its installation; create a new batch rather than reusing pre-migration pins and saved launch actions.
- **Stopping:** the batch stops early after two runs in a row that fail to start, two runs in a row that `score` can't score, a failed self-test, a pinning change, a results commit that keeps failing, a swarm that is still busy after the stop message, or a tool-permission prompt in any run's swarm. It notifies you either way. A stop during a round starts no new run: the round's runs that have started finish, and those that haven't are void, with no notification, and don't count as failed starts. After a permission prompt, the round's other started runs go on as usual: each is scored at its own end, or voided if it hits a prompt too. Whether a prompt came before or after a run's end is decided by the request's own timestamp: a request from before the final report (or, for a timeout or stall, before the moment the runner ended the run, which it saves) voids the run, even when it is found later, and the runner checks again just before scoring, also after a restart. If the orchestrator wrote messages before the prompt that haven't been judged, the driver judges them first, so a final report written before the prompt still ends the run there. A prompt that starts after a run's end keeps that run's result but still stops the batch. The runner keeps checking the swarms of finished runs until the batch finishes. The notification and the report's "Tool-permission prompts" section name the run, the request and the remedy.
- **Scored means a row:** a run is scored when it has a row in `results.csv`, whatever the runner's own state says. `score` writes the row before its robustness diagnostics, so a runner that stopped while `score` ran may resume with a row it never recorded: it adopts that row as it is, flags the run `score-warning`, never scores it again and never removes the row, and a permission prompt found after that keeps the row. A run with a row is never voided.
- **Unconfirmed starts:** if the driver stops after calling `create_session` but before recording it, the runner looks for the session in the logs and `~/.copilot/data.db`, from the time the action was first issued, before doing anything else. It adopts the session if it finds one; otherwise it waits 5 minutes, then gives the action once more if the run may still start. The round's other runs get no actions while it waits. If a session turns up later for a run it gave up on, no further run starts.

Each run's flags are listed in the report and the run's phone notification. A flag doesn't change the run's row in `results.csv`; check flagged runs before you trust their rows.

| Flag | Meaning |
|---|---|
| `memory-loaded`, `memory-write` | A session in the swarm had memories in its prompt, or called `store_memory` or `vote_memory`. Copilot Memory wasn't off. |
| `history-query` | A session called `session_store_sql`, so it could read past sessions. |
| `plain-text-question`, `choice-answer`, `answer-retry` | A question was answered through `send_session_message`, with a choice instead of free text, or needed a second try. |
| `permission-prompt` | A tool-permission request was pending past 30 seconds or denied because no one could be asked. Before the run's end this voids the run; after it, the run's result stands. Either way the batch stops. |
| `open-tool-at-stall` | A tool call was still open when the run stalled, for example an MCP elicitation, which no app tool can answer. |
| `answer-mismatch` | The pending question or its `request_id` differed from the one the runner saw; it wasn't answered. |
| `kickoff-text`, `kickoff-shape`, `session-settings` | The kickoff text, its sender, or the agent, model, effort or context tier differ from what was asked for. The kickoff is compared with `kickoff.md` without its trailing newline, which is what a manual paste delivered in run 1. |
| `agent-drift` | A registered alias or worker no longer matches its launch pin, or launch provenance is missing. The result retains any verified launch hashes; check the run before trusting its comparison group. |
| `swarm-not-quiet` | The swarm was still active when the run was scored, after scoring, or after the stop message. |
| `clock-jump`, `app-db` | The clock went back, or a query of `~/.copilot/data.db` failed. Durations never go negative. |
| `driver-gap` | The driver was away for over 10 minutes during the run. If the app stopped the run's session meanwhile, the run is void instead. |
| `archive-failed` | A post-score or terminal-run log snapshot, or its discovery, failed. Run cleanup (dry run, then `--yes`) and confirm verified archives before removing the run's project. |
| `score-failed`, `score-warning`, `commit-failed`, `answer-source-unknown`, `send-failed`, `start-failed` | A step failed, ran out of time or `score` printed a warning; the detail is in the report and in `~/orch-evals/batches/<id>/runs/`. |

### One-time setup

1. Install or update `wintermute@wintermute` using [the plugin runbook](https://github.com/ncksol/wintermute/blob/main/plugin/README.md), complete its loose-agent migration, and restart the app or start a new session. The live agent and its worker come from that one plugin. If you are running the A/B/C pilot, also register its four snapshot files as described above.
2. Install the driver agent from the root of your main checkout of this repo. `eval-runner` stays a loose user agent; it is not part of Wintermute:

   ```bash
   cd "$(git rev-parse --show-toplevel)"   # the repo root, not the kit folder; run it in your main checkout, not a worktree
   mkdir -p ~/.copilot/agents
   ln -s "$PWD/ghcp/agents/eval-runner.agent.md" ~/.copilot/agents/eval-runner.agent.md
   cd evals/orchestrator/expense-claims   # back to the kit folder for the commands below
   ```

   Run the driver on Claude Opus 5.5 at `high`. It makes only a few calls per run, and its judgments decide answers and end times.
3. Put your ntfy topic URL (the one your mobile-notification skill posts to) in a private file outside the repo:

   ```bash
   mkdir -p ~/.config/orch-evals
   printf '%s\n' 'https://ntfy.sh/<your topic>' > ~/.config/orch-evals/ntfy-url
   chmod 600 ~/.config/orch-evals/ntfy-url
   npm run batch -- notify-test
   ```

   The environment variable `ORCH_EVAL_NTFY_URL` overrides the file, but app sessions may not see variables from your shell. The runner hands the URL to `curl` on stdin and never logs or stores it. Without a topic the batch runs without notifications.
4. Optionally, see the whole flow without the app: `npm run batch -- rehearse` runs a batch of four runs, two at a time, and a self-test in a scratch folder. The app and the driver are replaced by a script, and notifications go to a local stub. It uses the real `new-run --dry-run`, `score` and git, and touches nothing outside the scratch folder. Its deliberately absent scratch app database produces incomplete cost with a warning, not a complete dollar total. `score` times timeout and stalled runs to the real clock, so their minutes are wrong in a rehearsal.

### Starting a batch

1. Do the manual steps. The preflight prints them too:
   - In the Copilot app, make the batch owner (`--owner`, default `ncksol`) the default account. The projects the runner creates have no account of their own, so their sessions run as the default account, with its Memory setting, GitHub access and quota. Switch it back in the morning.
   - Turn Copilot Memory off at https://github.com/settings/copilot/features, signed in as that account.
   - Keep the laptop on AC power with the lid open. Don't log out, restart or quit the app.
   - Defer macOS updates and app updates for the night.
   - Leave nothing else heavy running, and don't use this account's Copilot for other work.
2. In the Copilot app, start a new session in your `ai_tools` project: a worktree on its own branch, not `main`. Select the agent `eval-runner` and autopilot mode, and send something like:

   > Create an overnight eval batch: variant wintermute-core, 3 runs. Copilot Memory is off.

   The driver runs `npm run batch -- init` with `--memory-off` only because your message says Memory is off. The preflight checks AC power, free disk space, the `gh` account and its `repo` and `workflow` scopes, API rate limits, Node 24, the app version (1.1.31 or later), every `~/.copilot/data.db` column the runner reads, that the app's default account is the owner, that no other batch is active, that `score` supports the runner, the agents under test, the results branch and git identity, and the notification topic. Any FAIL creates no batch.
3. Stay for provisioning and trust. The driver creates all run repos, clones and projects, then an idle session named `Trust <project>` for each project that needs trust. The driver output and the "Eval projects need trust" notification list each session's name, app link (`ghapp://sessions/<id>`) and clone path. These sessions appear in the sidebar **under the driver's session**, not under their projects. Open each link and trust the repository from that session's view. The project itself offers no Trust option. Do not send the trust sessions a prompt or start any work in them.
4. The runner reads `project_host_trust` for host `local` and waits up to **30 minutes from the first trust-list action**, after every idle trust session has been created. Slow session creation does not shorten that window. Only your action in the app grants trust; neither the runner nor the driver approves anything or writes to the app database. Once every project is trusted, the deadline no longer applies while the driver archives the idle sessions and runs the self-test in its permanent project. Wait for "self-test passed" before you leave. Missing trust, a trust-session cleanup failure or a failed self-test stops the batch before any eval run. The report lists the unused projects and repos.

Before creating an eval batch, preflight also checks the most recent earlier live batch under the selected `--batches-dir` that recorded at least one row. Empty or wholly void batches do not hide it; rehearsals and other batch roots are excluded. Every recorded run in that batch, calibration or scored, must exist in this checkout's `results.csv` by repo and run number. Missing rows stop `init`, naming the batch, its driver branch when the report records it, and the missing runs. Land the driver's results commits and update this checkout before retrying. This prevents repeated calibration without importing rows from batch state: `results.csv` remains the planner's only results input. If you deliberately abandoned that batch or dropped its rows after review, `--ignore-results-batch <id>` overrides only that named batch, prints a warning, and is saved in the new config. Self-test-only and dry-run batches skip this check.

To create the batch from a terminal instead, run `npm run batch -- init` in the driver's worktree; it asks you to confirm that Memory is off. Then send the driver `Run eval batch <id>.` To resume a stopped driver, for example after an app restart, send a new `eval-runner` session in the same worktree `Resume eval batch <id>.` The new driver takes over once the old driver's session has stopped; if the old session is still open, archive it first. If the runner can't tell whether the old driver is gone, `npm run batch -- take-over --batch <id>` releases the batch; only you run that.

### The self-test

After provisioning and trust, every batch runs a self-test. `npm run batch -- selftest` (or asking the driver for "an eval runner self-test") runs it alone, with no eval repos. It uses the default agent on `claude-sonnet-5.5` at `low`, never an orchestrator, in the permanent local git repo `~/orch-evals/eval-runner-selftest` with no GitHub remote (`<runs-dir>/eval-runner-selftest` with a custom `--runs-dir`). The runner creates it if missing, otherwise checks and reuses it without changing its files or history. Its project is looked up by path, never a hard-coded id. Trust it once through its idle trust session and keep it for later batches. It checks:

- the project exists, is trusted on `local`, and a detached `create_session` works;
- the kickoff arrives unchanged, with no `data.source` and no tag, so `score` sees it as started by you;
- the model and effort are the ones asked for;
- a shell command runs with nobody present: the session runs `pwd && echo eval-selftest-<nonce>`, a compound command that host policy doesn't approve on its own, with its shell tool (`bash`, or `powershell` on Windows), and the command completes and prints the marker on a line of its own. Another tool that merely carries the marker doesn't count;
- the session's log has no tool-permission request in manual mode, none pending and none denied. A session with allow-all permissions logs no permission request at all. A request left waiting for 30 seconds fails the self-test at once, without waiting for the 20-minute limit;
- an `ask_user` question is answered word for word with `answer_session_input`;
- the end is detected;
- the session has no creator link;
- the project runs as the batch owner (its Copilot account, else its GitHub account, else the app's default account, from `~/.copilot/data.db`);
- every `~/.copilot/data.db` lookup the runner uses answers for this session and project;
- no memories were loaded, which shows that Memory is off.

The driver has its own rule for the self-test: the response after the answered question is its final message, whatever it says.

### Tool permissions

A run must use tools with nobody present: no one is awake to approve a prompt, and no app tool can answer one. A session with allow-all permissions logs `session.permissions_changed` with `allowAllPermissions: true` and no permission requests. The app grants allow-all only to sessions in a project whose repository is trusted on this machine: it holds a session in an untrusted project at manual tool approval, whatever permission mode was asked for (its log says "Holding session at manual tool approval until its repository is trusted"). Only a person can trust a repository, in the app; no agent tool can. In manual permission mode, host policy approves some reads and single read-only commands such as `git status` within milliseconds, but a compound command, `npm test` or `archive_session` waits for a user, and in autopilot the runtime denies it (`decisionSource: "unattended_fallback"`). The `auto_approve` flag of a project in `~/.copilot/data.db` doesn't change this.

The batch provisions projects up front so you can trust them before leaving. Creating a project, removing it and re-adding its folder, or setting `auto_approve` does not grant trust. Open the named idle session and trust the repository from that session's view. The runner checks for a hash and acceptance time in `project_host_trust` for host `local`, read-only and one column per query. The app still decides whether its current configuration is trusted; the self-test's shell proof and the permission-prompt checks remain the safety net. No agent grants trust, changes app files or automates the app UI.

**Current tool contract (app 1.1.31):** `add_repository` replaces `create_project`. It registers the existing clone, not a persistent Project. The driver records the returned repository/container id with `--project-id`; `create_session` still takes that id as `project_id`. The app DB keeps its legacy names: a read-only schema check on 23 October 2026 found every column the runner and cleanup read, including `projects.main_repo_path`, `project_host_trust` and `workspaces`. Existing registrations still resolve through the path lookup. No new registration was made to verify the renamed tool's path route. A saved pending `create_project` action is mapped to `add_repository` on load, preserving its id, arguments and lost-result reconciliation. This does not bypass pin checks: an app or runner update still stops an old batch with changed pins; start a new batch rather than replacing those pins.

**Historical verification on app 1.1.30:** on 22 October 2026, the user trusted the permanent self-test repository from an idle session's view after re-adding the project through the app. A new interactive probe session then logged `allowAllPermissions: true`, ran a compound shell command, and logged no permission requests. At that point, trust from a session view on a project that `create_project` made had not been proven. End-to-end trust for a path registered by `add_repository` on 1.1.31 is also **not yet proven**; the trust wait and shell proof stop the batch safely if it does not work. Batch 20261021-2217 ran before these checks: all 15 runs stalled on permission prompts. Run 1 worked because its project was added and trusted by hand.

If a prompt appears during a batch anyway, the run is void and the batch stops (see **Blocked by a permission prompt** under [How a run goes](#how-a-run-goes)). Before the next batch, make sure the batch's projects will be trusted, and run the self-test alone (`npm run batch -- selftest`) to confirm it.

### In the morning

1. The batch has no deadline, so it may still be running. `npm run batch -- status --batch <id>` shows where it stands, and `npm run batch -- stop --batch <id>` starts no new run and lets the runs in progress finish. When the batch ends, your phone has the final notification. The report is `~/orch-evals/batches/<id>/report.md`; the driver prints it too.
2. Turn Copilot Memory back on, and switch the app's default account back if you changed it.
3. Archive the self-test sessions in the kept self-test projects. Run, child and trust sessions need no separate action if you will remove their projects through the cleanup checklist.
4. Review the flagged runs.
5. Land the results: the report lists the `results.csv` commits on the driver's branch, which the runner pushed. Open a pull request from that branch into `main`.
6. After reviewing the results, run `npm run batch -- cleanup --batch <id>` and follow [Cleaning up](#cleaning-up). It includes unused provisioned slots. Archive the logs with `--yes` before removing app projects; keep self-test projects. Cleanup is never automatic.

### Batch commands

| Command | What it does |
|---|---|
| `npm run batch -- init [--variants a,b \| --variants-file <manifest.json>] [--runs 3] [--parallel <n>] [--memory-off]` | Runs the preflight and creates a batch. `--parallel` defaults to the number of variants; `--parallel 1` runs one at a time. Other options: `--model`, `--effort`, `--context-tier`, `--owner`, `--self-test-model`, `--self-test-effort`, `--self-test-agent`, `--runs-dir`, `--batches-dir`, `--no-push`. |
| `npm run batch -- selftest [--memory-off]` | Creates a batch that only runs the self-test. |
| `npm run batch -- next --batch <id>` | The driver's loop: does what it can, then prints the next action as JSON. |
| `npm run batch -- record --batch <id> --action <id> ...` | Records an action's result. |
| `npm run batch -- status --batch <id>` | Shows the batch, its runs and any pending action. |
| `npm run batch -- stop --batch <id>` | Starts no new run; the runs in progress finish. |
| `npm run batch -- take-over --batch <id>` | For you only: releases a batch from a driver that is gone but that the runner can't confirm is gone. |
| `npm run batch -- report --batch <id>` | Prints the report from the current state. |
| `npm run batch -- cleanup --batch <id\|path\|latest\|all> [--yes] [--force] [--dropped <run-name> ...] [--accept-lost <run-name> ...]` | Inventories finished batches without changes; `--yes` verifies/refreshes archives and deletes eligible items. App removal is a checklist. `--force` bypasses only project presence; `--dropped` confirms a deliberate row drop; `--accept-lost` accepts one run's lost logs but keeps remaining session originals. See [Cleaning up](#cleaning-up). |
| `npm run batch -- alert --batch <id> --message <text>` | Sends a problem notification; the driver uses it when the runner keeps failing. |
| `npm run batch -- notify-test` | Sends a test notification. |
| `npm run batch -- rehearse` | Runs a stubbed batch in a scratch folder. |

`--batch` takes a batch id, a path, or `latest`. `init --dry-run` creates a batch that skips GitHub, for tests only: the driver refuses to drive it.

### What can't be automated

| Limit | Workaround |
|---|---|
| Copilot Memory can't be cleaned up between runs: there is no API, only the web settings. | Turn Memory off for the whole batch. The preflight asks you to confirm it, the self-test checks that no memories load, every run is checked for memory use, and the final notification reminds you to turn it back on. Batch results are "Memory off" runs; compare them with manual runs made the same way. |
| The driver can't archive detached sessions (`archive_session` refuses them). | The report lists the sessions to archive. The app's auto-clean also archives them after its set number of days. |
| There is no supported script API for deleting app projects or their sessions. | Manual `batch cleanup` first archives logs and records discovery, then prints an app checklist. Rerun after removing the listed run projects/sessions. It never edits `data.db` or uses internal IPC. |
| Tool-permission prompts and MCP elicitations have no answering tool. | You trust the pre-provisioned projects through their idle sessions before leaving (see [Tool permissions](#tool-permissions)); the self-test then proves unattended shell access. A permission prompt during a batch voids the run and stops the batch. An MCP elicitation is flagged, and the stall rule ends the run. |
| A question asked in plain text can only be answered with `send_session_message`, which the orchestrator sees as a message from another session. | The run is flagged. `score --answer-source` still counts the reply as a question and as blocked time. |
| The driver starts the runs, so the app records them as created by an agent. | Nothing reads that in a way that changes the run. The kickoff is otherwise the same as a typed one, and the self-test checks it. |
| An app restart or update stops every session, including the driver and the runs in progress. | The batch waits until you resume the driver, and nothing sends a notification meanwhile: missing run notifications are the sign. On resume, the runner reads `sessions.was_interrupted` in `~/.copilot/data.db` (read-only), voids those runs without scoring them, and later rounds replace them. Defer app updates for the night. |
| Behaviour with the screen locked is unverified. | Keep the lid open and the laptop on AC power. Sessions are background CLI processes, and the runner holds `caffeinate -is` for the whole batch. |
| The end of a run is the driver's judgment of the final report. | `score --end-at` pins the end to the report's exact timestamp, so the time the driver takes doesn't count. Timeout and stalled runs are scored within one poll (10 seconds) of the rule firing, or later while the runner is busy with another run of the round, for example scoring it. That delay adds to the run's minutes, which no time comparison uses. |
| The runner sees a session's log, not whether the session is busy. | Activity is a new event in any of the swarm's logs. A command that writes nothing to the log for 15 minutes while every other session is idle counts as a stall, where by hand you might see a busy session. Such a run gets an `open-tool-at-stall` flag. |

## Known limits

- Runs vary a lot. Three runs per variant may still be noisy.
- GitHub Actions queue time adds noise to merges that wait for CI.
- Batch runs side by side compete for the laptop's CPU, the GitHub account's API limits and Actions runners, and Copilot rate limits, so they may be slower than runs made one at a time. Compare runs made the same way; `--parallel 1` gives one-at-a-time runs.
- The seed app listens on port 3000 when `PORT` isn't set. If agents in two runs side by side start it that way, the second can't bind the port.
- An agent that searches the disk could find this kit in a local checkout of this repo.
- Merge conflicts in `src/routes.ts` and the README are deliberate: every feature adds routes and endpoint rows. They may cost more time than expected.

## Changing the kit

After any change, run from this folder:

```bash
npm test
npm run check
```

`npm run check` runs the kit's local acceptance checks, including the robustness suite on the reference, and prints one `PASS` or `FAIL` line per check. The real-log score check prints `SKIP` unless you run `node scripts/check-kit.ts --session <id>`; the kit tests still exercise scoring with synthetic whole-swarm logs. They also prove that a permissive parser passes all 65 gate tests but fails nine robustness cases without changing its score, and run a fully stubbed 12-attempt A/B/C calibration-and-pilot sequence without real app sessions or GitHub repos.

To run the acceptance suite on an app folder by hand:

```bash
npm run acceptance -- --app <dir> [--features <list>] [--only <v1|feature>] [--verbose]
```

The suite runs its test files one at a time. Each test starts the app on a port that no other process holds on `127.0.0.1`, `::1`, `0.0.0.0` or `::`, and calls it on the loopback address where it answers, so the app may listen on IPv4 or IPv6 loopback. If another process takes that port first, it retries on a new port. The harness has these time budgets, and a test that hits one fails:

- the app gets 10 seconds after start to answer `GET /health`;
- each request gets 30 seconds, including its response body;
- each suite test gets 60 seconds.

If you change `seed/docs/spec-v2.md`:

- copy it to `reference/docs/spec-v2.md` (`npm test` and `npm run check` check that the copies match);
- update the suite and the reference, so that every suite assertion still maps to a statement in the spec or in `seed/README.md`.

Old `results.csv` rows are then not comparable with new ones. Say so in their `note`.

If you change `kickoff.md`, keep it to a few plain-text lines. `npm test` and `npm run check` check that it:

- is at most 800 characters (`KICKOFF_MAX_CHARS` in `scripts/lib/kickoff.ts`);
- points at `docs/spec-v2.md`;
- shares no run of eight words and no whole line with the spec, and has no markdown heading or code fence;
- names no feature and gives no feature count;
- says nothing about the hidden suite, the reference, scoring or the kit.
