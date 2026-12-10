---
name: setup
description: Check whether Codex is installed and authenticated, choose the Codex output language, and optionally toggle the stop-time review gate. Use only when explicitly invoked.
disable-model-invocation: true
---

`/codex:setup [--language <auto|en|zh-CN|...>] [--enable-review-gate|--disable-review-gate] [--json]`

Call `mcp_codex_local_setup` with the argument tail unchanged (or `""`), the absolute workspace `cwd`, and the `conversation_id` from the Codex SessionStart hook if available.

- If the user passed `--language` / `--lang`, `--enable-review-gate`, `--disable-review-gate`, or `--json`, return the tool output verbatim without asking extra questions.
- Otherwise (plain `/codex:setup` with no flags), inspect the current `output language` reported in the setup output and use `ask_question` exactly once to let the user choose the Codex result output language:
  - `Auto` (`auto` — follow the prompt/session language)
  - `English` (`en`)
  - `简体中文` (`zh-CN`)
  Put the currently active choice first with ` (Recommended)` (defaulting to `Auto (Recommended)` when set to `auto`).
  - If the user selects an option (or enters a custom language), call `mcp_codex_local_setup` again with `--language <value>` (mapping `Auto` -> `auto`, `English` -> `en`, `简体中文` -> `zh-CN`, or passing a custom language as-is) and return the final setup report verbatim.
  - If the user cancels, return the initial setup report verbatim.

Do not install software or change authentication automatically; preserve any installation or login guidance returned by Codex.
