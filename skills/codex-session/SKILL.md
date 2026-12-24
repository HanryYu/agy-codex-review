---
name: codex-session
description: Start, resume, and inspect persistent Codex conversations programmatically (with model/effort/sandbox/approval controls, codex://threads/<threadId> deep links, structured JSON output, and full MCP tool call payloads) from agy or omp. Use whenever asked to open a new Codex chat/session, continue a Codex thread, configure Codex turn parameters, read Codex thread history, or inspect Codex MCP servers and MCP tool call results.
---

# Codex Session Control (`agy` & `omp`)

Create persistent Codex conversations, continue existing threads, inspect Codex MCP servers, and read structured turn outputs (including `finalMessage`, `deepLink`, and full `mcpToolCalls` payloads).

## Choose the Transport

1. **In `agy` (preferred when `codex_local` MCP is loaded)**:
   Call the MCP tools directly:
   - `mcp_codex_local_run_turn`
   - `mcp_codex_local_read_thread`
   - `mcp_codex_local_list_mcp_servers`
2. **In `omp` or any shell environment without `codex_local` MCP**:
   Run the bundled CLI (identical JSON output schema):
   ```bash
   node ~/.gemini/config/plugins/codex/scripts/codex-session-cli.mjs <command> [options]
   ```
   (If working directly inside the plugin repo, `/Users/henry/Developer/Plugins/agy-codex-review/scripts/codex-session-cli.mjs` is the same script.)

---

## 1. Start or Continue a Codex Conversation (`run_turn` / `run-turn`)

Creates a **persisted** Codex thread by default (`ephemeral: false`), runs one turn, and returns structured JSON. Pass `thread_id` to continue an existing thread.

### Parameters

| MCP Parameter | CLI Flag | Type / Values | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `cwd` | `--cwd` | absolute path | *required* (CLI defaults to `$PWD`) | Workspace directory for Codex |
| `prompt` | `--prompt` / `--prompt-file` | string (CLI: `-` for stdin) | *required* | Instruction sent to Codex for this turn |
| `thread_id` | `--thread-id` | string | `null` (new thread) | Existing Codex thread ID to resume/continue |
| `thread_name` | `--thread-name` | string | Auto-generated from prompt | Title shown in Codex history / Desktop App (new threads only) |
| `model` | `--model` | string (`spark` alias supported) | Plugin default → `~/.codex/config.toml` | Model override (`spark` maps to `gpt-5.3-codex-spark`); works on both new and resumed turns |
| `effort` | `--effort` | `none` \| `minimal` \| `low` \| `medium` \| `high` \| `xhigh` | Codex default | Reasoning effort override |
| `sandbox` | `--sandbox` | `read-only` \| `workspace-write` \| `danger-full-access` | `read-only` | Filesystem/execution sandbox for Codex |
| `approval_policy` | `--approval-policy` | `never` \| `on-request` \| `untrusted` | `never` | Approval handling (`never` avoids blocking headless runs) |
| `ephemeral` | `--ephemeral` | boolean | `false` | Set `true` to skip persisting to `~/.codex/sessions/` (disables App deep link) |
| `open_in_app` | `--open-in-app` | boolean | `false` | When `true` (and not ephemeral), runs `open codex://threads/<threadId>` after the turn finishes |
| `output_schema` | `--output-schema` | JSON Schema object (CLI: JSON or `@file.json`) | `null` | Constrains Codex's `finalMessage` to match the JSON Schema |
| `timeout_ms` | `--timeout-ms` | positive integer | none | Interrupts the turn and fails if exceeded |

### Return Payload (JSON)

```json
{
  "threadId": "01a29bc6-...",
  "turnId": "01a29bc7-...",
  "threadName": "Session title",
  "ephemeral": false,
  "deepLink": "codex://threads/01a29bc6-...",
  "resumeCommand": "codex resume 01a29bc6-...",
  "openInApp": { "attempted": true, "opened": true, "deepLink": "...", "error": null },
  "status": "completed",
  "finalMessage": "...",
  "messages": [{ "id": "...", "threadId": "...", "phase": "final_answer", "text": "..." }],
  "mcpToolCalls": [
    {
      "id": "...",
      "server": "server_name",
      "tool": "tool_name",
      "status": "completed",
      "arguments": {},
      "result": { "content": [], "structuredContent": null, "_meta": {} },
      "error": null,
      "durationMs": 123,
      "mcpAppUi": null,
      "readOnlyHint": true,
      "progress": [],
      "threadId": "...",
      "turnId": "..."
    }
  ],
  "commandExecutions": [],
  "fileChanges": [],
  "reasoningSummary": [],
  "error": null,
  "stderr": null
}
```

---

## 2. Read a Persisted Thread (`read_thread` / `read-thread`)

Reads metadata, turns, messages, and all recorded `mcpToolCalls` from an existing Codex thread (automatically falls back to `thread/items/list` for paginated threads).

| MCP Parameter | CLI Flag | Type | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `cwd` | `--cwd` | absolute path | *required* | Workspace directory |
| `thread_id` | `--thread-id` | string | *required* | Codex thread ID to read |
| `turn_id` | `--turn-id` | string | `null` | Optional filter to a single turn |
| `include_turns` | `--no-turns` (inverts) | boolean | `true` | Include full turn items from rollout history |

---

## 3. List Configured Codex MCP Servers (`list_mcp_servers` / `list-mcp-servers`)

Inspects MCP servers loaded by Codex, including `authStatus`, `runtimeStatus`, `httpUrl`, `tools`, `toolsError`, and `resources`.

| MCP Parameter | CLI Flag | Type | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `cwd` | `--cwd` | absolute path | *required* | Workspace directory |
| `server_name` | `--server-name` | string | `null` | Filter to a single server name |
| `thread_id` | `--thread-id` | string | `null` | Reuse an active thread's MCP connection |
| `detail` | `--detail` | `full` \| `toolsAndAuthOnly` | `full` | Inventory detail level |

---

## Common Recipes

### Start a fresh persistent conversation & open in Codex App
- MCP: `run_turn({ cwd, prompt, thread_name: "Investigate auth bug", model: "spark", effort: "low", open_in_app: true })`
- CLI:
  ```bash
  node ~/.gemini/config/plugins/codex/scripts/codex-session-cli.mjs run-turn \
    --cwd "$PWD" \
    --thread-name "Investigate auth bug" \
    --model spark \
    --effort low \
    --open-in-app \
    --prompt "Inspect src/auth.ts and summarize the token refresh path."
  ```

### Continue the same thread with write access
- Pass `thread_id` from the previous response with `sandbox: "workspace-write"` (and optionally a different `model` or `effort`).

### Enforce structured JSON output from Codex
- Pass `output_schema` (a JSON Schema object) to `run_turn`; parse `JSON.parse(result.finalMessage)`.

### Inspect MCP tool invocations
- Check `list_mcp_servers` first to verify server availability and tool names.
- Run `run_turn` with a prompt that exercises the target MCP tool, then assert on `result.mcpToolCalls` (`server`, `tool`, `status`, `arguments`, `result.content`, `result.structuredContent`, `result._meta`, `error`).

---

## Notes & Caveats

- **Codex Desktop App visibility**: New threads are persisted (`ephemeral: false`) and openable via `deepLink` (`codex://threads/<threadId>`), `open_in_app: true`, `Cmd+K` search in Codex App, or `codex resume <threadId>`. Because Codex Desktop App runs its own internal app-server, its sidebar may not live-refresh externally created threads until opened via deep link or restarted.
- **Model precedence**: Explicit `model` parameter > `/codex:setup --model` plugin preference > `~/.codex/config.toml` default.
- **Avoid concurrent writes**: Do not drive the same `thread_id` simultaneously from both this tool and the Codex Desktop App UI.
