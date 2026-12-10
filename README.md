# agy-codex-review

English | [简体中文](./README.zh-CN.md)

An [Antigravity CLI (`agy`)](https://antigravity.google) plugin that runs OpenAI's official Codex reviews and coding tasks through a local MCP server (`codex-plugin-cc` v1.0.6).

## Features

- **Read-Only Code Review**: Runs OpenAI's native Codex reviewer against your current Git working tree or branch diff without modifying files.
- **Adversarial Review**: Supports `/codex:adversarial-review` with optional focus text to challenge design choices, assumptions, edge cases, and security risks.
- **Task Delegation & Thread Resume**: Supports `/codex:rescue` and `/codex` with `--resume` / `--resume-last` / `--fresh`, automatic resumable-thread detection per session, and per-task `--model` (including `spark`) / `--effort` overrides.
- **Foreground & Background Modes**: Supports `--wait` and `--background`. When neither flag is passed to a review, it inspects the diff size first and recommends the appropriate mode.
- **Job Management**: Track active and recent jobs (`/codex:status`), read full stored reports (`/codex:result`), and cancel running jobs (`/codex:cancel`). `/codex:status` keeps follow-up commands outside the table in a copy-friendly block so terminal line-wrapping never breaks commands.
- **Output Language Preference**: Choose the Codex result language in `/codex:setup` (`auto`, `en`, `zh-CN`, or custom; defaults to `auto`). Subsequent reviews, tasks, and `/codex:result` outputs follow the selected language.
- **Optional Stop-Time Review Gate**: Toggle `/codex:setup --enable-review-gate` / `--disable-review-gate` to automatically run a Codex review gate via `agy`'s `Stop` hook before finishing a turn.
- **Session Isolation**: Built-in `SessionStart` hook binds the active `agy` conversation ID to scope jobs and resumable Codex threads per session.

## Prerequisites

- [Antigravity CLI (`agy`)](https://antigravity.google)
- **Node.js** (`node` available in `PATH`)
- **OpenAI Codex CLI** installed and authenticated
- A **Git** repository

## Installation

### 1. Install the Plugin

Clone the repository directly into Antigravity's global plugins directory:

```bash
git clone https://github.com/HanryYu/agy-codex-review.git ~/.gemini/config/plugins/codex
```

Or install from a local clone via `agy`:

```bash
git clone https://github.com/HanryYu/agy-codex-review.git /tmp/agy-codex-review
agy plugin install /tmp/agy-codex-review
```

### 2. Optional: Enable Shortcuts

Enable `/review` as a shortcut for `/codex:review` and `/codex` as a write-enabled shortcut for `/codex:rescue`:

```bash
mkdir -p ~/.gemini/antigravity-cli/skills/review
cp ~/.gemini/config/plugins/codex/extras/agy-cli/skills/review/SKILL.md ~/.gemini/antigravity-cli/skills/review/SKILL.md
mkdir -p ~/.gemini/antigravity-cli/skills/codex
cp ~/.gemini/config/plugins/codex/extras/agy-cli/skills/codex/SKILL.md ~/.gemini/antigravity-cli/skills/codex/SKILL.md
```

### 3. Verify Setup

Start `agy` in any Git repository and run:

```text
/codex:setup
```

This checks whether the Codex CLI and authentication are ready and lets you choose the Codex result output language (`auto` by default, `en`, `zh-CN`, or custom). You can also set it directly via `/codex:setup --language <auto|en|zh-CN|...>`, or pass `--enable-review-gate` / `--disable-review-gate` to toggle the optional stop-time review gate for the current workspace.

## Usage

All commands are explicitly invoked as slash commands in `agy`:

| Command | Description |
| :--- | :--- |
| `/codex:review [options]` | Run a native read-only Codex review |
| `/codex:adversarial-review [options] [focus]` | Run an adversarial review with optional focus text |
| `/codex:rescue [options] [task]` | Send a task to Codex. Read-only by default; `--write` enables workspace edits. |
| `/codex [options] [task]` | Optional shortcut that allows workspace edits by default. Use `--read-only` to prevent edits. |
| `/codex:status [job-id] [options]` | Show active/recent jobs (`--all`, `--wait`, `--timeout-ms <ms>`, `--json`) with single-line copyable follow-up commands |
| `/codex:result [job-id]` | Show the full stored result of a completed job |
| `/codex:cancel [job-id]` | Cancel a running Codex job |
| `/codex:setup [options]` | Check Codex readiness, choose `--language <auto\|en\|zh-CN\|...>`, or toggle `--enable-review-gate` / `--disable-review-gate` |

### Common Options

- `--wait`: Run in the foreground and wait for the result directly.
- `--background`: Start in the background; check progress later with `/codex:status` and `/codex:result`.
- `--base <ref>`: Compare against a specific base branch or commit (e.g. `main`, `origin/main`).
- `--scope <auto|working-tree|branch>`: Select the review scope (default: `auto`).
- `-m, --model <model>`: Override the model for this run (tasks also support the `spark` alias for `gpt-5.3-codex-spark`).
- `--effort <level>`: Override reasoning effort for `/codex` or `/codex:rescue` (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`).
- `--resume` / `--resume-last` / `--fresh`: Continue the previous Codex task thread in this session (task text optional) or force a fresh thread. When omitted and a prior task thread exists in the current session, the plugin prompts you to choose.

> If neither `--wait` nor `--background` is provided to a review, the plugin inspects the diff first and recommends waiting for small changes (1–2 files and ≤ 100 lines) or running in the background for larger diffs.

Both `/codex` and `/codex:rescue` wait for the result unless you pass `--background`. Put flags before the task text. Use `/codex:status <job-id>` and `/codex:result <job-id>` for background tasks.

### Model Configuration

The plugin does not hardcode a model. By default, it inherits the model and reasoning settings from your local Codex CLI configuration (`~/.codex/config.toml`).

- **Change default model**: Edit `model` (and optionally `model_reasoning_effort`) in `~/.codex/config.toml`.
- **Tasks**: Use `--model <model|spark>` and/or `--effort <level>` before the task text in `/codex` or `/codex:rescue`. Effort levels are `none`, `minimal`, `low`, `medium`, `high`, and `xhigh`; available levels depend on the model.
- **Reviews**: Use `--model <model>` or `-m <model>` with `/codex:review` or `/codex:adversarial-review`.

### Examples

```text
# Review current changes (prompts for foreground or background)
/codex:review

# Review current branch against main in the background
/codex:review --background --base main

# Review with a specific model
/codex:review --model <model-name>

# Adversarial review with custom focus
/codex:adversarial-review --wait focus on auth checks and error handling

# Ask Codex to investigate without editing
/codex --read-only Explain why the tests fail

# Let Codex edit the workspace and return a background job ID
/codex --model spark --effort high --background Fix the failing tests

# Continue the previous Codex task thread in this session
/codex --resume Apply the second fix and rerun tests

# Check job status (with unwrapped copyable follow-up commands) and retrieve the report
/codex:status
/codex:status <job-id> --wait
/codex:result <job-id>

# Cancel an active job
/codex:cancel <job-id>

# Configure Codex output language (interactive prompt or direct flag)
/codex:setup
/codex:setup --language zh-CN
/codex:setup --language en
/codex:setup --language auto

# Toggle the optional stop-time review gate for this workspace
/codex:setup --enable-review-gate
/codex:setup --disable-review-gate
```

## License & Attribution

- Licensed under the **Apache License 2.0**. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
- Bundles unmodified upstream [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) (`v1.0.6`) under `vendor/codex-plugin-cc-v1.0.6/`.
