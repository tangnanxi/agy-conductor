<h1 align="center">agy-conductor</h1>

<p align="center"><b>English</b> · <a href="./README.zh-CN.md">简体中文</a></p>

<p align="center"><b>One primary agent to orchestrate them all.</b><br>Talk to Antigravity to delegate heavy coding to Codex CLI—backed by shared, low-token local Markdown memory and a mandatory review gate.</p>

<p align="center">Works with <b>Antigravity</b>, <b>Codex</b>, <b>Claude Code</b> and <b>Cursor</b>.</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D20-80abcf" alt="Node.js >= 20">
  <img src="https://img.shields.io/badge/MCP%20App%20%2B%20CLI-697e92" alt="MCP App + CLI">
  <img src="https://img.shields.io/badge/100%25%20Local--First-9ac7dc" alt="100% Local-First">
  <a href="https://github.com/tangnanxi/agy-conductor/stargazers"><img src="https://img.shields.io/github/stars/tangnanxi/agy-conductor?style=flat&amp;color=80abcf" alt="GitHub stars"></a>
</p>

<p align="center">
  <a href="docs/media/hero-architecture.jpg"><img src="docs/media/hero-architecture.jpg" width="760" alt="agy-conductor architecture: You talk to Antigravity (Orchestrator), which coordinates a 4-layer Project Board, isolated Codex CLI workers, and zero-token PostToolUse flow capture."></a>
</p>

<p align="center">
  <b>One conversation, zero context bloat, shared tribal knowledge.</b><br>
  <sub>Antigravity plans, delegates, and reviews diffs while local Markdown boards and passive hooks keep every CLI in sync. <a href="#orchestrate-codex-with-a-mandatory-review-gate">How it works</a></sub>
</p>

<p align="center"><a href="#install"><b>Install</b></a>: clone and run one setup command.</p>

If you juggle **Antigravity**, **Codex**, **Claude Code**, and **Cursor**, you constantly copy-paste requirements between windows, watch long chats bloat with tokens, and re-discover build or test commands that already worked in another session. **`agy-conductor`** connects them through a lightweight MCP App, local Markdown memory, and lifecycle hooks.

- **Minimal MCP surface.** Exposes only 3 core tools by default (`open_project_board`, `delegate_to_codex`, `sync_context_progress`) to keep token overhead near zero.
- **Mandatory review gate.** Codex runs in the background with offloaded logs; Antigravity inspects the diff and verifies the build before signing off.
- **Automatic session memory.** `SessionStart` hooks inject hard facts, redlines, current progress, and your last 5 verified commands (capped at 1,500 chars).
- **Zero-token passive capture.** `PostToolUse` hooks silently record working build, test, and deploy commands for reuse across Antigravity, Codex, and Claude Code.
- **100% local-first.** Everything lives in `~/.project-boards/` with automatic secret and path redaction—no relay server required.

## Install

**Prerequisites:** Node.js >= 20 and at least one supported client (**Antigravity**, **Codex**, **Claude Code**, or **Cursor**).

```bash
git clone https://github.com/tangnanxi/agy-conductor.git
cd agy-conductor
npm install
npm run setup
```

`npm run setup` builds the bundles, detects your local `node` path, and installs MCP configs and capture hooks for detected clients. Then refresh MCP Servers or restart your client:
- **Antigravity:** open **`agy-conductor`** from the right-sidebar `+` menu.
- **Codex Desktop:** enable the plugin and invoke tools directly or via `$pinboard`.

<details>
<summary><b>Target specific platforms &amp; smoke test</b></summary>

```bash
# Install only for specific clients
node scripts/install.mjs --target antigravity,codex

# List configured project boards
node dist/cli.mjs list

# Preview a Codex delegation without executing it
node dist/cli.mjs delegate --task "Inspect repository structure" --sandbox read-only --dry-run
```

</details>

## Orchestrate Codex with a mandatory review gate

<p align="center">
  <a href="docs/media/review-gate-workflow.jpg"><img src="docs/media/review-gate-workflow.jpg" width="760" alt="4-step delegation and mandatory review gate: Delegate, Isolated Run, Pending Review, and Verified Sign-Off."></a>
</p>

Keep your primary conversation focused on architecture, decomposition, and review—while offloading heavy coding, repo-wide scans, refactors, and test generation to local `codex exec` workers.

Just tell Antigravity:

> *"Have Codex refactor `src/auth` and add unit tests, then review the diff and verify the build before reporting back."*

Codex reads project context directly from disk, writes full terminal logs to `~/.project-boards/.runs/` (**zero main-session token pollution**), and returns a concise summary plus `git diff --stat` marked **`⏳ Pending Review`**. Antigravity verifies the diff and build before reporting done.

<details>
<summary><b>Built-in guardrails: blind review, async queueing, session resume &amp; effort control</b></summary>

- **Blind review & large-diff offloading:** Read-only code reviews (`sandbox: "read-only"`) default to `contextMode: "blind"`, passing only objective hard facts to avoid confirmation bias. When a run touches >=6 files, `delegate_to_codex` automatically recommends offloading diff review to a `read-only` + `blind` Codex reviewer worker.
- **Async queueing & parallelism:** `mode: "async"` is the default (returns `runId` immediately and serializes per workspace). Pass `serial: false` (`--parallel`) for concurrency, or `mode: "sync"` to wait.
- **Session persistence & forking:** Use `worker: "<name>"` + `resume: true` to reuse a worker's `session_id` without re-scanning the repo. Use `--fork --session <UUID|name>` (or `--resume --on-busy fork` + `--worktree`) to branch safely.
- **Effort control:** Tune speed vs. depth with `effort: "low" | "medium" | "high"`.

</details>

## Shared 4-layer project memory & one-click handoff

<p align="center">
  <a href="docs/media/four-layer-memory.jpg"><img src="docs/media/four-layer-memory.jpg" width="640" alt="agy-conductor MCP App sidebar panel showing Project Board hard facts, Rules & Redlines, Current Progress, and Automation Log."></a>
</p>

Every project channel lives in `~/.project-boards/<id>.md` with four structured layers—so any fresh Antigravity or Codex session gets up to speed in one click via **Copy Handoff** or **Summarize & Sync**.

| Layer | Contents | Update Semantics |
| :--- | :--- | :--- |
| **`📌 Project Board`** | Repo URLs, local paths, PIDs, domains, reference docs (**hard facts**) | Key-based upsert; unmentioned keys are never dropped |
| **`🧭 Rules & Redlines`** | Long-term engineering constraints & release gates | Topic-based `[Topic]` upsert; never overwritten by progress syncs |
| **`🚦 Current Progress`** | Goal, completed, in-progress, blockers, key decisions, next steps | Refreshed per milestone |
| **`⚙️ Automation Log`** | Codex delegations, deployments, script runs | Reverse-chronological append (retains latest 20 entries) |

## Passive command memory & cross-CLI history

`PostToolUse` hooks automatically capture working build, test, flash, and deploy commands—including commands that failed first and then succeeded—into `~/.project-boards/.verified-flows.json` with zero token cost. When a workflow fails, `agy-conductor history` searches your verified index and read-only session histories across **Codex, Claude Code, and Antigravity**.

```bash
# View captured verified commands
node dist/cli.mjs flows --category build

# Search past sessions across Codex, Claude Code, and Antigravity
node dist/cli.mjs history --query "test" --sources codex,claude,antigravity
```

## Pluggable cloud doc sync

Click **Sync to Cloud Doc** in the panel (or run `sync-cloud`) to publish a full board or a focused topic (e.g., change summary / postmortem) and auto-archive the link under `### 📚 Reference Docs`. **Feishu / Lark** works with zero config when `lark-cli` is logged in; any other platform (Notion, Yuque, internal Wiki) plugs in via a CLI template.

<details>
<summary><b>Configure a custom cloud doc provider (~/.project-boards/.sync-providers.json)</b></summary>

```json
{
  "defaultProvider": "my-wiki",
  "providers": {
    "my-wiki": {
      "label": "Internal Wiki",
      "bin": "my-wiki-cli",
      "createCmd": "my-wiki-cli create --title {{title}} --file {{file}}",
      "updateCmd": "my-wiki-cli update --id {{docId}} --file {{file}}"
    }
  }
}
```

Supported placeholders: `{{title}}`, `{{file}}`, `{{docId}}`, `{{docUrl}}`, `{{boardId}}`.

</details>

## Reference

<details>
<summary><b>CLI cheat sheet</b> (<code>agy-conductor</code> / <code>node dist/cli.mjs</code>)</summary>

```bash
# List all project boards
agy-conductor list

# Get board .md path and a ready-to-paste handoff prompt
agy-conductor path --board <id> --prompt

# Delegate to local Codex (async & workspace-serial by default)
agy-conductor delegate --board <id> --task "Audit and improve error handling" --worker audit --effort low --sandbox read-only --context-mode blind
agy-conductor delegate --board <id> --task "Add unit tests for the module above" --worker audit --resume --mode async

# Inspect background / historical worker status and summaries
agy-conductor workers --workspace /path/to/repo

# Summarize recent completed delegations (up to 200; aggregates token usage when available)
agy-conductor stats [--board <id>] [--conversation <id>] [--worker <name>] [--workspace <dir>] [--days <n>] [--json]

# Explicitly sync progress
agy-conductor progress --board <id> --goal "Finish integration" --completed "API endpoints" --next "Regression tests" --prompt

# Link multiple local repos / Git URLs to one board
agy-conductor link --board <id> --name "backend" --path "/path/to/backend" --git "https://github.com/org/backend"

# Query verified flows & cross-CLI history
agy-conductor flows --workspace /path/to/repo
agy-conductor history --query "build" --sources codex,claude,antigravity

# Sync board or a specific topic to cloud docs
agy-conductor sync-cloud --board <id>
agy-conductor sync-cloud --mode topic --board <id> --title "Postmortem" --content-file ./notes.md
```

</details>

<details>
<summary><b>MCP tools reference</b> (3 core tools by default · 12 with <code>AGY_FULL_MCP_TOOLS=1</code>)</summary>

**Default Core Tools (Always Exposed)**

| Tool | Purpose |
| :--- | :--- |
| `open_project_board` | Open the interactive Project Board MCP App panel |
| `delegate_to_codex` | Delegate tasks to local Codex CLI (`--worktree`, `blind`/`standard`/`full` context, log offloading, mandatory review gate) |
| `sync_context_progress` | Sync task progress with granular `upsertFacts`/`removeFacts` and `upsertConstraints`/`removeConstraints` |

**Extended Tools (`AGY_FULL_MCP_TOOLS=1`)**

| Tool | Purpose |
| :--- | :--- |
| `search_agent_history` | Query verified flows and search past Codex / Claude / Antigravity sessions |
| `link_project_to_board` | Attach multiple local paths and Git repos to a single board |
| `log_workflow_event` | Append a concise entry to `⚙️ Automation Log` |
| `sync_to_cloud_doc` | Publish the board or a topic to Feishu Docx / custom cloud doc CLI |
| `list_project_boards` / `get_project_board` / `save_project_board` / `bind_project_board` / `delete_project_board` | Board CRUD and conversation/workspace binding |

</details>

<details>
<summary><b>Storage, privacy &amp; build artifacts</b></summary>

- **100% Local-First:** All boards and indexes live in `~/.project-boards/` (override with `--data-dir` or `PROJECT_BOARD_DATA_DIR`). No third-party relay server.
- **Automatic Redaction:** Passive capture drops commands containing sensitive keywords (`password`, `token`, `secret`, `Bearer`, etc.) and redacts absolute paths to `<path>`.
- **Build Artifacts:** `npm run build` outputs three standalone bundles: `dist/server.mjs` (MCP Server), `dist/app.html` (MCP App UI), and `dist/cli.mjs` (CLI).

</details>

<p align="center">⭐ If that made you want to try it, <b>a star helps others find it.</b></p>
