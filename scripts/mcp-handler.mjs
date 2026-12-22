import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, splitRawArgumentString } from '../vendor/codex-plugin-cc-v1.0.6/plugins/codex/scripts/lib/args.mjs';
import { resolveReviewTarget } from '../vendor/codex-plugin-cc-v1.0.6/plugins/codex/scripts/lib/git.mjs';

export const SERVER_VERSION = '1.8.0';

const root = fileURLToPath(new URL('..', import.meta.url));
const companion = path.join(root, 'vendor/codex-plugin-cc-v1.0.6/plugins/codex/scripts/codex-companion.mjs');
const DEFAULT_CONTINUE_PROMPT =
  'Continue from the current thread state. Pick the next highest-value step and follow through until the task is resolved.';

const commands = {
  review: ['review', 'Run the official native, read-only Codex review.'],
  adversarial_review: ['adversarial-review', 'Run the official read-only Codex adversarial review.'],
  rescue: ['task', 'Send Codex a coding or investigation task in read-only mode.'],
  rescue_write: ['task', 'Send Codex a task with workspace write access. Use for /codex unless --read-only is set, or for /codex:rescue with explicit --write.'],
  status: ['status', 'Read the official Codex job status for this conversation or a specified job.'],
  result: ['result', 'Return the stored official Codex job result.'],
  cancel: ['cancel', 'Cancel the requested active official Codex job.'],
  setup: ['setup', 'Report Codex runtime readiness, configure default model and output language, or toggle the stop-time review gate.'],
};

const isReview = command => command === 'review' || command === 'adversarial-review';
const MUTATING_TOOLS = new Set(['cancel', 'rescue_write', 'setup']);

export function getTools() {
  const companionTools = Object.entries(commands).map(([name, [command, description]]) => ({
    name,
    description: `${description} Only call at the user's request.`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string', description: 'Absolute path of the current workspace.' },
        arguments: { type: 'string', description: 'The raw slash command argument tail, verbatim; empty if omitted.' },
        conversation_id: { type: 'string', description: 'Exact agy conversation ID from the Codex SessionStart hook.' },
        ...(isReview(command)
          ? {
              mode: {
                enum: ['inspect', 'wait', 'background'],
                description: 'Inspect only if neither mode flag was supplied and the user has not chosen yet.',
              },
            }
          : {}),
      },
      required: ['cwd', 'arguments'],
    },
    annotations: { readOnlyHint: !MUTATING_TOOLS.has(name), openWorldHint: false },
  }));

  const sessionTools = [
    {
      name: 'run_turn',
      description:
        "Start a new persistent Codex conversation (or continue an existing thread_id), run one turn, and return structured JSON with Codex's reply, threadId, codex://threads/<threadId> deep link, and full mcpToolCalls payloads (arguments, result.content, result.structuredContent, result._meta, error).",
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          cwd: { type: 'string', description: 'Absolute path of the workspace for Codex.' },
          prompt: { type: 'string', description: 'Prompt to send to Codex for this turn.' },
          thread_id: {
            type: 'string',
            description: 'Optional existing Codex thread ID to resume. Omit to start a fresh persistent thread.',
          },
          thread_name: {
            type: 'string',
            description: 'Optional title for a newly created thread (visible in Codex history / App).',
          },
          model: {
            type: 'string',
            description: 'Optional model override (supports spark alias; defaults to plugin/Codex default).',
          },
          effort: {
            enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
            description: 'Optional reasoning effort override.',
          },
          sandbox: {
            enum: ['read-only', 'workspace-write', 'danger-full-access'],
            description: 'Sandbox mode for this thread (default: read-only).',
          },
          approval_policy: {
            enum: ['never', 'on-request', 'untrusted'],
            description: 'Approval policy for this thread (default: never).',
          },
          ephemeral: {
            type: 'boolean',
            description: 'Set true to skip persisting the thread to Codex history (default: false).',
          },
          open_in_app: {
            type: 'boolean',
            description: 'Set true to open codex://threads/<threadId> in Codex Desktop App after the turn completes (default: false).',
          },
          output_schema: {
            type: 'object',
            description: 'Optional JSON Schema constraining the final assistant message.',
          },
          timeout_ms: {
            type: 'integer',
            description: 'Optional timeout in milliseconds for this turn.',
          },
        },
        required: ['cwd', 'prompt'],
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: 'read_thread',
      description:
        'Read a persisted Codex thread by thread_id and return structured JSON with metadata, codex://threads/<threadId> deep link, messages, and full mcpToolCalls payloads.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          cwd: { type: 'string', description: 'Absolute path of the workspace.' },
          thread_id: { type: 'string', description: 'Codex thread ID to read.' },
          turn_id: { type: 'string', description: 'Optional turn ID to filter items.' },
          include_turns: {
            type: 'boolean',
            description: 'Include turns and full items from rollout history (default: true).',
          },
        },
        required: ['cwd', 'thread_id'],
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'list_mcp_servers',
      description: 'List MCP servers configured in Codex along with auth status, runtime status, and discovered tools.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          cwd: { type: 'string', description: 'Absolute path of the workspace.' },
          server_name: { type: 'string', description: 'Optional MCP server name filter.' },
          thread_id: { type: 'string', description: 'Optional thread ID to reuse an active thread MCP connection.' },
          detail: {
            enum: ['full', 'toolsAndAuthOnly'],
            description: 'Inventory detail level (defaults to full).',
          },
        },
        required: ['cwd'],
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
  ];

  return [...companionTools, ...sessionTools];
}

function buildHostEnv(dataDir) {
  const env = {
    ...process.env,
    PATH: [
      path.join(os.homedir(), '.local/bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      path.dirname(process.execPath),
      process.env.PATH,
      '/usr/bin',
      '/bin',
    ]
      .filter(Boolean)
      .join(path.delimiter),
    CLAUDE_PLUGIN_DATA: dataDir,
  };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'CODEX_COMPANION_SESSION_ID']) {
    delete env[key];
  }
  return env;
}

export function text(value, error = false) {
  return { content: [{ type: 'text', text: value }], isError: error };
}

function git(cwd, hostEnv, ...args) {
  const run = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...hostEnv, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
    maxBuffer: 1024 * 1024,
    timeout: 5000,
  });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(run.stderr.trim() || 'Git could not inspect the review scope.');
  return run.stdout.trim();
}

function inspect(cwd, options, hostEnv) {
  const current = options.cwd ? path.resolve(cwd, options.cwd) : cwd;
  const target = resolveReviewTarget(current, { base: options.base, scope: options.scope });
  const workingTree = target.mode === 'working-tree';
  const status = workingTree ? git(current, hostEnv, 'status', '--short', '--untracked-files=all') : '';
  const base = workingTree ? null : git(current, hostEnv, 'rev-parse', '--verify', '--end-of-options', `${target.baseRef}^{commit}`);
  const stats = workingTree
    ? [git(current, hostEnv, 'diff', '--shortstat', '--cached'), git(current, hostEnv, 'diff', '--shortstat')]
    : [git(current, hostEnv, 'diff', '--shortstat', `${base}...HEAD`, '--')];
  const files = workingTree ? status.split('\n').filter(Boolean).length : Number(stats[0].match(/(\d+) files? changed/)?.[1]);
  const lines = stats.reduce(
    (total, stat) => total + [...stat.matchAll(/(\d+) (?:insertions?|deletions?)/g)].reduce((n, m) => n + Number(m[1]), 0),
    0,
  );
  const empty = workingTree ? !status : !stats[0];
  return text(
    JSON.stringify({
      action: empty ? 'nothing-to-review' : 'choose-mode',
      scope: target.label,
      files: Number.isFinite(files) ? files : null,
      recommended: files >= 1 && files <= 2 && lines <= 100 ? 'wait' : 'background',
    }),
  );
}

function inspectResumeCandidate(cwd, env) {
  const run = spawnSync(process.execPath, [companion, 'task-resume-candidate', '--json'], {
    cwd,
    encoding: 'utf8',
    env,
    maxBuffer: 1024 * 1024,
    timeout: 5000,
  });
  if (run.error || run.status !== 0) return null;
  try {
    const parsed = JSON.parse(run.stdout);
    return parsed?.available && parsed.candidate ? parsed.candidate : null;
  } catch {
    return null;
  }
}

function escapeCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function buildJobCommands(job, includeReviewHints = false) {
  const active = job.status === 'queued' || job.status === 'running';
  const cmds = active ? [`/codex:status ${job.id}`, `/codex:cancel ${job.id}`] : [`/codex:result ${job.id}`];
  if (job.threadId) cmds.push(`codex resume ${job.threadId}`);
  if (includeReviewHints && !active && job.jobClass === 'task' && job.write) {
    cmds.push('/codex:review --wait', '/codex:adversarial-review --wait');
  }
  return cmds;
}

function formatCopyableCommands(entries) {
  const groups = entries.filter(entry => entry.commands.length > 0);
  if (groups.length === 0) return [];
  const lines = ['Next commands:', '```text'];
  const showHeaders = groups.length > 1;
  groups.forEach((entry, index) => {
    if (index > 0) lines.push('');
    if (showHeaders) lines.push(`# ${entry.id} (${entry.status})`);
    for (const cmd of entry.commands) lines.push(cmd);
  });
  lines.push('```');
  return lines;
}

function renderStatusList(report) {
  const jobs = [
    ...(report.running ?? []),
    ...(report.latestFinished ? [report.latestFinished] : []),
    ...(report.recent ?? []),
  ];
  const lines = [
    '# Codex Status',
    '',
    `Session runtime: ${report.sessionRuntime?.label ?? 'unknown'}`,
    `Review gate: ${report.config?.stopReviewGate ? 'enabled' : 'disabled'}`,
  ];
  if (jobs.length === 0) {
    lines.push('', 'No jobs recorded yet.');
  } else {
    lines.push('', '| Job | Kind | Status | Phase | Time | Summary |', '| --- | --- | --- | --- | --- | --- |');
    for (const job of jobs) {
      const time = job.status === 'queued' || job.status === 'running' ? (job.elapsed ?? '') : (job.duration ?? job.elapsed ?? '');
      lines.push(
        `| ${escapeCell(job.id)} | ${escapeCell(job.kindLabel)} | ${escapeCell(job.status)} | ${escapeCell(job.phase)} | ${escapeCell(time)} | ${escapeCell(job.summary)} |`,
      );
    }
    const commandBlock = formatCopyableCommands(
      jobs.map(job => ({ id: job.id, status: job.status, commands: buildJobCommands(job, false) })),
    );
    if (commandBlock.length > 0) lines.push('', ...commandBlock);
  }
  if (report.needsReview) {
    lines.push(
      '',
      'The stop-time review gate is enabled.',
      'Ending the session will trigger a fresh Codex review and block if it finds issues.',
    );
  }
  return `${lines.join('\n')}\n`;
}

function renderSingleJobStatus(snapshot) {
  const job = snapshot.job;
  const active = job.status === 'queued' || job.status === 'running';
  const parts = [job.id, job.status || 'unknown'];
  if (job.kindLabel) parts.push(job.kindLabel);
  if (job.title) parts.push(job.title);
  const lines = ['# Codex Job Status', '', `- ${parts.join(' | ')}`];
  if (job.summary) lines.push(`  Summary: ${job.summary}`);
  if (job.phase) lines.push(`  Phase: ${job.phase}`);
  if (active && job.elapsed) lines.push(`  Elapsed: ${job.elapsed}`);
  if (!active && job.duration) lines.push(`  Duration: ${job.duration}`);
  if (job.threadId) lines.push(`  Codex session ID: ${job.threadId}`);
  if (job.logFile) lines.push(`  Log: ${job.logFile}`);
  if (snapshot.waitTimedOut) lines.push('  Note: Wait timed out while the job is still active.');
  if (job.progressPreview?.length) {
    lines.push('  Progress:');
    for (const line of job.progressPreview) lines.push(`    ${line}`);
  }
  const commandBlock = formatCopyableCommands([{ id: job.id, status: job.status, commands: buildJobCommands(job, true) }]);
  if (commandBlock.length > 0) lines.push('', ...commandBlock);
  return `${lines.join('\n')}\n`;
}

function enrichSetupOutput(stdout, asJson, prefs, { updatedLanguage, updatedModel }, preferences) {
  const langInfo = preferences.describeLanguage(prefs.outputLanguage);
  const modelInfo = preferences.describeModel(prefs.defaultModel);
  const actionNotes = [];
  if (updatedLanguage) actionNotes.push(`Set Codex output language to ${langInfo.label}.`);
  if (updatedModel) actionNotes.push(`Set Codex default model to ${modelInfo.label}.`);

  if (asJson) {
    try {
      const payload = JSON.parse(stdout);
      payload.outputLanguage = langInfo.code;
      payload.outputLanguageLabel = langInfo.label;
      payload.outputLanguageConfigured = prefs.configured;
      payload.defaultModel = modelInfo.code;
      payload.defaultModelLabel = modelInfo.label;
      payload.defaultModelConfigured = prefs.modelConfigured;
      payload.codexCliDefaultModel = modelInfo.cliModel;
      if (actionNotes.length > 0) {
        payload.actionsTaken = [...(Array.isArray(payload.actionsTaken) ? payload.actionsTaken : []), ...actionNotes];
      }
      return `${JSON.stringify(payload, null, 2)}\n`;
    } catch {
      return stdout;
    }
  }

  const langLine = `- output language: ${langInfo.label}${prefs.configured ? '' : ' (default)'}`;
  const modelLine = `- default model: ${modelInfo.label}${prefs.modelConfigured ? '' : ' (default)'}`;
  const lines = stdout.trimEnd().split('\n');
  const gateIndex = lines.findIndex(line => line.startsWith('- review gate:'));
  if (gateIndex >= 0) lines.splice(gateIndex + 1, 0, langLine, modelLine);
  else lines.push(langLine, modelLine);

  if (actionNotes.length > 0) {
    const formattedNotes = actionNotes.map(note => `- ${note}`);
    const actionsIndex = lines.findIndex(line => line === 'Actions taken:');
    if (actionsIndex >= 0) {
      let insertAt = actionsIndex + 1;
      while (insertAt < lines.length && lines[insertAt].startsWith('- ')) insertAt += 1;
      lines.splice(insertAt, 0, ...formattedNotes);
    } else {
      const nextStepsIndex = lines.findIndex(line => line === 'Next steps:');
      if (nextStepsIndex >= 0) lines.splice(nextStepsIndex, 0, 'Actions taken:', ...formattedNotes, '');
      else lines.push('', 'Actions taken:', ...formattedNotes);
    }
  }
  return `${lines.join('\n')}\n`;
}

function readLeadingToken(input, startIndex) {
  let index = startIndex;
  while (index < input.length && /\s/.test(input[index])) index += 1;
  if (index >= input.length) return null;

  let value = '';
  let quote = null;
  let escaped = false;
  while (index < input.length) {
    const ch = input[index];
    if (escaped) {
      value += ch;
      escaped = false;
      index += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"') {
        escaped = true;
      } else {
        value += ch;
      }
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      index += 1;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      index += 1;
      continue;
    }
    if (/\s/.test(ch)) break;
    value += ch;
    index += 1;
  }
  return { value, nextIndex: index };
}

function parseLeadingTaskArguments(raw) {
  const input = String(raw ?? '');
  let cursor = 0;
  let background = false;
  let resume = undefined;
  let sawResume = false;
  let sawFresh = false;
  let model = undefined;
  let effort = undefined;
  let readOnlyFlag = false;
  let writeFlag = false;

  while (cursor < input.length) {
    const token = readLeadingToken(input, cursor);
    if (!token) break;
    const { value, nextIndex } = token;

    if (value === '--') {
      cursor = nextIndex;
      break;
    }
    if (value === '--background') {
      background = true;
      cursor = nextIndex;
      continue;
    }
    if (value === '--wait') {
      background = false;
      cursor = nextIndex;
      continue;
    }
    if (value === '--resume' || value === '--resume-last') {
      sawResume = true;
      resume = 'resume';
      cursor = nextIndex;
      continue;
    }
    if (value === '--fresh') {
      sawFresh = true;
      resume = 'fresh';
      cursor = nextIndex;
      continue;
    }
    if (value === '--read-only') {
      readOnlyFlag = true;
      cursor = nextIndex;
      continue;
    }
    if (value === '--write') {
      writeFlag = true;
      cursor = nextIndex;
      continue;
    }
    if (value === '-m' || value === '--model' || value === '--effort') {
      const nextToken = readLeadingToken(input, nextIndex);
      if (!nextToken || !nextToken.value.trim()) {
        throw new Error(`Pass a nonempty value for ${value}.`);
      }
      if (value === '--effort') effort = nextToken.value;
      else model = nextToken.value;
      cursor = nextToken.nextIndex;
      continue;
    }
    if (value.startsWith('--model=')) {
      const parsedVal = value.slice('--model='.length);
      if (!parsedVal.trim()) throw new Error('Pass a nonempty value for --model.');
      model = parsedVal;
      cursor = nextIndex;
      continue;
    }
    if (value.startsWith('--effort=')) {
      const parsedVal = value.slice('--effort='.length);
      if (!parsedVal.trim()) throw new Error('Pass a nonempty value for --effort.');
      effort = parsedVal;
      cursor = nextIndex;
      continue;
    }
    break;
  }

  if (sawResume && sawFresh) {
    throw new Error('Choose either --resume/--resume-last or --fresh.');
  }

  const prompt = input.slice(cursor).trim();
  return { prompt, background, resume, model, effort, readOnlyFlag, writeFlag };
}

function stop(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function runCompanionSync(args, cwd, env, timeout = 15_000) {
  return spawnSync(process.execPath, [companion, ...args], {
    cwd,
    encoding: 'utf8',
    env,
    maxBuffer: 4 * 1024 * 1024,
    timeout,
  });
}

function mergeStatusReports(primary, extras) {
  const seen = new Set();
  const dedupe = list => {
    const out = [];
    for (const item of list) {
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  };
  const running = dedupe([
    ...(primary?.running ?? []),
    ...extras.flatMap(r => r?.running ?? []),
  ]);
  const finished = dedupe([
    ...(primary?.latestFinished ? [primary.latestFinished] : []),
    ...(primary?.recent ?? []),
    ...extras.flatMap(r => [...(r?.latestFinished ? [r.latestFinished] : []), ...(r?.recent ?? [])]),
  ]).sort((a, b) => Date.parse(b.completedAt || b.updatedAt || 0) - Date.parse(a.completedAt || a.updatedAt || 0));

  return {
    ...(primary ?? extras[0] ?? {}),
    running,
    latestFinished: finished[0] ?? null,
    recent: finished.slice(1, 10),
  };
}

function resolvePrJobWorkspace(jobId, data, cwd, id, env, prReview) {
  const candidates = prReview.listRecordedPrWorkspaces(data, { originCwd: cwd, conversationId: id || null });
  if (candidates.length === 0) return null;
  for (const entry of candidates) {
    const args = jobId ? ['status', '--json', jobId] : ['status', '--json'];
    const run = runCompanionSync(args, entry.worktreeDir, env, 10_000);
    if (run.error || run.status !== 0) continue;
    try {
      const parsed = JSON.parse(run.stdout);
      if (jobId && parsed?.job?.id === jobId) return entry.worktreeDir;
      if (!jobId && ((parsed?.running?.length ?? 0) > 0 || parsed?.latestFinished || (parsed?.recent?.length ?? 0) > 0)) {
        return entry.worktreeDir;
      }
    } catch {}
  }
  return null;
}

export async function execute(request, signal, { preferences, prReview, codexSession }) {
  const action = request.name;
  const data = preferences.resolvePluginDataDir();
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const hostEnv = buildHostEnv(data);
  let prefs = preferences.loadPreferences(data);

  if (action === 'run_turn') {
    const args = request.arguments ?? {};
    const effectiveModel = args.model ?? (prefs.defaultModel !== 'auto' ? prefs.defaultModel : null);
    const result = await codexSession.runCodexTurn({
      cwd: args.cwd,
      prompt: args.prompt,
      threadId: args.thread_id ?? null,
      threadName: args.thread_name ?? null,
      model: effectiveModel,
      effort: args.effort ?? null,
      sandbox: args.sandbox ?? 'read-only',
      approvalPolicy: args.approval_policy ?? 'never',
      ephemeral: args.ephemeral ?? false,
      openInApp: args.open_in_app ?? false,
      outputSchema: args.output_schema ?? null,
      timeoutMs: args.timeout_ms ?? null,
      env: hostEnv,
      signal,
    });
    return text(JSON.stringify(result, null, 2));
  }

  if (action === 'read_thread') {
    const args = request.arguments ?? {};
    const result = await codexSession.readCodexThread({
      cwd: args.cwd,
      threadId: args.thread_id,
      turnId: args.turn_id ?? null,
      includeTurns: args.include_turns ?? true,
      env: hostEnv,
      signal,
    });
    return text(JSON.stringify(result, null, 2));
  }

  if (action === 'list_mcp_servers') {
    const args = request.arguments ?? {};
    const result = await codexSession.listCodexMcpServers({
      cwd: args.cwd,
      serverName: args.server_name ?? null,
      threadId: args.thread_id ?? null,
      detail: args.detail ?? null,
      env: hostEnv,
      signal,
    });
    return text(JSON.stringify(result, null, 2));
  }

  if (!Object.hasOwn(commands, action)) throw new Error('Unknown Codex review tool.');
  const [command] = commands[action];
  const { cwd, arguments: raw, mode, conversation_id: id } = request.arguments ?? {};
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0')) {
    throw new Error('Pass the absolute path of the requested workspace.');
  }
  if (id !== undefined && (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))) {
    throw new Error('Use the conversation UUID provided by agy, or omit it if unavailable.');
  }
  if (typeof raw !== 'string' || raw.includes('\0')) {
    throw new Error('Pass the exact slash-command arguments.');
  }

  const env = { ...hostEnv, ...(id ? { CODEX_COMPANION_SESSION_ID: id } : {}) };

  let spawnCommand = command;
  let spawnCwd = cwd;
  let argv = [raw];
  let formatStatus = false;
  let mergePrStatusList = false;
  let setupMeta = null;
  let attachLanguageMarker = false;
  let detachedBackground = false;
  let backgroundLabel = null;
  let prWorkspaceToCleanup = null;

  if (command === 'task') {
    const parsedTask = parseLeadingTaskArguments(raw);
    const { prompt, background: enqueue, resume, model, effort, readOnlyFlag } = parsedTask;
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt && resume !== 'resume') {
      throw new Error('Pass the task you want Codex to perform, or use --resume to continue the previous Codex thread.');
    }
    if (!resume) {
      const candidate = inspectResumeCandidate(cwd, env);
      if (candidate) {
        return text(JSON.stringify({ action: 'choose-thread', candidate }));
      }
    }
    argv = [];
    if (action === 'rescue_write' && !readOnlyFlag) argv.push('--write');
    if (enqueue) argv.push('--background');
    if (resume === 'resume') argv.push('--resume-last');
    else if (resume === 'fresh') argv.push('--fresh');

    const effectiveModel = model ?? (prefs.defaultModel !== 'auto' ? prefs.defaultModel : undefined);
    for (const [flag, value] of [
      ['--model', effectiveModel],
      ['--effort', effort],
    ]) {
      if (value === undefined) continue;
      if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
        throw new Error(`Pass a nonempty value for ${flag}.`);
      }
      argv.push(flag, value);
    }
    const langInstruction = preferences.buildLanguageInstruction(prefs.outputLanguage);
    const effectivePrompt = trimmedPrompt
      ? langInstruction
        ? `${prompt}\n\n${langInstruction}`
        : prompt
      : langInstruction
        ? `${DEFAULT_CONTINUE_PROMPT}\n\n${langInstruction}`
        : '';
    // Keep the task text out of the companion's option parser.
    if (effectivePrompt) argv.push('--', effectivePrompt);
    attachLanguageMarker = !enqueue;
  }

  if (command === 'setup') {
    const tokens = splitRawArgumentString(raw);
    const parsed = parseArgs(tokens, {
      valueOptions: ['cwd', 'language', 'model'],
      booleanOptions: ['json', 'enable-review-gate', 'disable-review-gate'],
      aliasMap: { C: 'cwd', lang: 'language', l: 'language', m: 'model' },
    });
    if (parsed.positionals.length > 0) {
      throw new Error(
        'Unsupported setup arguments. Supported flags: --language <auto|en|zh-CN|...>, --model <auto|model>, --enable-review-gate, --disable-review-gate, --json.',
      );
    }
    let updatedLanguage = false;
    let updatedModel = false;
    const prefUpdates = {};
    if (parsed.options.language !== undefined) {
      prefUpdates.outputLanguage = parsed.options.language;
      updatedLanguage = true;
    }
    if (parsed.options.model !== undefined) {
      prefUpdates.defaultModel = parsed.options.model;
      updatedModel = true;
    }
    if (updatedLanguage || updatedModel) {
      prefs = preferences.savePreferences(data, prefUpdates);
    }
    const companionArgs = [];
    if (parsed.options.cwd) companionArgs.push('--cwd', parsed.options.cwd);
    if (parsed.options['enable-review-gate']) companionArgs.push('--enable-review-gate');
    if (parsed.options['disable-review-gate']) companionArgs.push('--disable-review-gate');
    if (parsed.options.json) companionArgs.push('--json');
    argv = companionArgs.length > 0 ? companionArgs : [''];
    setupMeta = { asJson: Boolean(parsed.options.json), updatedLanguage, updatedModel };
  }

  if (command === 'status') {
    const tokens = splitRawArgumentString(raw);
    const parsed = parseArgs(tokens, {
      valueOptions: ['cwd', 'timeout-ms', 'poll-interval-ms'],
      booleanOptions: ['json', 'all', 'wait'],
      aliasMap: { C: 'cwd' },
    });
    const jobId = parsed.positionals[0] || null;
    if (!parsed.options.cwd) {
      if (jobId) {
        const localCheck = runCompanionSync(['status', '--json', jobId], cwd, env, 8000);
        if (localCheck.status !== 0) {
          const prCwd = resolvePrJobWorkspace(jobId, data, cwd, id, env, prReview);
          if (prCwd) spawnCwd = prCwd;
        }
      } else {
        mergePrStatusList = true;
      }
    }
    if (!parsed.options.json) {
      formatStatus = true;
      argv = ['--json', ...tokens];
    }
  }

  if (command === 'result' || command === 'cancel') {
    const tokens = splitRawArgumentString(raw);
    const parsed = parseArgs(tokens, {
      valueOptions: ['cwd'],
      booleanOptions: ['json'],
      aliasMap: { C: 'cwd' },
    });
    const jobId = parsed.positionals[0] || null;
    if (!parsed.options.cwd) {
      const checkArgs = jobId ? ['status', '--json', jobId] : ['status', '--json'];
      const localCheck = runCompanionSync(checkArgs, cwd, env, 8000);
      let foundLocally = false;
      if (localCheck.status === 0) {
        try {
          const snap = JSON.parse(localCheck.stdout);
          foundLocally = jobId
            ? snap?.job?.id === jobId
            : Boolean((snap?.running?.length ?? 0) > 0 || snap?.latestFinished || (snap?.recent?.length ?? 0) > 0);
        } catch {}
      }
      if (!foundLocally) {
        const prCwd = resolvePrJobWorkspace(jobId, data, cwd, id, env, prReview);
        if (prCwd) spawnCwd = prCwd;
      }
    }
    if (command === 'result') {
      attachLanguageMarker = !parsed.options.json;
    }
  }

  if (isReview(command)) {
    const tokens = splitRawArgumentString(raw);
    const { options, positionals } = parseArgs(tokens, {
      valueOptions: ['base', 'scope', 'model', 'cwd'],
      booleanOptions: ['json', 'background', 'wait'],
      aliasMap: { C: 'cwd', m: 'model' },
    });
    const effectiveModel = options.model ?? (prefs.defaultModel !== 'auto' ? prefs.defaultModel : undefined);
    const prRef = prReview.extractGitHubPrReference(positionals);
    if (prRef) {
      if (options.wait) detachedBackground = false;
      else if (options.background) detachedBackground = true;
      else if (!mode || mode === 'inspect') return text(JSON.stringify(prReview.inspectGitHubPr(prRef, env)));
      else detachedBackground = mode === 'background';

      const pr = prReview.fetchGitHubPrMetadata(prRef, env);
      const prWorkspace = prReview.prepareGitHubPrWorkspace(prRef, pr, { cwd, dataDir: data, env });
      spawnCwd = prWorkspace.worktreeDir;
      backgroundLabel = prWorkspace.prLabel;

      if (detachedBackground) {
        prReview.recordPrWorkspace(data, {
          bareDir: prWorkspace.bareDir,
          worktreeDir: prWorkspace.worktreeDir,
          originCwd: cwd,
          conversationId: id || null,
          prLabel: prWorkspace.prLabel,
        });
      } else {
        prWorkspaceToCleanup = prWorkspace;
      }

      const langInstruction = preferences.buildLanguageInstruction(prefs.outputLanguage);
      const useAdversarial = command === 'adversarial-review' || prRef.hasSpecificFocus;
      spawnCommand = useAdversarial ? 'adversarial-review' : 'review';
      argv = ['--base', prWorkspace.baseCommit];
      if (effectiveModel) argv.push('--model', effectiveModel);
      if (options.json) argv.push('--json');
      if (useAdversarial) {
        const focusParts = [
          `Reviewing ${prWorkspace.prLabel}${pr?.title ? `: ${pr.title}` : ''}.`,
          prRef.hasSpecificFocus ? prRef.focusText : null,
          langInstruction,
        ].filter(Boolean);
        argv.push('--', focusParts.join('\n\n'));
      }
      attachLanguageMarker = !detachedBackground && !options.json;
    } else {
      if (options.wait) detachedBackground = false;
      else if (options.background) detachedBackground = true;
      else if (command === 'review' && positionals.length) detachedBackground = false; // Return the official unsupported-arguments error.
      else if (!mode || mode === 'inspect') return inspect(cwd, options, hostEnv);
      else detachedBackground = mode === 'background';

      const langInstruction = preferences.buildLanguageInstruction(prefs.outputLanguage);
      const injectedModelArgs = !options.model && effectiveModel ? ['--model', effectiveModel] : [];
      if (command === 'adversarial-review' && langInstruction) {
        argv = tokens.includes('--')
          ? [...injectedModelArgs, ...tokens, langInstruction]
          : [...injectedModelArgs, ...tokens, '--', langInstruction];
      } else if (injectedModelArgs.length > 0) {
        argv = [...injectedModelArgs, ...tokens];
      }
      attachLanguageMarker = !detachedBackground && !options.json;
    }
  }

  // Reviews (including full-checkout PR reviews) use detached backgrounding; tasks use the companion's own queue.
  const child = spawn(process.execPath, [companion, spawnCommand, ...argv], {
    cwd: spawnCwd,
    detached: true,
    env,
    stdio: detachedBackground ? 'ignore' : ['ignore', 'pipe', 'pipe'],
  });
  if (detachedBackground) {
    await once(child, 'spawn');
    child.unref();
    const scopeSuffix = backgroundLabel ? ` for ${backgroundLabel} (full repository checkout)` : '';
    return text(
      spawnCommand === 'review'
        ? `Codex review started in the background${scopeSuffix}. Check \`/codex:status\` for progress.`
        : `Codex adversarial review started in the background${scopeSuffix}. Check \`/codex:status\` for progress.`,
    );
  }

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr += chunk;
  });
  const abort = () => stop(child);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    const [code, killedBy] = await once(child, 'close');
    if (code !== 0) return text(stdout + (stderr || `Codex companion exited with ${killedBy ?? code}.`), true);
    if (setupMeta) {
      return text(enrichSetupOutput(stdout, setupMeta.asJson, prefs, setupMeta, preferences));
    }
    if (formatStatus) {
      try {
        let snapshot = JSON.parse(stdout);
        if (mergePrStatusList && !snapshot?.job) {
          const prEntries = prReview.listRecordedPrWorkspaces(data, { originCwd: cwd, conversationId: id || null });
          const extras = [];
          for (const entry of prEntries) {
            const extraRun = runCompanionSync(['status', '--json'], entry.worktreeDir, env, 8000);
            if (extraRun.status === 0) {
              try {
                extras.push(JSON.parse(extraRun.stdout));
              } catch {}
            }
          }
          if (extras.length > 0) {
            snapshot = mergeStatusReports(snapshot, extras);
          }
        }
        return text(snapshot?.job ? renderSingleJobStatus(snapshot) : renderStatusList(snapshot));
      } catch {
        return text(stdout);
      }
    }
    return text(attachLanguageMarker ? preferences.appendLanguageMarker(stdout, prefs.outputLanguage) : stdout);
  } finally {
    signal.removeEventListener('abort', abort);
    if (prWorkspaceToCleanup) {
      prReview.cleanupPrWorkspace(prWorkspaceToCleanup.bareDir, prWorkspaceToCleanup.worktreeDir, env);
    }
  }
}
