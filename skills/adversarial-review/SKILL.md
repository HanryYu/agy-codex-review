---
name: adversarial-review
description: Run an adversarial read-only Codex review on local Git changes or a GitHub PR URL to challenge design choices, assumptions, and tradeoffs. Use only when explicitly invoked.
disable-model-invocation: true
---

`/codex:adversarial-review [--wait|--background] [--base <ref>] [--scope auto|working-tree|branch] [-m|--model <model>] [https://github.com/owner/repo/pull/123] [focus ...]`

Call `mcp_codex_local_adversarial_review` with the complete argument tail after `/codex:adversarial-review` as `arguments`, unchanged, including flags, quotes, GitHub PR URLs (which work even outside that repository), and focus text. Use the absolute current workspace `cwd` and the exact `conversation_id` from the Codex SessionStart hook, if present.

If `--wait` or `--background` was supplied, the tool runs that mode without asking. Otherwise call with `mode: "inspect"`. If it returns `choose-mode`, use `ask_question` once with `Wait for results` and `Run in background`; put the tool's recommendation first and append ` (Recommended)` to that label. Then call with the same arguments and the chosen `mode: "wait"` or `"background"`. If the user cancels, stop. If the tool says there is nothing to review, report that and stop.

If the tool output ends with `[codex-output-language: <lang>]`, remove that marker line and present the report strictly in `<lang>` (verbatim if already in `<lang>`, or faithfully translated to `<lang>` while preserving all severity tags, file paths, line numbers, code identifiers, commands, and findings). Otherwise return the official tool output verbatim, including the background-start message or any errors. Do not wait on a background job, review the code yourself, or edit files.
