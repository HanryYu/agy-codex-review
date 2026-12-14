---
name: codex
description: Send a task directly to Codex with workspace edits enabled by default. Use only when explicitly invoked.
disable-model-invocation: true
---

`/codex [--background|--wait] [--resume|--resume-last|--fresh] [--model <model|spark>] [--effort <none|minimal|low|medium|high|xhigh>] [--read-only] [task]`

Use `mcp_codex_local_rescue_write` by default so Codex can edit the workspace. Use `mcp_codex_local_rescue` instead if the user supplies the leading `--read-only` flag. A leading `--write` is optional and redundant; if both `--write` and `--read-only` are present, use `mcp_codex_local_rescue`.

Pass the raw argument tail after `/codex` unchanged as `arguments` (or `""`), the active workspace's absolute path as `cwd`, and the exact `conversation_id` from the Codex SessionStart hook if available. Do not rewrite flags or task text. If no task text was provided and neither `--resume` nor `--resume-last` was set, ask what Codex should do.

If the tool returns `{"action":"choose-thread", ...}`, use `ask_question` exactly once with `Continue current Codex thread` and `Start a new Codex thread`. Put `Continue current Codex thread` first with ` (Recommended)` when the request clearly continues prior work (such as "continue", "keep going", "resume", "apply the top fix", or "dig deeper"); otherwise put `Start a new Codex thread` first with ` (Recommended)`. Then call the same tool again with `--resume ` or `--fresh ` prepended to the same raw `arguments`. If the user cancels, stop.

Use agy's MCP permission prompt if shown. Do not run Bash, do the task yourself, or substitute another model. If the tool output ends with `[codex-output-language: <lang>]`, remove that marker line and present the output strictly in `<lang>` (verbatim if already in `<lang>`, or faithfully translated to `<lang>` while preserving code identifiers, file paths, and commands). Otherwise return the companion's output verbatim. If a task is queued, show its job ID and `/codex:status <job-id>` without waiting for completion; `/codex:result <job-id>` returns the stored result.
