#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  listCodexMcpServers,
  readCodexThread,
  runCodexTurn,
} from './codex-session.mjs';
import { loadPreferences, resolvePluginDataDir } from './preferences.mjs';

const USAGE = `Usage:
  codex-session-cli.mjs run-turn --cwd <abs-path> (--prompt <text> | --prompt-file <path>) [options]
  codex-session-cli.mjs read-thread --cwd <abs-path> --thread-id <id> [--turn-id <id>] [--no-turns]
  codex-session-cli.mjs list-mcp-servers --cwd <abs-path> [--server-name <name>] [--thread-id <id>] [--detail <full|toolsAndAuthOnly>]

Options for run-turn:
  --cwd <abs-path>                 Workspace absolute path (defaults to current working directory)
  --prompt <text>                  Prompt text for this turn
  --prompt-file <path>             Read prompt text from file (or "-" for stdin)
  --thread-id <id>                 Resume an existing Codex thread ID
  --thread-name <title>            Title for a newly created thread
  --model <model|spark>            Override model (supports "spark" alias)
  --effort <level>                 none | minimal | low | medium | high | xhigh
  --sandbox <mode>                 read-only (default) | workspace-write | danger-full-access
  --approval-policy <policy>       never (default) | on-request | untrusted
  --ephemeral                      Do not persist thread to Codex history
  --open-in-app                    Open codex://threads/<threadId> in Codex App after turn finishes
  --output-schema <json|@file>     JSON Schema string or @path/to/schema.json
  --timeout-ms <ms>                Timeout in milliseconds
`;

export function parseCliArgs(argv) {
  const args = [...argv];
  if (args.length === 0 || args[0] === '-h' || args[0] === '--help' || args[0] === 'help') {
    return { command: 'help', options: {} };
  }

  const command = args.shift();
  const options = {};

  const booleanFlags = new Set(['ephemeral', 'open-in-app', 'no-turns', 'help']);
  const valueFlags = new Set([
    'cwd',
    'prompt',
    'prompt-file',
    'thread-id',
    'thread-name',
    'model',
    'effort',
    'sandbox',
    'approval-policy',
    'output-schema',
    'timeout-ms',
    'turn-id',
    'server-name',
    'detail',
  ]);

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '-h') {
      return { command: 'help', options: {} };
    }
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }

    const eqIndex = token.indexOf('=');
    const key = eqIndex >= 0 ? token.slice(2, eqIndex) : token.slice(2);
    const inlineVal = eqIndex >= 0 ? token.slice(eqIndex + 1) : null;

    if (booleanFlags.has(key)) {
      if (key === 'help') return { command: 'help', options: {} };
      options[key] = inlineVal === null ? true : inlineVal !== 'false';
      continue;
    }

    if (valueFlags.has(key)) {
      let value = inlineVal;
      if (value === null) {
        if (i + 1 >= args.length) {
          throw new Error(`Missing value for --${key}`);
        }
        value = args[i + 1];
        i += 1;
      }
      options[key] = value;
      continue;
    }

    throw new Error(`Unknown option: --${key}`);
  }

  return { command, options };
}

function parseJsonOrFile(raw) {
  if (!raw) return null;
  const text = raw.startsWith('@') ? fs.readFileSync(raw.slice(1), 'utf8') : raw;
  return JSON.parse(text);
}

function readPrompt(options) {
  if (options.prompt !== undefined) return options.prompt;
  if (options['prompt-file'] !== undefined) {
    const target = options['prompt-file'];
    return target === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(target, 'utf8');
  }
  return '';
}

async function main() {
  const { command, options } = parseCliArgs(process.argv.slice(2));
  if (command === 'help') {
    process.stdout.write(USAGE);
    return;
  }

  const cwd = path.resolve(options.cwd || process.cwd());

  if (command === 'run-turn') {
    const prompt = readPrompt(options);
    const prefs = loadPreferences(resolvePluginDataDir());
    const model = options.model ?? (prefs.defaultModel !== 'auto' ? prefs.defaultModel : null);
    const timeoutMs = options['timeout-ms'] !== undefined ? Number(options['timeout-ms']) : null;
    if (timeoutMs !== null && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      throw new Error('Pass a positive integer for --timeout-ms.');
    }

    const result = await runCodexTurn({
      cwd,
      prompt,
      threadId: options['thread-id'] ?? null,
      threadName: options['thread-name'] ?? null,
      model,
      effort: options.effort ?? null,
      sandbox: options.sandbox ?? 'read-only',
      approvalPolicy: options['approval-policy'] ?? 'never',
      ephemeral: Boolean(options.ephemeral),
      openInApp: Boolean(options['open-in-app']),
      outputSchema: parseJsonOrFile(options['output-schema']),
      timeoutMs,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (command === 'read-thread') {
    const result = await readCodexThread({
      cwd,
      threadId: options['thread-id'],
      turnId: options['turn-id'] ?? null,
      includeTurns: !options['no-turns'],
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (command === 'list-mcp-servers') {
    const result = await listCodexMcpServers({
      cwd,
      serverName: options['server-name'] ?? null,
      threadId: options['thread-id'] ?? null,
      detail: options.detail ?? null,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  throw new Error(`Unknown command: ${command}. Run with --help for usage.`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  main().catch(error => {
    process.stderr.write(`${error?.message ?? String(error)}\n`);
    process.exit(1);
  });
}
