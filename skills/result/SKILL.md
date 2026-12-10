---
name: result
description: Show the full stored result for a completed Codex job. Use only when explicitly invoked.
disable-model-invocation: true
---

Call `mcp_codex_local_result` once with the arguments after `/codex:result` unchanged (or `""`), the absolute current workspace `cwd`, and the `conversation_id` from the Codex SessionStart hook if available.

If the tool output ends with `[codex-output-language: <lang>]`, remove that marker line and present the full stored result strictly in `<lang>` (verbatim if already in `<lang>`, or faithfully translated to `<lang>` while preserving all paths, line numbers, severity tags, errors, findings, code identifiers, and follow-up commands). Otherwise return its full output verbatim, including paths, line numbers, errors, findings, and follow-up commands. Do not apply fixes or substitute a local review.
