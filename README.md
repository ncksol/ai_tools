# 🤖 ai_tools

> A growing collection of AI tools, skills, and prompts I've built and want to share.

This repo is where I park the AI-assistant tooling I find genuinely useful day to day — a set of opinionated **GitHub Copilot CLI skills** for pull request review, a couple of **custom agents** I reach for often, and now **plugins**, installable straight from this repo as a Copilot plugin marketplace. Expanding from there.

If something in here saves you ten minutes, it's done its job. ✨

---

## 📚 Table of contents

- [🤖 ai\_tools](#-ai_tools)
  - [📚 Table of contents](#-table-of-contents)
  - [🧰 What's inside today](#-whats-inside-today)
    - [Plugins](#plugins)
    - [Extensions](#extensions)
    - [Skills](#skills)
    - [Custom agents](#custom-agents)
  - [💡 Skills vs. agents](#-skills-vs-agents)
  - [📥 Install](#-install)
    - [Plugins (marketplace)](#plugins-marketplace)
    - [Option 1: Symlink (recommended — you get updates with `git pull`)](#option-1-symlink-recommended--you-get-updates-with-git-pull)
    - [Option 2: Copy](#option-2-copy)
    - [Option 3: Cherry-pick a single skill or agent](#option-3-cherry-pick-a-single-skill-or-agent)
  - [▶️ Use the skills](#️-use-the-skills)
  - [🗂 Repository layout](#-repository-layout)
  - [🛠 Authoring conventions](#-authoring-conventions)
  - [📄 License](#-license)

---

## 🧰 What's inside today

### Plugins

This repo is also a **Copilot CLI plugin marketplace** (`ai-tools`). Plugins are self-contained bundles of skills, agents and supporting scripts, installed as one unit.

| Plugin | What it does | Install |
|---|---|---|
| [`adr-authoring`](./ghcp/plugins/adr-authoring/README.md) | Writes evidence-led architecture decision records in **Microsoft Learn-inspired style**. Bundles an agent, a skill, a fixed template, four example pairs, structural validation, and fourteen evaluation briefs. Preserves accepted records and checks decision relevance and audience fit. | `copilot plugin install adr-authoring@ai-tools` |
| [`wintermute`](https://github.com/ncksol/wintermute) | **Moved to [ncksol/wintermute](https://github.com/ncksol/wintermute).** The `wintermute-core` orchestrator for the GitHub Copilot app and a watch-only dashboard for its swarms. This marketplace keeps a frozen 1.10.1 copy only so existing installs keep working; it gets no more updates. | `copilot plugin marketplace add ncksol/wintermute`, then `copilot plugin install wintermute@wintermute` |

`adr-authoring` is a documentation workflow, not a PR-review tool. Ask it to draft an ADR in chat, write an authorized Markdown file, or review an existing ADR. It records supplied decisions by default and recommends architecture only when explicitly asked. Its structural checks do not establish factual accuracy or model-output consistency.

`wintermute` now lives in its own repository and marketplace, [ncksol/wintermute](https://github.com/ncksol/wintermute), with its eval kit and design docs. If you installed it as `wintermute@ai-tools`, move to the new marketplace: stop any dashboard you started with `npm start`, run the commands below, then restart the Copilot app. Don't keep both installed. The [full steps](https://github.com/ncksol/wintermute/blob/main/plugin/README.md#moving-from-the-ai-tools-marketplace) are in its README.

```bash
copilot plugin marketplace add ncksol/wintermute
copilot plugin uninstall wintermute@ai-tools
copilot plugin install wintermute@wintermute
```

### Extensions

Session extensions run as code inside a Copilot session. They are not marketplace plugins: each one has its own install script that copies it into a session (or, where supported, the user extensions folder).

| Extension | What it does | Install |
|---|---|---|
| [`event-router`](./ghcp/extensions/event-router/README.md) | Watches Notification Center, Copilot activity, GitHub notifications, Azure DevOps PRs, an optional WorkIQ calendar delta and a local socket, and wakes one background watcher session when new work arrives. Read-only; the watcher checks each item at its source before acting. | `node ghcp/extensions/event-router/scripts/install.mjs --session <watcher id> --config <private config>`, then reload extensions in the watcher. |
| [`mcp-self-heal`](./ghcp/extensions/mcp-self-heal/README.md) | Exposes `mcp_reload` for targeted MCP restart/reload with async OAuth settlement polling, latch recovery via `oauth.probe` + `authenticationStateChanged`, and an optional zero-LLM-token idle keepalive timer. | `node ghcp/extensions/mcp-self-heal/scripts/install.mjs --session <session id>` (or `--user`, with optional `--config`), then reload extensions. |

### Skills

| Skill | What it does | When to invoke |
|---|---|---|
| [`strict-code-review`](./ghcp/skills/strict-code-review/SKILL.md) | Strict senior-engineer first-pass and follow-up review of a GitHub or Azure DevOps PR, a local branch, or a pasted diff. Its follow-up mode re-checks earlier findings, the author's pushback and the changes since. Inspection only — no comments posted, no threads resolved, no code changed. | `/strict-code-review <url>`, or "Do a strict review of my branch" |
| [`analyse-pr-feedback`](./ghcp/skills/analyse-pr-feedback/SKILL.md) | Triages reviewer comments into a decision table (agree / disagree / needs clarification) so you can reply intentionally. | "Analyse the feedback on `<url>`" |
| [`rereview-pr`](./ghcp/skills/rereview-pr/SKILL.md) | Alias for `strict-code-review`'s **follow-up mode**: were the earlier findings fixed, is the pushback valid, did the fixes break anything? Needs the current `strict-code-review` installed beside it. | `/rereview-pr <url>`, or "Re-review `<url>`" |
| [`storm-research`](./ghcp/skills/storm-research/SKILL.md) | Runs the Stanford **STORM** research method — five expert perspectives, a contradiction map, a synthesised briefing, and a self-critique — grounded in real web sources. Outputs a chat briefing plus an optional self-contained HTML report. Based on [this article](https://github.com/stanford-oval/storm) that turned [official repo](https://github.com/stanford-oval/storm) into a set of prompts. | "Research `<topic>` deeply" / "STORM `<topic>`". |

The three PR-review skills (`strict-code-review`, `analyse-pr-feedback`, `rereview-pr`) are **provider-neutral** — they work with both **GitHub** and **Azure DevOps** pull requests, and gracefully fall back to local branches or pasted diffs/feedback when remote access isn't available.

Those three are **safe by design**: they only inspect and report. They will not edit files, commit, push, post comments, resolve threads, approve, reject, merge, or close the PR.

[`storm-research`](./ghcp/skills/storm-research/SKILL.md) is a different kind of skill — grounded research, not code review. It reads from the web and writes to disk only when you explicitly accept its offer to save an HTML report.

### Custom agents

| Agent | What it does | How to invoke |
|---|---|---|
| [`andrej`](./ghcp/agents/andrej.agent.md) | Karpathy-flavoured coding guidelines: think before coding, simplicity first, surface tradeoffs, no speculative abstractions. Useful as a delegate for any non-trivial code change where you want a more careful, less eager collaborator. | Ask Copilot to delegate to the `andrej` agent, or wire it into your own workflows. |
| [`azure-arch-diagram`](./ghcp/agents/azure-arch-diagram.agent.md) | Expert Azure architecture diagram creator. Produces **editable draw.io (`.drawio`) files** as raw mxGraph XML, following Microsoft Azure Architecture Centre style guidelines — official Azure2 icons, directional arrows, grouping containers, and a consistent colour palette. Ships ready-made templates for system, network, data-flow, context, and deployment diagrams. | Ask Copilot to delegate to the `azure-arch-diagram` agent, e.g. "draw an Azure architecture diagram for…". |

#### Orchestrator agents (in the `wintermute` plugin)

The `wintermute-core` orchestrator and its `wintermute-peon` worker ship in the `wintermute` plugin, which has moved to [ncksol/wintermute](https://github.com/ncksol/wintermute). Install it from there; see [Plugins](#plugins) for how to move an existing install.

---

## 💡 Skills vs. agents

Both are markdown files the [GitHub Copilot CLI](https://docs.github.com/en/copilot/github-copilot-in-the-cli) loads on demand — they differ in *how* they're activated.

**Skills** live at:

```
~/.copilot/skills/<skill-name>/SKILL.md
```

The CLI auto-routes to a skill when the user's intent matches its `description`, and you can also invoke a skill by name with `/<skill-name>`. Each `SKILL.md` is markdown with a small YAML frontmatter block:

```yaml
---
name: my-skill
description: >-
  Use this skill when the user asks to ...
---

# My Skill

You are ...
```

**Custom agents** live at:

```
~/.copilot/agents/<agent-name>.agent.md
```

Agents aren't auto-routed the way skills are. They are either delegated to through Copilot's `task` tool (by you or by the model), where they run in their own context window, or selected as the session's main agent (`/agent`, `--agent`, or the app's composer). Frontmatter is usually just a short `description`; the body is the agent's system prompt:

```yaml
---
description: One-line description shown in the agent picker.
---

# My Agent

Behavioural rules, persona, and operating instructions go here.
```

An agent can also limit itself with a `tools` allowlist: the agent can't call tools that aren't on the list. The list also caps the built-in sub-agents it starts (`explore`, `task`, `research`, `rubber-duck`, `code-review`, `security-review`), which get at most the listed tools. `general-purpose` sub-agents and custom agents with their own `tools` list keep their tools. `wintermute-core` also lists shell, file, search and web tools, for the quick jobs it may do itself, and the app's `create_pull_request` and `update_pull_request` tools, for its own PR. It sets `disable-model-invocation: true`, so other agents can't start it as a sub-agent. `wintermute-peon` sets `user-invocable: false` and `disable-model-invocation: true`: it stays out of the agent picker and runs only as the agent of a child session that `wintermute-core` creates.

Rule of thumb: use a **skill** when the CLI should pick it up automatically from a user phrase, and an **agent** when you (or another agent) want to deliberately hand off a chunk of work to a specialist, or run a whole session under a fixed role.

---

## 📥 Install

Plugins install through the Copilot CLI. Skills and agents are plain files you symlink or copy into `~/.copilot/`.

### Plugins (marketplace)

```bash
copilot plugin marketplace add ncksol/ai_tools
copilot plugin install adr-authoring@ai-tools
copilot plugin list
```

To iterate on a plugin locally, register your clone as the marketplace instead and reinstall after each edit — Copilot caches installed components:

```bash
copilot plugin marketplace add ~/src/ai_tools
copilot plugin install adr-authoring@ai-tools
```

Direct installs from a repo, URL or local path (`copilot plugin install ./ghcp/plugins/adr-authoring`) still work, but the CLI marks them deprecated in favour of `plugin@marketplace`.

For the orchestrator agents and the swarm dashboard, install `wintermute` from its own marketplace, [ncksol/wintermute](https://github.com/ncksol/wintermute), not from `ai-tools`; its README has the install and update steps.

### Option 1: Symlink (recommended — you get updates with `git pull`)

```bash
git clone https://github.com/ncksol/ai_tools.git ~/src/ai_tools

# Skills
mkdir -p ~/.copilot/skills
for skill in ~/src/ai_tools/ghcp/skills/*/; do
  ln -sfn "$skill" ~/.copilot/skills/"$(basename "$skill")"
done

# Agents
mkdir -p ~/.copilot/agents
for agent in ~/src/ai_tools/ghcp/agents/*.agent.md; do
  ln -sfn "$agent" ~/.copilot/agents/"$(basename "$agent")"
done
```

To update, run `git -C ~/src/ai_tools pull`, then run both loops again. `git pull` updates the skills and agents you have already linked, but a new one needs a link of its own. The `-n` flag makes a rerun replace each existing link instead of creating a new link inside the folder it points to.

The loops cover the loose skills and agents only. The orchestrator agents come with the `wintermute` plugin; don't link them into `~/.copilot/agents/`, where they would show up as separate bare-named agents beside the plugin's `wintermute:` ones.

### Option 2: Copy

```bash
git clone https://github.com/ncksol/ai_tools.git
cp -R ai_tools/ghcp/skills/* ~/.copilot/skills/
cp    ai_tools/ghcp/agents/*.agent.md ~/.copilot/agents/
```

To update, run `git -C ai_tools pull`, then run both `cp` commands again. Always replace `strict-code-review` and `rereview-pr` together: the alias stops with `Review incomplete` if the `strict-code-review` beside it is missing or older.

### Option 3: Cherry-pick a single skill or agent

```bash
# A skill: download SKILL.md and every file it links to.
# strict-code-review, for example, also needs the files in its references/ directory.
# rereview-pr is an alias: fetch the current strict-code-review beside it.
base=https://raw.githubusercontent.com/ncksol/ai_tools/main/ghcp/skills/strict-code-review
for f in SKILL.md references/azure-devops.md references/checklist.md \
         references/github.md references/local.md references/pasted-diff.md \
         references/running-code.md references/multi-model.md \
         references/follow-up.md; do
  curl -fsSL --create-dirs "$base/$f" -o ~/.copilot/skills/strict-code-review/"$f"
done

# An agent
mkdir -p ~/.copilot/agents
curl -fsSL https://raw.githubusercontent.com/ncksol/ai_tools/main/ghcp/agents/andrej.agent.md \
  -o ~/.copilot/agents/andrej.agent.md
```

Don't fetch the orchestrator agents this way: `wintermute-core` starts its children as `wintermute:wintermute-peon`, an ID that only the `wintermute` plugin provides. Install the plugin instead.

Restart your Copilot CLI session and you're done.

---

## ▶️ Use the skills

Once installed, describe what you want and the CLI routes to the best match, or invoke a skill by name with `/<skill-name>`:

```text
> /strict-code-review https://github.com/acme/widgets/pull/482
  → runs strict-code-review on that PR

> Do a strict review of my current branch before I open a PR
  → activates strict-code-review

> The reviewer left a bunch of comments on PR 482 — help me triage them
  → activates analyse-pr-feedback

> I pushed fixes for the review comments on PR 482, can you re-review?
  → activates strict-code-review in follow-up mode (or rereview-pr, its alias)

> /strict-code-review Mode: follow-up https://github.com/acme/widgets/pull/482
  Earlier review: <paste the earlier report>
  → re-checks the earlier findings, the replies and the changes since that review
```

Pasted diffs, local branch names, and Azure DevOps URLs all work too.

For a PR URL, start the prompt with `/strict-code-review`. When many skills are installed, the CLI may describe only some of them to the model, so a prompt such as "Review this PR: `<url>`" can go to another review skill.

`strict-code-review` reads files from its `references/` directory while it runs, and `rereview-pr` reads `strict-code-review`'s files. In non-interactive runs (`copilot -p`), the CLI cannot ask for approval, so it refuses those reads unless you give it read access to the skill's resolved directory. Installed skills are often symlinks and the CLI checks the real path, so `--add-dir ~/.copilot/skills` is not enough:

```bash
copilot -p "<your request>" --add-dir "$(realpath ~/.copilot/skills/strict-code-review)"
```

Use the same `--add-dir` for `/rereview-pr`. Without that access, either skill stops with `Review incomplete` and says how to grant it.

To ask for a follow-up from another agent or a fresh session, name `strict-code-review` (or use `/rereview-pr`), write `Mode: follow-up`, and include the earlier report's text.

---

## 🗂 Repository layout

```
ai_tools/
├── README.md                          ← you are here
├── .github/
│   ├── copilot-instructions.md        ← guidance for Copilot working in this repo
│   └── plugin/
│       └── marketplace.json           ← makes this repo the `ai-tools` plugin marketplace
└── ghcp/                              ← GitHub Copilot CLI artefacts
    ├── extensions/
    │   ├── event-router/              ← session extension, copy-installed into one watcher session
    │   └── mcp-self-heal/             ← session extension exposing mcp_reload to refresh MCP OAuth tokens
    ├── skills/
    │   ├── strict-code-review/
    │   │   ├── SKILL.md
    │   │   └── references/            ← provider adapters, follow-up mode, review checklist, running-code and multi-model guides
    │   ├── analyse-pr-feedback/
    │   │   └── SKILL.md
    │   ├── rereview-pr/
    │   │   └── SKILL.md               ← alias for strict-code-review's follow-up mode
    │   └── storm-research/
    │       └── SKILL.md
    ├── agents/
    │   ├── andrej.agent.md
    │   ├── azure-arch-diagram.agent.md
    │   └── eval-runner.agent.md
    └── plugins/
        ├── adr-authoring/             ← self-contained plugin (own manifest, tests, LICENSE)
        │   ├── plugin.json
        │   ├── package.json
        │   ├── agents/                ← adr-writer.agent.md
        │   ├── skills/
        │   │   └── adr-write/         ← template, style, rubric, and examples
        │   ├── evaluations/           ← ten briefs and a repeatability procedure
        │   ├── scripts/               ← structural and packaging validators
        │   └── tests/
        └── wintermute/                ← frozen 1.10.1 copy for existing installs; moved to ncksol/wintermute
```

The top-level `ghcp/` namespace leaves room for more Copilot-CLI things later, and for sibling namespaces for other tools — `claude/`, `cursor/`, `prompts/`, etc. — as the collection grows.

Plugins are vendored **intact** under `ghcp/plugins/<name>/`: each keeps its own `plugin.json`, tests and LICENSE. The single marketplace manifest lives at the repository root and points at each plugin directory via its `source` field, so a plugin never carries its own `marketplace.json`.

---

## 🛠 Authoring conventions

The PR-related skills here all share the same shape so they feel like a coherent set rather than three random prompts. If you're contributing a new skill — or extending an existing one — please keep these in mind:

- **Frontmatter `name` matches the directory name** (kebab-case).
- **`description` is written for the router**, not the human reader. State *exactly when this skill should activate*, including the verbs a user is likely to say.
- **Safety rules up top.** Be explicit about what the skill must NOT do (edit, commit, push, post comments, approve, merge, …). Inspection-only skills are the default here.
- **Provider-neutral** for any PR/repo workflow: support GitHub *and* Azure DevOps, with adapters for local branches and pasted input.
- **Shared severity vocabulary**: `Critical | High | Medium | Low`.
- **Concrete commands, not vibes.** Show the exact `gh` / `az` invocations to use, including the GraphQL query for GitHub review-thread resolution state (REST doesn't expose it reliably).
- **Prescribed output format** — usually a markdown table — so results are skimmable and comparable across runs.
- **Forbid hallucination**: don't invent line numbers, don't claim a command ran when it didn't, don't claim surrounding code was inspected when only the diff was read.

The three existing `SKILL.md` files are the reference; copy their structure when adding a new one.

---

## 📄 License

MIT — do whatever is useful. Attribution is appreciated but not required.
