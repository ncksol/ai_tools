# Copilot Instructions

## Repository purpose

This repo is a personal collection of **GitHub Copilot CLI artefacts** authored by the user: skills, custom agents, and plugins. The repository is itself a Copilot plugin marketplace named `ai-tools`.

Most deliverables are markdown prompts loaded by the Copilot CLI at runtime — there is no application code, build, or lint configuration at the repository level. Individual plugins may vendor their own Node.js scripts and tests, and eval kits under evals/ have their own scripts and tests; those are the only things in the repo that are executed.

## Layout

- Skills: `ghcp/skills/<skill-name>/SKILL.md`, plus any supporting files it links to by relative path (for example `references/*.md`); `SKILL.md` says when to read each one
- Custom agents: `ghcp/agents/<agent-name>.agent.md` (single file, not a directory)
- Plugins: `ghcp/plugins/<plugin-name>/` (self-contained bundle). An Agent Plugins 1.0 plugin (a `plugin.json` with `$schema`) keeps its agents in `com.github.copilot/agents/<agent-name>.agent.md` and its skills in `skills/<skill-name>/SKILL.md` at the plugin root, with no `skills` field in `plugin.json`
- Marketplace manifest: `.github/plugin/marketplace.json` (repository root, one file for all plugins)
- Evals: `evals/<area>/<eval-name>/` (a self-contained eval kit with its own `package.json`, scripts, tests and runbook); the `wintermute` plugin's eval kit is `evals/wintermute/`

Current contents:

**Skills:**

PR-review skills (provider-neutral, inspection-only):

- `strict-code-review` — the strict reviewer for GitHub and Azure DevOps PR URLs, local branches and pasted diffs (inspection-only; it never posts comments or changes threads). It has two modes: a first review, and a follow-up that re-checks earlier findings, the author's replies and the changes since an earlier review. Its "Review mode" section picks the mode; the follow-up rules are in `references/follow-up.md`, which only follow-up runs load. Its provider adapters, trigger-based review checklist, and the rules for running code and for multi-model reviews are also in `references/`. Users can invoke it explicitly with `/strict-code-review`.
- `analyse-pr-feedback` — triage reviewer feedback into a decision table (analysis-only).
- `rereview-pr` — thin entry point for the follow-up mode of `strict-code-review`, kept so `/rereview-pr` and its description triggers keep working. It has no review rules of its own, and reports `Review incomplete` when the current `strict-code-review` is missing, unreadable or older.

Research skills:

- `storm-research` — Stanford STORM multi-perspective research (always grounded in real web sources; produces a chat briefing and, only when the user explicitly accepts, a self-contained HTML report).

**Agents** (loose files in `ghcp/agents/`):

- `andrej` — Karpathy-flavoured coding-discipline persona; behavioural rules to reduce common LLM coding mistakes.
- `azure-arch-diagram` — expert Azure architecture diagram creator; emits editable draw.io (`.drawio`) mxGraph XML following Microsoft Azure Architecture Centre style (official Azure2 icons, directional arrows, grouping containers, consistent colour palette).
- `eval-runner` — the driver of an overnight orchestrator-eval batch, run by the user in one app session in autopilot. It loops on `node scripts/batch.ts next`, which blocks until there is a step to take, and makes only the app-tool calls and judgments the runner script can't: repository registration, creation and archiving of its own idle trust sessions, detached eval `create_session` calls from exact arguments, answer-sheet replies, and judging answers and final reports. It relays the trust-session links and never grants trust or writes app state. Its `tools` allowlist is the shell tools, `view`, `grep`, `glob`, `add_repository`, `create_session`, `archive_session`, `get_session`, `answer_session_input`, `send_session_message`, `report_intent` and `task_complete`: no `task`, file-edit or memory tools. Registration uses only the existing clone's `path`, leaving `show_in_sidebar` unset; the returned id is recorded with `--project-id` and remains `create_session`'s legacy `project_id`. Starting the batch authorises these registrations. `disable-model-invocation: true` stops other agents starting it. It must never start an orchestrator outside the runner's eval `create_session` actions, message a run beyond those actions, or touch a run's child sessions.

**`wintermute` plugin agents** (in `ghcp/plugins/wintermute/com.github.copilot/agents/`; the runtime names them `wintermute:<name>`, for example `wintermute:wintermute-core`, and every reference that starts or matches one uses that ID):

- `wintermute-core` — the orchestrator: a session-level coordinator for the GitHub Copilot app, selected with `/agent` or the composer, that may do a quick job itself: one it can finish in about five tool calls or about two minutes, such as reading a file or log, a grep, `git`, `gh` or `az` status commands, one web fetch, a note in its session files folder, or a small edit (a few lines in one or two files) that it commits and pushes only on its own session branch. Everything else goes to nested child sessions, all run as `wintermute:wintermute-peon`: owner sessions for owned work (branch, PR, workstream) and one-off sessions for one-off jobs. It never starts sub-agents and has no `task`, `read_agent`, `write_agent` or `list_agents` tools. Children can't start agents either, so it plans all fan-out itself and handles their helper requests. It keeps plan state and a child-session registry in the session SQL database, and sets a model and reasoning effort on every child session from the tier table in its "Models and effort" section, which is the user's model policy. Its `tools` list gives it `view`, which a prompt rule limits to attachments, the file the user gives as the brief or spec, its own session files folder and the `wintermute-pr-commands` skill's references, plus shell, file edit, `grep`, `glob` and `web_fetch` tools, named as in `wintermute-peon`, plus the app's `create_pull_request` and `update_pull_request` tools, which a prompt rule limits to its own unit's PR, and no MCP tools. It never writes to a child's branch or worktree and never does reviews, claims checks, panels or second opinions itself. Owners keep the PR jobs that need their knowledge of the work (fixes, review comments, rebases, PR text, decisions); simple PR jobs (reading PR state and CI, merging after the go-ahead, retargets, re-queued builds, reviewers and labels) it does itself or gives to a Low-tier one-off session, through the PR service only and without deleting the source branch. Both agents use the `az` CLI for Azure DevOps, not the app's native PR tools, `az rest` or Agent merge unless the user asks, and load the plugin's `wintermute-pr-commands` skill once before Azure DevOps or GitHub PR work. Its own commits are a unit like any other, tracked in an `own_units` table and never in `children`: a PR from its own branch under the same go-ahead rules as a child's, with a claims check and a review from a vendor other than its own model's.
- `wintermute-peon` — the agent every child of `wintermute-core` runs as, set through `kickoff.agent: "wintermute:wintermute-peon"`. An explicit `tools` allowlist gives it shell (bash, and PowerShell on Windows), file, search, web, GitHub, PR, session-messaging, Copilot Browser (`browser-use/*`) and Computer Use (`computer-use/*`) tools, but no `task`, `create_session` or other tools to start sub-agents or sessions; it asks the orchestrator for a helper with a `needs_input` report. Its GitHub MCP tools are listed one by one, not as `github-mcp-server/*`, to leave out `assign_copilot_to_issue` and `request_copilot_review`, which hand work to other agents. `user-invocable: false` keeps it out of the agent picker, and `disable-model-invocation: true` stops `task` launches; neither blocks `kickoff.agent`. It sets no `model` or `reasoning-effort`, because `kickoff.model` and `kickoff.reasoning_effort` set them.
- The report-format block in `wintermute-core.agent.md` stays word for word the one in `wintermute-peon.agent.md`. Any edit to these two agents is a change to the `wintermute` plugin: bump its version, add a CHANGELOG entry, and run `npm test && npm run validate` from `ghcp/plugins/wintermute/`.
- The "Pinned models:" list, the tier table and the "Never use these:" list in the "Models and effort" section of `wintermute-core.agent.md` are copied word for word into `skills/wintermute-project/SKILL.md` of the `wintermute` plugin, and `npm run validate` fails when they differ. A change to any of them in `wintermute-core` copies it into the skill in the same PR. The pinned list names one exact model ID per family; moving to another model version is an explicit edit to it, with a plugin version bump and a CHANGELOG entry.

**Plugins:**

- `adr-authoring` — evidence-led ADR authoring in Microsoft Learn-inspired style. Bundles the `adr-writer` agent, `adr-write` skill, template, style profile, review rubric, four original example pairs, structural validators, and fourteen evaluation briefs. Writes authorized ADR files and separately requested supporting notes, preserves accepted records, and never mutates PRs. Decision relevance and audience fit are hard review gates; structural tests do not establish semantic quality or runtime consistency.
- `wintermute` — the `wintermute-core` orchestrator, its `wintermute-peon` worker and the watch-only dashboard for their swarms, released and updated as one plugin with one version and one `CHANGELOG.md`. Bundles the two agents above (`com.github.copilot/agents/`), a read-only engine over Copilot's local data (`engine/`), a loopback server shared on port 7927 (`server/`), a no-build UI (`ui/`) with a regular view in light and dark themes and a WebGL2 cockpit view, the canvas extension (`com.github.copilot/extensions/swarm-dashboard/`, canvas id `swarm-dashboard`), and a launcher, snapshot command, headless layout check, dev-only GPU frame-time test and validator (`scripts/`), and the reference-only `wintermute-pr-commands` skill (`skills/`): an index with `references/azure-devops.md` and `references/github.md`, which hold only tested PR commands and list the untested operations. The skill runs nothing and grants no permission. Two skills for Copilot app Projects sit beside it in `skills/`: `wintermute-project`, the rules for a Project's own coordinator, and `wintermute-project-worker`, the rules for its child sessions; `scripts/lib/validate-skills.mjs` checks them. The dashboard counts a session as an orchestrator by its agent ID, `wintermute:wintermute-core` or the bare `wintermute-core` (`ORCHESTRATOR_AGENTS` in `engine/model/forest.mjs`). No npm dependencies; the layout check needs a local Chrome, Chromium or Edge, and its optional WebKit mode uses Playwright installed outside the repository.

**Evals:**

- `orchestrator/expense-claims` — speed eval for orchestrator agents, with separate robustness and cost measurements. A run gives an orchestrator a fixed task (v2 of a small expense-claims API) in a fresh private repo, times it from the session's event log, and gates it on a hidden acceptance suite. Holds the v1 seed app, the v2 spec, the kickoff prompt and answer sheet, `acceptance/` and `robustness/` suites, a reference v2 implementation, `new-run` and `score` scripts, `results.csv`, and the overnight batch runner (`npm run batch`: `scripts/batch.ts` and `scripts/lib/batch/`). Robustness stays hidden like acceptance, runs after the score is saved, and never gates a run. A dated file in `pricing/` prices whole-swarm token usage; `results.csv` records cost, robustness and their provenance separately from the score. `variants/` holds pinned A/B/C alias snapshots, their shared worker and the `single-session` baseline agent (one session with no sub-agents or child sessions, for manual runs only), deliberately outside `ghcp/agents/`; only the user registers these files, and the kit never installs them. The runner plans and runs a batch of runs unattended with the `eval-runner` driver agent: it creates run repos, watches session logs, scores, immediately archives swarm logs and discovery under the batch's `sessions/` and `sessions.jsonl`, commits `results.csv` on the driver's branch, sends ntfy notifications (topic URL from a private file outside the repo) and writes a morning report, keeping all state in `~/orch-evals/batches/<id>/`. It reads `~/.copilot/data.db` read-only, one column per query. Only one batch is active per machine and only one driver runs a batch (kernel `flock` locks through `/usr/bin/lockf`, and a recorded owning session). `npm run batch -- rehearse` runs a stubbed batch with a fake app. Only `seed/` ever goes into a run repo. `npm run batch -- cleanup` is manual and dry-run by default: it verifies retained session archives; `--yes` refreshes changed logs or backfills legacy archives before deleting eligible recorded artifacts after safety checks. Missing evidence without a verified archive blocks deletion, even with `--force`; app removal stays a checklist and the app DB stays read-only. Runbook: `evals/orchestrator/expense-claims/README.md`, including "Overnight batches" and "Cleaning up".

The eval runner's `batch init` preflight requires every recorded row from the latest earlier live batch with rows in the selected batches root to exist in the current `results.csv`, preventing repeated calibration from unlanded driver results. Empty and rehearsal batches do not hide that batch. Only an explicit `--ignore-results-batch <id>` overrides missing rows for a deliberately abandoned batch; the planner still reads results only from `results.csv`.

Started eval runs that end without scoring also archive their logs at `void` or `done`. The lost-evidence cleanup block has two narrow exceptions: historical runs with matching deletion/absence receipts and no remaining artifacts report LOST as information; an explicit `--accept-lost <run> --yes` journals acceptance for that run identity and permits other eligible deletions while keeping session originals. Agents use this acceptance only when the user explicitly requests it for that run.

- `wintermute` — the eval kit for the `wintermute` plugin, which it reads from the same checkout: the in-container driver, the host side (`scripts/run-host.mjs`), the trace grader (`lib/trace.mjs` and `lib/policy.mjs`), comparisons, task instructions and seeds, kickoff prompts, and a public fixture task (`tasks/fixture/`) that is never scored. Hidden tests (`tasks/*/tests/`), reference solutions (`tasks/*/solution/`), baselines, results and transcripts are kept in a private holdout repository and never go into this one; only the fixture task has its own `tests/` and `solution/`. The grader encodes each plugin release's rules (`RELEASES` and `KNOWN_REFS` in `lib/policy.mjs`, with `ai_tools` commits, and the core agents in `test/fixtures/core-agent/`): a change to the tier table in `wintermute-core.agent.md`, or a new model family, leaves the affected checks incomplete until the grader encodes it. The `eval-validate` workflow runs the kit's unit tests and the fixture task on every PR, forks included, with a read-only token and no secrets. Runbook: `evals/wintermute/README.md`.

When adding a new skill, create `ghcp/skills/<kebab-name>/SKILL.md`. When adding a new agent, create `ghcp/agents/<kebab-name>.agent.md`; an agent that belongs to the orchestrator family goes in `ghcp/plugins/wintermute/com.github.copilot/agents/` instead. When adding a new plugin, see the plugin conventions below.

## Plugin conventions

Plugins are **vendored intact** under `ghcp/plugins/<plugin-name>/`. A plugin keeps its own `plugin.json`, `package.json`, tests, scripts, LICENSE and README. Treat a vendored plugin as a unit: when updating it from an upstream drop, replace the directory rather than hand-editing individual files, then re-apply the two repo-specific deltas below.

- **One marketplace manifest, at the repository root.** `.github/plugin/marketplace.json` lists every plugin, each with a `source` path pointing at its directory (e.g. `"./ghcp/plugins/adr-authoring"`). A plugin must **not** carry its own `marketplace.json`; delete it when vendoring. Copilot CLI only reads the manifest at the repository root.
- **`version` must match** between a plugin's `plugin.json`, its `package.json` and its entry in the root marketplace manifest. Every change under `ghcp/plugins/<name>/`, an agent prompt included, bumps that version in all three: installed copies get a change only through a new version. A plugin with a `CHANGELOG.md`, such as `wintermute`, also gets an entry for the new version.
- **Agent Plugins 1.0 plugins** (`plugin.json` with `"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"`) load agents only from `com.github.copilot/agents/`. A top-level `agents/` folder or an `agents` field in `plugin.json`, the legacy style `adr-authoring` uses, is ignored for them.
- **Skill and agent names inside a plugin stay namespaced to that plugin** (e.g. `adr-*` for `adr-authoring`) so they don't collide with the loose skills in `ghcp/skills/` or agents in `ghcp/agents/`. For agents, the runtime ID `<plugin>:<file-stem>` meets this rule (e.g. `adr-authoring:adr-writer`, `wintermute:wintermute-core`). Name a plugin agent by that ID wherever it is started or matched: `task` `agent_type`, `create_session` `kickoff.agent`, and the dashboard's agent lists. A bare name never resolves to a plugin agent, and a user or project agent with the same file stem loads beside it as a separate agent rather than shadowing it (checked on Copilot CLI 1.0.101-0). Skills are the other way round: the `skill` tool loads a plugin skill by its bare `name` (e.g. `adr-write`, `wintermute-pr-commands`), not `<plugin>:<name>` (checked on Copilot CLI 1.0.106), so the name prefix is what keeps it unique.
- Do **not** duplicate a plugin's skills or agents into `ghcp/skills/` or `ghcp/agents/`. A plugin ships as one installable unit.
- If a plugin has a validation script, it must check its entry in the root marketplace manifest, not a local one. See `ghcp/plugins/adr-authoring/scripts/validate-plugin.mjs`.

Install and validate a plugin with:

```bash
cd ghcp/plugins/<plugin-name>
npm test
npm run validate
```

Prefer `copilot plugin install <name>@ai-tools` over direct repo/URL/local-path installs; the CLI reports the latter as deprecated.

## SKILL.md conventions

Every `SKILL.md` must start with YAML frontmatter:

```yaml
---
name: <kebab-case-name>            # must match the directory name
description: >-
  <one paragraph describing exactly when this skill should activate;
  written so the CLI's skill router can match user intent>
---
```

The body is a prompt addressed to the future Copilot session ("You are…"), not human documentation.

**General conventions (every skill):**

- An explicit **Operating mode** section stating the skill's safety boundaries — what it must and must not do. The exact boundaries depend on the skill: the PR-review skills are strictly inspection-only; `storm-research` reads from the web and writes a report file only when the user explicitly accepts. Spell out whichever rules apply.
- A prescribed **Output format**, usually built around a markdown artifact (a decision/findings table for the review skills; a four-phase briefing for `storm-research`).
- Forbid hallucination: do not invent line numbers, sources, quotes, or results; do not claim a command or search ran when it didn't; do not claim surrounding code was inspected when only the diff was read.

**PR-review conventions (the `strict-code-review`, `analyse-pr-feedback`, `rereview-pr` family only):**

- A **Supported providers** section. These skills are provider-neutral and must support both **GitHub** (`github.com/.../pull/<n>`) and **Azure DevOps** (`dev.azure.com/.../pullrequest/<id>` and `*.visualstudio.com/.../pullrequest/<id>`).
- Separate **provider adapter** sections, in `SKILL.md` or in supporting files it links to, with the exact CLI commands to use:
  - GitHub: `gh pr view`, `gh pr diff`, `gh api repos/.../pulls/...`, and a GraphQL query for `reviewThreads` (REST does not reliably expose thread resolution state).
  - Azure DevOps: `az repos pr show`, `az repos pr work-item list`, `az repos pr policy list`, and `az devops invoke --area git --resource pullRequestThreads ... --api-version 7.1`.
- A working-tree safety check: run `git status` first; if the tree is not clean, do **not** check out the PR — fall back to remote metadata + diff.
- Shared **Severity** scale: `Critical | High | Medium | Low` (use the same wording across the review skills).
- Adapter sections for `Local branch` and `Pasted diff/feedback` so the skill works without network access.

`rereview-pr` meets the general and PR-review conventions by delegation: it loads `strict-code-review`'s follow-up mode and adds no rules, sections or adapters of its own. Put follow-up rules in `strict-code-review`, not in the alias.

When extending an existing skill, keep that skill's established section ordering and vocabulary so the family stays consistent. Do **not** bolt PR-review machinery (provider adapters, PR safety rules) onto a non-PR skill such as `storm-research`.

## Agent file conventions

Agent files (`ghcp/agents/<name>.agent.md`, or `com.github.copilot/agents/<name>.agent.md` inside an Agent Plugins 1.0 plugin) are simpler than skills:

- Single file, no enclosing per-agent directory.
- Frontmatter contains `description:` (a short line shown in the agent picker — not a router intent string). Add other fields only when the agent needs them, as `wintermute-core.agent.md` does for a session-level agent with hard limits: `name`, a `tools` allowlist (the agent can't call unlisted tools; app tools such as `create_session` are listed by bare name), `include-custom-instructions: true`, and `disable-model-invocation: true` (stops other agents starting it as a sub-agent). A helper agent that only other agents start through `task` sets `user-invocable: false` and must not set `disable-model-invocation: true`, which blocks `task` launches. A helper that runs only as a child session's agent through `kickoff.agent`, such as `wintermute-peon`, sets both: neither blocks `kickoff.agent`. An agent can also set a default `model` (one ID, or a list tried in order) and `reasoning-effort`; a `model` or `reasoning_effort` on the `task` call overrides them.
- A `tools` allowlist also caps the built-in sub-agents the agent starts (`explore`, `task`, `research`, `rubber-duck`, `code-review`, `security-review`): `*` becomes the agent's own list, and `explore`'s fixed list is cut to the tools also on the agent's list (empty for a list with no file tools). `general-purpose` and custom agents with their own `tools` list keep their tools. This was checked on Copilot CLI 1.0.95-3, is not documented, and may change. In a `tools` list, name `grep`, `glob` and `web_fetch` directly: the `search` and `web` aliases match nothing in the CLI, and unknown names are dropped silently.
- Body is the agent's system prompt: persona, behavioural rules, operating mode. No mandatory sections.

## Authoring rules specific to this repo

- The **PR-review skills** are inspection-and-reporting only: they must never edit, commit, push, or otherwise mutate a PR. Other skills may write output when the user explicitly asks for it — e.g. `storm-research` writes its HTML report only after the user accepts the offer. Do not add a skill that mutates a PR. The one exception is the `wintermute` plugin's `wintermute-project` and `wintermute-project-worker` skills: like the `wintermute-core` and `wintermute-peon` agents, they may open, publish and merge a PR, but only after the user's explicit go-ahead for that PR, given in the Project's conversation or as a standing delegation that the user gave directly there. A memory, a report, a summary or SQL state never grants it. They may also push assigned work, including fixes and rebases, to the branch of a PR their unit owns, as `wintermute-peon` does. The PR-review skills stay inspection-only, and no other skill may mutate a PR.
- Do **not** instruct any skill to invoke GitHub's native Copilot PR reviewer.
- Do not invent line numbers or sources, claim commands ran when they didn't, or claim surrounding code was inspected when only the diff was read — these prohibitions are repeated across skills and must be preserved.
- Prefer `gh` CLI and `az` CLI commands over raw HTTP. When REST is insufficient (e.g., review thread resolution), use `gh api graphql` as shown in `strict-code-review/references/github.md`.

## Working in this repo

- Skills and loose agents in `ghcp/agents/` have nothing to build, test, or lint. Validation = read the changed `SKILL.md` / `.agent.md` and any supporting files it links to, and confirm frontmatter parses, links resolve and the structure matches the conventions above.
- Plugins **do** have tests. After touching anything under `ghcp/plugins/<name>/` or the root `.github/plugin/marketplace.json`, run `npm test && npm run validate` from that plugin's directory. That includes any edit to the orchestrator agents in `wintermute`.
- For `wintermute`, also run `npm run check:layout` from its directory after any change under `ui/`; every view and every cockpit state must report 0 issues.
- Eval kits have tests. After touching anything under `evals/orchestrator/expense-claims/`, run `npm test && npm run check` from that directory. `npm run check` runs the kit's local acceptance checks. After touching anything under `evals/wintermute/`, run `npm test && node scripts/oracle.mjs fixture` from that directory.
- Agents run `npm run batch -- cleanup` with `--yes` or `--force` only when the user explicitly asks for that action for that batch. Cleanup is a manual option after results review, never an automatic follow-up to an eval.
- Orchestrator eval runs are top-level sessions. The user starts them, or the `eval-runner` driver starts them as detached top-level sessions (`create_session` with `detached: true`) in an overnight batch the user launched. Never start one as a child session, never start one any other way, and never create a run repo (`new-run` without `--dry-run`) without the user's approval; launching a batch is that approval for the batch's runs.
- Commits in this repo follow the user's global policy (no `Co-authored-by` trailers).
