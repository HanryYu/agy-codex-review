import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildThreadDeepLink,
  createTurnRecorder,
  resolveModelAlias,
} from '../scripts/codex-session.mjs';
import { parseCliArgs } from '../scripts/codex-session-cli.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mcpScript = path.join(repoRoot, 'scripts/review-mcp.mjs');
const cliScript = path.join(repoRoot, 'scripts/codex-session-cli.mjs');

test('buildThreadDeepLink and resolveModelAlias', () => {
  assert.equal(buildThreadDeepLink('thr_123'), 'codex://threads/thr_123');
  assert.equal(buildThreadDeepLink(null), null);
  assert.equal(resolveModelAlias('spark'), 'gpt-5.3-codex-spark');
  assert.equal(resolveModelAlias('SPARK'), 'gpt-5.3-codex-spark');
  assert.equal(resolveModelAlias('gpt-5.4'), 'gpt-5.4');
  assert.equal(resolveModelAlias('  '), null);
});

test('createTurnRecorder captures full mcpToolCall fields, progress, errors, and finalMessage', () => {
  const recorder = createTurnRecorder('thr_root');
  recorder.state.turnId = 'turn_1';
  recorder.state.threadTurnIds.set('thr_root', 'turn_1');

  recorder.recordItem(
    {
      id: 'item_mcp_1',
      type: 'mcpToolCall',
      server: 'demo_server',
      tool: 'search_docs',
      status: 'inProgress',
      arguments: { query: 'auth flow', limit: 5 },
      result: null,
      error: null,
    },
    'started',
    'thr_root',
    'turn_1',
  );

  recorder.appendMcpProgress('item_mcp_1', 'Querying index...', 'thr_root', 'turn_1');

  recorder.recordItem(
    {
      id: 'item_mcp_1',
      type: 'mcpToolCall',
      server: 'demo_server',
      tool: 'search_docs',
      status: 'completed',
      arguments: { query: 'auth flow', limit: 5 },
      durationMs: 142,
      readOnlyHint: true,
      result: {
        content: [{ type: 'text', text: 'Found 2 docs' }],
        structuredContent: { count: 2, ids: ['doc-1', 'doc-2'] },
        _meta: { traceId: 'trace-abc' },
      },
      error: null,
      mcpAppUi: {
        preferredModelDisplayMode: 'inline',
        resourceUri: 'ui://demo/results',
      },
    },
    'completed',
    'thr_root',
    'turn_1',
  );

  recorder.recordItem(
    {
      id: 'item_mcp_2',
      type: 'mcpToolCall',
      server: 'demo_server',
      tool: 'broken_tool',
      status: 'failed',
      arguments: { id: 99 },
      durationMs: 12,
      result: null,
      error: { message: 'Permission denied' },
    },
    'completed',
    'thr_root',
    'turn_1',
  );

  recorder.recordItem(
    {
      id: 'item_msg_1',
      type: 'agentMessage',
      phase: 'final_answer',
      text: 'Done testing MCP tools.',
    },
    'completed',
    'thr_root',
    'turn_1',
  );

  const calls = recorder.getMcpToolCalls();
  assert.equal(calls.length, 2);

  assert.equal(calls[0].server, 'demo_server');
  assert.equal(calls[0].tool, 'search_docs');
  assert.equal(calls[0].status, 'completed');
  assert.deepEqual(calls[0].arguments, { query: 'auth flow', limit: 5 });
  assert.deepEqual(calls[0].progress, ['Querying index...']);
  assert.deepEqual(calls[0].result.structuredContent, { count: 2, ids: ['doc-1', 'doc-2'] });
  assert.deepEqual(calls[0].result._meta, { traceId: 'trace-abc' });
  assert.equal(calls[0].mcpAppUi.resourceUri, 'ui://demo/results');
  assert.equal(calls[0].durationMs, 142);

  assert.equal(calls[1].status, 'failed');
  assert.deepEqual(calls[1].error, { message: 'Permission denied' });

  assert.equal(recorder.state.finalMessage, 'Done testing MCP tools.');
  assert.equal(recorder.state.finalAnswerSeen, true);
});

test('review-mcp.mjs exposes run_turn, read_thread, and list_mcp_servers via JSON-RPC', async () => {
  const proc = spawn(process.execPath, [mcpScript], {
    cwd: repoRoot,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const rl = createInterface({ input: proc.stdout });
  const pending = new Map();
  rl.on('line', line => {
    const msg = JSON.parse(line);
    if (msg.id != null && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 5000);
      pending.set(id, msg => {
        clearTimeout(timer);
        resolve(msg);
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.version, '1.8.0');

    const list = await rpc(2, 'tools/list');
    const names = list.result.tools.map(t => t.name);
    for (const expected of ['review', 'rescue', 'run_turn', 'read_thread', 'list_mcp_servers']) {
      assert.ok(names.includes(expected), `Expected tool ${expected} in tools/list`);
    }

    const runTurnTool = list.result.tools.find(t => t.name === 'run_turn');
    assert.deepEqual(runTurnTool.inputSchema.required, ['cwd', 'prompt']);
    assert.ok('open_in_app' in runTurnTool.inputSchema.properties);
    assert.ok('ephemeral' in runTurnTool.inputSchema.properties);
  } finally {
    rl.close();
    proc.stdin.end();
    proc.kill('SIGTERM');
  }
});

test('parseCliArgs parses run-turn, read-thread, and list-mcp-servers flags', () => {
  const parsed = parseCliArgs([
    'run-turn',
    '--cwd',
    '/tmp/repo',
    '--prompt=hello world',
    '--model',
    'spark',
    '--effort',
    'low',
    '--sandbox',
    'workspace-write',
    '--approval-policy',
    'never',
    '--open-in-app',
    '--ephemeral',
    '--timeout-ms',
    '30000',
  ]);
  assert.equal(parsed.command, 'run-turn');
  assert.equal(parsed.options.cwd, '/tmp/repo');
  assert.equal(parsed.options.prompt, 'hello world');
  assert.equal(parsed.options.model, 'spark');
  assert.equal(parsed.options.effort, 'low');
  assert.equal(parsed.options.sandbox, 'workspace-write');
  assert.equal(parsed.options['approval-policy'], 'never');
  assert.equal(parsed.options['open-in-app'], true);
  assert.equal(parsed.options.ephemeral, true);
  assert.equal(parsed.options['timeout-ms'], '30000');

  assert.throws(() => parseCliArgs(['run-turn', '--unknown-flag']), /Unknown option/);
  assert.throws(() => parseCliArgs(['run-turn', '--model']), /Missing value/);
});

test('codex-session-cli.mjs prints usage on --help', async () => {
  const proc = spawn(process.execPath, [cliScript, '--help'], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  proc.stdout.setEncoding('utf8').on('data', c => {
    stdout += c;
  });
  const code = await new Promise(resolve => proc.on('close', resolve));
  assert.equal(code, 0);
  assert.match(stdout, /codex-session-cli\.mjs run-turn/);
  assert.match(stdout, /--open-in-app/);
});
