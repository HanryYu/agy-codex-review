import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs, splitRawArgumentString } from '../vendor/codex-plugin-cc-v1.0.6/plugins/codex/scripts/lib/args.mjs';
import { resolveReviewTarget } from '../vendor/codex-plugin-cc-v1.0.6/plugins/codex/scripts/lib/git.mjs';
import {
  appendLanguageMarker,
  buildLanguageInstruction,
  describeLanguage,
  loadPreferences,
  resolvePluginDataDir,
  saveOutputLanguage,
} from './preferences.mjs';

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
  setup: ['setup', 'Report Codex runtime readiness, configure output language, or toggle the stop-time review gate.'],
};
const isReview = command => command === 'review' || command === 'adversarial-review';
const MUTATING_TOOLS = new Set(['cancel', 'rescue_write', 'setup']);
const tools = Object.entries(commands).map(([name, [command, description]]) => ({
  name, description: `${description} Only call at the user's request.`,
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: {
      cwd: { type: 'string', description: 'Absolute path of the current workspace.' },
      ...(command === 'task' ? {
        prompt: { type: 'string', description: 'The user’s task text verbatim, excluding the leading rescue flags. May be empty when resume is "resume".' },
        background: { type: 'boolean', description: 'Queue the task and return its job ID.' },
        resume: {
          enum: ['auto', 'resume', 'fresh'],
          description: 'Use "resume" for --resume/--resume-last, "fresh" for --fresh, or omit/"auto" to check for a resumable Codex thread in this session first.',
        },
        model: { type: 'string', description: 'Codex model override from --model/-m (including "spark"). Omit to use the configured default.' },
        effort: { type: 'string', description: 'Codex reasoning effort override from --effort. Omit to use the configured default.' },
      } : { arguments: { type: 'string', description: 'The raw slash command argument tail, verbatim; empty if omitted.' } }),
      conversation_id: { type: 'string', description: 'Exact agy conversation ID from the Codex SessionStart hook.' },
      ...(isReview(command) ? { mode: { enum: ['inspect', 'wait', 'background'], description: 'Inspect only if neither mode flag was supplied and the user has not chosen yet.' } } : {}),
    },
    required: command === 'task' ? ['cwd'] : ['cwd', 'arguments'],
  },
  annotations: { readOnlyHint: !MUTATING_TOOLS.has(name), openWorldHint: false },
}));

const data = resolvePluginDataDir();
fs.mkdirSync(data, { recursive: true, mode: 0o700 });
const hostEnv = {
  ...process.env,
  PATH: [path.join(os.homedir(), '.local/bin'), path.dirname(process.execPath), process.env.PATH, '/usr/bin', '/bin'].filter(Boolean).join(path.delimiter),
  CLAUDE_PLUGIN_DATA: data,
};
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'CODEX_COMPANION_SESSION_ID']) delete hostEnv[key];

function text(value, error = false) {
  return { content: [{ type: 'text', text: value }], isError: error };
}

function git(cwd, ...args) {
  const run = spawnSync('git', args, {
    cwd, encoding: 'utf8', env: { ...hostEnv, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
    maxBuffer: 1024 * 1024, timeout: 5000,
  });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(run.stderr.trim() || 'Git could not inspect the review scope.');
  return run.stdout.trim();
}

function inspect(cwd, options) {
  const current = options.cwd ? path.resolve(cwd, options.cwd) : cwd;
  const target = resolveReviewTarget(current, { base: options.base, scope: options.scope });
  const workingTree = target.mode === 'working-tree';
  const status = workingTree ? git(current, 'status', '--short', '--untracked-files=all') : '';
  const base = workingTree ? null : git(current, 'rev-parse', '--verify', '--end-of-options', `${target.baseRef}^{commit}`);
  const stats = workingTree ? [git(current, 'diff', '--shortstat', '--cached'), git(current, 'diff', '--shortstat')]
    : [git(current, 'diff', '--shortstat', `${base}...HEAD`, '--')];
  const files = workingTree ? status.split('\n').filter(Boolean).length : Number(stats[0].match(/(\d+) files? changed/)?.[1]);
  const lines = stats.reduce((total, stat) => total + [...stat.matchAll(/(\d+) (?:insertions?|deletions?)/g)].reduce((n, m) => n + Number(m[1]), 0), 0);
  const empty = workingTree ? !status : !stats[0];
  return text(JSON.stringify({ action: empty ? 'nothing-to-review' : 'choose-mode', scope: target.label,
    files: Number.isFinite(files) ? files : null, recommended: files >= 1 && files <= 2 && lines <= 100 ? 'wait' : 'background' }));
}

function inspectResumeCandidate(cwd, env) {
  const run = spawnSync(process.execPath, [companion, 'task-resume-candidate', '--json'], {
    cwd, encoding: 'utf8', env, maxBuffer: 1024 * 1024, timeout: 5000,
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
  const cmds = active
    ? [`/codex:status ${job.id}`, `/codex:cancel ${job.id}`]
    : [`/codex:result ${job.id}`];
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
    lines.push(
      '',
      '| Job | Kind | Status | Phase | Time | Summary |',
      '| --- | --- | --- | --- | --- | --- |',
    );
    for (const job of jobs) {
      const time = job.status === 'queued' || job.status === 'running'
        ? (job.elapsed ?? '')
        : (job.duration ?? job.elapsed ?? '');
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
  const commandBlock = formatCopyableCommands([
    { id: job.id, status: job.status, commands: buildJobCommands(job, true) },
  ]);
  if (commandBlock.length > 0) lines.push('', ...commandBlock);
  return `${lines.join('\n')}\n`;
}

function enrichSetupOutput(stdout, asJson, prefs, updatedLanguage) {
  const info = describeLanguage(prefs.outputLanguage);
  const actionNote = updatedLanguage ? `Set Codex output language to ${info.label}.` : null;
  if (asJson) {
    try {
      const payload = JSON.parse(stdout);
      payload.outputLanguage = info.code;
      payload.outputLanguageLabel = info.label;
      payload.outputLanguageConfigured = prefs.configured;
      if (actionNote) {
        payload.actionsTaken = [...(Array.isArray(payload.actionsTaken) ? payload.actionsTaken : []), actionNote];
      }
      return `${JSON.stringify(payload, null, 2)}\n`;
    } catch {
      return stdout;
    }
  }
  const langLine = `- output language: ${info.label}${prefs.configured ? '' : ' (default)'}`;
  const lines = stdout.trimEnd().split('\n');
  const gateIndex = lines.findIndex(line => line.startsWith('- review gate:'));
  if (gateIndex >= 0) lines.splice(gateIndex + 1, 0, langLine);
  else lines.push(langLine);
  if (actionNote) {
    const actionsIndex = lines.findIndex(line => line === 'Actions taken:');
    if (actionsIndex >= 0) {
      let insertAt = actionsIndex + 1;
      while (insertAt < lines.length && lines[insertAt].startsWith('- ')) insertAt += 1;
      lines.splice(insertAt, 0, `- ${actionNote}`);
    } else {
      const nextStepsIndex = lines.findIndex(line => line === 'Next steps:');
      if (nextStepsIndex >= 0) lines.splice(nextStepsIndex, 0, 'Actions taken:', `- ${actionNote}`, '');
      else lines.push('', 'Actions taken:', `- ${actionNote}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function stop(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
}

async function execute(request, signal) {
  const action = request.name;
  if (!Object.hasOwn(commands, action)) throw new Error('Unknown Codex review tool.');
  const [command] = commands[action];
  const { cwd, arguments: raw, mode, conversation_id: id, prompt, background: enqueue, resume, model, effort } = request.arguments ?? {};
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0')) {
    throw new Error('Pass the absolute path of the requested workspace.');
  }
  if (id !== undefined && (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))) {
    throw new Error('Use the conversation UUID provided by agy, or omit it if unavailable.');
  }
  const env = { ...hostEnv, ...(id ? { CODEX_COMPANION_SESSION_ID: id } : {}) };
  let prefs = loadPreferences(data);

  let argv;
  let formatStatus = false;
  let setupMeta = null;
  let attachLanguageMarker = false;

  if (command === 'task') {
    if (resume !== undefined && !['auto', 'resume', 'fresh'].includes(resume)) {
      throw new Error('Pass resume as "auto", "resume", or "fresh".');
    }
    if (prompt !== undefined && (typeof prompt !== 'string' || prompt.includes('\0'))) {
      throw new Error('Pass the task text as a string.');
    }
    const trimmedPrompt = (prompt ?? '').trim();
    if (!trimmedPrompt && resume !== 'resume') {
      throw new Error('Pass the task you want Codex to perform, or use --resume to continue the previous Codex thread.');
    }
    if (enqueue !== undefined && typeof enqueue !== 'boolean') {
      throw new Error('Pass background as a boolean.');
    }
    if (!resume || resume === 'auto') {
      const candidate = inspectResumeCandidate(cwd, env);
      if (candidate) {
        return text(JSON.stringify({ action: 'choose-thread', candidate }));
      }
    }
    argv = [];
    if (action === 'rescue_write') argv.push('--write');
    if (enqueue) argv.push('--background');
    if (resume === 'resume') argv.push('--resume-last');
    else if (resume === 'fresh') argv.push('--fresh');
    for (const [flag, value] of [['--model', model], ['--effort', effort]]) {
      if (value === undefined) continue;
      if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
        throw new Error(`Pass a nonempty value for ${flag}.`);
      }
      argv.push(flag, value);
    }
    const langInstruction = buildLanguageInstruction(prefs.outputLanguage);
    const effectivePrompt = trimmedPrompt
      ? (langInstruction ? `${prompt}\n\n${langInstruction}` : prompt)
      : (langInstruction ? `${DEFAULT_CONTINUE_PROMPT}\n\n${langInstruction}` : '');
    // Keep the task text out of the companion's option parser.
    if (effectivePrompt) argv.push('--', effectivePrompt);
    attachLanguageMarker = !enqueue;
  } else {
    if (typeof raw !== 'string' || raw.includes('\0')) throw new Error('Pass the exact slash-command arguments.');
    argv = [raw];
  }

  if (command === 'setup') {
    const tokens = splitRawArgumentString(raw);
    const parsed = parseArgs(tokens, {
      valueOptions: ['cwd', 'language'],
      booleanOptions: ['json', 'enable-review-gate', 'disable-review-gate'],
      aliasMap: { C: 'cwd', lang: 'language', l: 'language' },
    });
    if (parsed.positionals.length > 0) {
      throw new Error('Unsupported setup arguments. Supported flags: --language <auto|en|zh-CN|...>, --enable-review-gate, --disable-review-gate, --json.');
    }
    let updatedLanguage = false;
    if (parsed.options.language !== undefined) {
      prefs = saveOutputLanguage(data, parsed.options.language);
      updatedLanguage = true;
    }
    const companionArgs = [];
    if (parsed.options.cwd) companionArgs.push('--cwd', parsed.options.cwd);
    if (parsed.options['enable-review-gate']) companionArgs.push('--enable-review-gate');
    if (parsed.options['disable-review-gate']) companionArgs.push('--disable-review-gate');
    if (parsed.options.json) companionArgs.push('--json');
    argv = companionArgs.length > 0 ? companionArgs : [''];
    setupMeta = { asJson: Boolean(parsed.options.json), updatedLanguage };
  }

  if (command === 'status') {
    const tokens = splitRawArgumentString(raw);
    const parsed = parseArgs(tokens, {
      valueOptions: ['cwd', 'timeout-ms', 'poll-interval-ms'],
      booleanOptions: ['json', 'all', 'wait'],
      aliasMap: { C: 'cwd' },
    });
    if (!parsed.options.json) {
      formatStatus = true;
      argv = ['--json', ...tokens];
    }
  }

  if (command === 'result') {
    const parsed = parseArgs(splitRawArgumentString(raw), {
      valueOptions: ['cwd'],
      booleanOptions: ['json'],
      aliasMap: { C: 'cwd' },
    });
    attachLanguageMarker = !parsed.options.json;
  }

  let background = false;
  if (isReview(command)) {
    const tokens = splitRawArgumentString(raw);
    const { options, positionals } = parseArgs(tokens, {
      valueOptions: ['base', 'scope', 'model', 'cwd'], booleanOptions: ['json', 'background', 'wait'],
      aliasMap: { C: 'cwd', m: 'model' },
    });
    if (options.wait) background = false;
    else if (options.background) background = true;
    else if (command === 'review' && positionals.length) background = false; // Return the official unsupported-arguments error.
    else if (!mode || mode === 'inspect') return inspect(cwd, options);
    else background = mode === 'background';

    const langInstruction = buildLanguageInstruction(prefs.outputLanguage);
    if (command === 'adversarial-review' && langInstruction) {
      argv = tokens.includes('--') ? [...tokens, langInstruction] : [...tokens, '--', langInstruction];
    }
    attachLanguageMarker = !background && !options.json;
  }

  // Review uses the original raw argument; task uses the companion's own queue.
  const child = spawn(process.execPath, [companion, command, ...argv], {
    cwd, detached: true, env,
    stdio: background ? 'ignore' : ['ignore', 'pipe', 'pipe'],
  });
  if (background) {
    await once(child, 'spawn');
    child.unref();
    return text(command === 'review'
      ? 'Codex review started in the background. Check `/codex:status` for progress.'
      : 'Codex adversarial review started in the background. Check `/codex:status` for progress.');
  }

  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const abort = () => stop(child);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    const [code, killedBy] = await once(child, 'close');
    if (code !== 0) return text(stdout + (stderr || `Codex companion exited with ${killedBy ?? code}.`), true);
    if (setupMeta) {
      return text(enrichSetupOutput(stdout, setupMeta.asJson, prefs, setupMeta.updatedLanguage));
    }
    if (formatStatus) {
      try {
        const snapshot = JSON.parse(stdout);
        return text(snapshot?.job ? renderSingleJobStatus(snapshot) : renderStatusList(snapshot));
      } catch {
        return text(stdout);
      }
    }
    return text(attachLanguageMarker ? appendLanguageMarker(stdout, prefs.outputLanguage) : stdout);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

const pending = new Map();
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (id, body) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`);
input.on('line', line => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  const { method, id, params = {} } = request;
  if (method === 'notifications/cancelled') pending.get(params.requestId)?.abort();
  if (id == null) return;
  if (method === 'initialize') return send(id, { result: {
    protocolVersion: params.protocolVersion ?? '2024-11-05', capabilities: { tools: {} },
    serverInfo: { name: 'codex-review-agy-adapter', version: '1.5.0' },
  } });
  if (method === 'ping') return send(id, { result: {} });
  if (method === 'tools/list') return send(id, { result: { tools } });
  if (method !== 'tools/call') return send(id, { error: { code: -32601, message: 'Method not found' } });
  const control = new AbortController();
  pending.set(id, control);
  execute(params, control.signal).then(result => {
    if (!control.signal.aborted) send(id, { result });
  }, error => {
    if (!control.signal.aborted) send(id, { result: text(error.message, true) });
  }).finally(() => pending.delete(id));
});
input.on('close', () => { for (const control of pending.values()) control.abort(); });
process.on('SIGTERM', () => input.close());
