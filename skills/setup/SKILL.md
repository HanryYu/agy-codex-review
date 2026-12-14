---
name: setup
description: Check whether Codex is installed and authenticated, choose the default Codex model and output language, and optionally toggle the stop-time review gate. Use only when explicitly invoked.
disable-model-invocation: true
---

`/codex:setup [--model <auto|model>] [--language <auto|en|zh-CN|...>] [--enable-review-gate|--disable-review-gate] [--json]`

Call `mcp_codex_local_setup` with the argument tail unchanged (or `""`), the absolute workspace `cwd`, and the `conversation_id` from the Codex SessionStart hook if available.

- If the user passed `--model` / `-m`, `--language` / `--lang` / `-l`, `--enable-review-gate`, `--disable-review-gate`, or `--json`, return the tool output verbatim without asking extra questions.
- Otherwise (plain `/codex:setup` with no flags), inspect the current `output language` and `default model` reported in the setup output and use `ask_question` exactly once with two questions:
  1. **Output language**:
     - `Auto` (`auto` — follow the prompt/session language)
     - `English` (`en`)
     - `简体中文` (`zh-CN`)
     Put the currently active choice first with ` (Recommended)` (defaulting to `Auto (Recommended)` when set to `auto`).
  2. **Default Codex model**:
     - `Auto (Codex CLI default)` (`auto` — inherit `model` from `~/.codex/config.toml`)
     - `spark` (`spark` alias -> `gpt-5.3-codex-spark`)
     - If a custom default model is currently active (not `auto` and not `spark`), include it as an option.
     Put the currently active choice first with ` (Recommended)` (defaulting to `Auto (Codex CLI default) (Recommended)` when set to `auto`). Users can also enter any custom model name via `Other`.
  - If the user confirms choices, call `mcp_codex_local_setup` once with `--language <lang> --model <model>` (mapping `Auto` -> `auto`, `English` -> `en`, `简体中文` -> `zh-CN`, `Auto (Codex CLI default)` -> `auto`, or passing custom values verbatim) and return the final setup report verbatim.
  - If the user cancels, return the initial setup report verbatim.

Do not install software or change authentication automatically; preserve any installation or login guidance returned by Codex.
