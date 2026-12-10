---
name: rescue
description: Send an implementation, debugging, or follow-up task directly to Codex. Use only when explicitly invoked.
disable-model-invocation: true
---

`/codex:rescue [--background|--wait] [--resume|--resume-last|--fresh] [--model <model|spark>] [--effort <none|minimal|low|medium|high|xhigh>] [--write] [task]`

Use `mcp_codex_local_rescue` by default (read-only). Use `mcp_codex_local_rescue_write` only if the user supplies the leading `--write` flag; that tool lets Codex edit the workspace. If the request needs edits but lacks `--write`, ask the user to rerun with `--write` instead of granting write access yourself.

Parse leading control flags before the task text and do not include them in `prompt`:
- `--background` sets `background: true`; `--wait` (or omitting both) waits in the foreground.
- `--resume` or `--resume-last` sets `resume: "resume"` (an empty `prompt` is allowed to continue the last thread).
- `--fresh` sets `resume: "fresh"`. If both `--resume`/`--resume-last` and `--fresh` are passed, ask which one the user wants.
- `-m <model>` or `--model <model>` sets `model` (including the `spark` alias); `--effort <level>` sets `effort`. Omit either field if not supplied; never infer a value. If a flag is missing its value, ask before calling the tool.

Pass the remaining task text unchanged as `prompt` (or `""` when `resume: "resume"` with no text). Use the active workspace's absolute path as `cwd` and the exact `conversation_id` from the Codex SessionStart hook if available. If no task text was provided and neither `--resume` nor `--resume-last` was set, ask what Codex should do.

If neither `--resume`/`--resume-last` nor `--fresh` was passed, omit `resume` on the first call. If the tool returns `{"action":"choose-thread", ...}`, use `ask_question` exactly once with `Continue current Codex thread` and `Start a new Codex thread`. Put `Continue current Codex thread` first with ` (Recommended)` when the request clearly continues prior work (such as "continue", "keep going", "resume", "apply the top fix", or "dig deeper"); otherwise put `Start a new Codex thread` first with ` (Recommended)`. Then call the same tool again with `resume: "resume"` or `resume: "fresh"`. If the user cancels, stop.

Use agy's MCP permission prompt if shown. Do not run Bash, do the task yourself, or substitute another model. If the tool output ends with `[codex-output-language: <lang>]`, remove that marker line and present the output strictly in `<lang>` (verbatim if already in `<lang>`, or faithfully translated to `<lang>` while preserving code identifiers, file paths, and commands). Otherwise return the companion's output verbatim. If a task is queued, show its job ID and `/codex:status <job-id>` without waiting for completion; `/codex:result <job-id>` returns the stored result.
