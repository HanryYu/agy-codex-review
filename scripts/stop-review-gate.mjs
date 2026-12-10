import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig } from '../vendor/codex-plugin-cc-v1.0.6/plugins/codex/scripts/lib/state.mjs';
import { resolveWorkspaceRoot } from '../vendor/codex-plugin-cc-v1.0.6/plugins/codex/scripts/lib/workspace.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const upstreamStopHook = path.join(root, 'vendor/codex-plugin-cc-v1.0.6/plugins/codex/scripts/stop-review-gate-hook.mjs');
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function resolvePluginData(artifactDirectoryPath) {
  if (process.env.PLUGIN_DATA) return process.env.PLUGIN_DATA;
  if (typeof artifactDirectoryPath === 'string' && artifactDirectoryPath) {
    const appDataDir = path.resolve(artifactDirectoryPath, '..', '..');
    const pluginData = path.join(appDataDir, 'plugin_data', 'codex');
    if (fs.existsSync(pluginData)) return pluginData;
  }
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'codex-review-data');
}

function readLastAssistantMessage(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath || !fs.existsSync(transcriptPath)) {
    return '';
  }
  try {
    const stat = fs.statSync(transcriptPath);
    const maxBytes = 65536;
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        let entry;
        try { entry = JSON.parse(lines[i]); } catch { continue; }
        const text =
          entry?.plannerResponse?.modifiedResponse ||
          entry?.plannerResponse?.response ||
          entry?.assistantMessage ||
          (entry?.role === 'assistant' && typeof entry?.content === 'string' ? entry.content : '');
        if (typeof text === 'string' && text.trim()) {
          return text.trim().slice(0, 4000);
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
  return '';
}

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function main() {
  const raw = fs.readFileSync(0, 'utf8').trim();
  if (!raw) return emit({});
  const input = JSON.parse(raw);

  const cwd = input?.cwd || input?.workspacePaths?.[0] || '';
  if (!cwd || !path.isAbsolute(cwd) || !fs.existsSync(cwd)) {
    return emit({});
  }
  if (input?.terminationReason && input.terminationReason !== 'NO_TOOL_CALL') {
    return emit({});
  }
  if (input?.fullyIdle === false) {
    return emit({});
  }
  if (input?.continuationActive && Number(input?.executionNum ?? 0) >= 2) {
    return emit({});
  }

  const pluginData = resolvePluginData(input?.artifactDirectoryPath);
  process.env.CLAUDE_PLUGIN_DATA = pluginData;

  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const config = getConfig(workspaceRoot);
  if (!config?.stopReviewGate) {
    return emit({});
  }

  const env = {
    ...process.env,
    PATH: [path.join(os.homedir(), '.local/bin'), path.dirname(process.execPath), process.env.PATH, '/usr/bin', '/bin'].filter(Boolean).join(path.delimiter),
    CLAUDE_PLUGIN_DATA: pluginData,
  };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];

  const conversationId = typeof input?.conversationId === 'string' && UUID_RE.test(input.conversationId)
    ? input.conversationId
    : undefined;
  const hookPayload = {
    cwd,
    ...(conversationId ? { session_id: conversationId } : {}),
    last_assistant_message: readLastAssistantMessage(input?.transcriptPath),
  };

  const run = spawnSync(process.execPath, [upstreamStopHook], {
    cwd,
    env,
    input: JSON.stringify(hookPayload),
    encoding: 'utf8',
    timeout: 15 * 60 * 1000,
    maxBuffer: 4 * 1024 * 1024,
  });

  if (run.error || run.status !== 0 || !run.stdout?.trim()) {
    return emit({});
  }

  try {
    const decision = JSON.parse(run.stdout.trim());
    if (decision?.decision === 'block' && decision?.reason) {
      return emit({ decision: 'continue', reason: String(decision.reason) });
    }
  } catch {
    return emit({});
  }

  return emit({});
}

try {
  main();
} catch {
  emit({});
}
