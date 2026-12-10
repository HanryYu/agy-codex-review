---
name: status
description: Show active and recent Codex jobs for this repository, or the status of one job. Use only when explicitly invoked.
disable-model-invocation: true
---

`/codex:status [job-id] [--wait] [--timeout-ms <ms>] [--all] [--json]`

Call `mcp_codex_local_status` once with the arguments after `/codex:status` unchanged (or `""`), the absolute current workspace `cwd`, and the `conversation_id` from the Codex SessionStart hook if available. Do not inspect or track jobs yourself.

Return the tool output verbatim. Keep the compact Markdown status table free of follow-up commands and keep the trailing `text` code block unchanged so each follow-up command stays on its own unwrapped line for easy terminal copy-paste. Do not add extra prose or reformat commands into table cells.
