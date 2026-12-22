import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { CodexAppServerClient } from '../vendor/codex-plugin-cc-v1.0.6/plugins/codex/scripts/lib/app-server.mjs';
import { getCodexAvailability } from '../vendor/codex-plugin-cc-v1.0.6/plugins/codex/scripts/lib/codex.mjs';

const SERVICE_NAME = 'agy_codex_mcp';
const DEFAULT_THREAD_PREFIX = 'AGY Codex Session';
const MODEL_ALIASES = new Map([['spark', 'gpt-5.3-codex-spark']]);

const DEFAULT_CAPABILITIES = {
  experimentalApi: false,
  requestAttestation: false,
  optOutNotificationMethods: [
    'item/agentMessage/delta',
    'item/reasoning/summaryTextDelta',
    'item/reasoning/summaryPartAdded',
    'item/reasoning/textDelta',
  ],
};

function shorten(text, limit = 60) {
  const normalized = String(text ?? '').trim().replace(/\s+/g, ' ');
  if (!normalized) return '';
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit - 3)}...`;
}

export function buildThreadDeepLink(threadId) {
  return threadId ? `codex://threads/${threadId}` : null;
}

export function resolveModelAlias(model) {
  if (typeof model !== 'string') return null;
  const trimmed = model.trim();
  if (!trimmed) return null;
  return MODEL_ALIASES.get(trimmed.toLowerCase()) ?? trimmed;
}

export function openThreadInCodexApp(threadId) {
  const deepLink = buildThreadDeepLink(threadId);
  if (!deepLink) {
    return { attempted: false, opened: false, deepLink: null, error: 'Missing threadId.' };
  }
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', deepLink] : [deepLink];
  const run = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (run.error) {
    return { attempted: true, opened: false, deepLink, error: run.error.message };
  }
  if (run.status !== 0) {
    return {
      attempted: true,
      opened: false,
      deepLink,
      error: (run.stderr || run.stdout || `Exited with status ${run.status}`).trim(),
    };
  }
  return { attempted: true, opened: true, deepLink, error: null };
}

function cleanStderr(stderr) {
  return String(stderr ?? '')
    .split(/\r?\n/)
    .map(line => line.trimEnd())
    .filter(line => line && !line.startsWith('WARNING: proceeding, even though we could not update PATH:'))
    .join('\n');
}

function extractReasoningText(value) {
  if (!value) return [];
  if (typeof value === 'string') {
    const t = value.replace(/\s+/g, ' ').trim();
    return t ? [t] : [];
  }
  if (Array.isArray(value)) return value.flatMap(extractReasoningText);
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return extractReasoningText(value.text);
    if ('summary' in value) return extractReasoningText(value.summary);
    if ('content' in value) return extractReasoningText(value.content);
    if ('parts' in value) return extractReasoningText(value.parts);
  }
  return [];
}

function extractThreadId(message) {
  return message?.params?.threadId ?? null;
}

function extractTurnId(message) {
  return message?.params?.turnId ?? message?.params?.turn?.id ?? null;
}

export function createTurnRecorder(rootThreadId) {
  const state = {
    rootThreadId,
    threadIds: new Set([rootThreadId]),
    threadTurnIds: new Map(),
    turnId: null,
    finalTurn: null,
    completed: false,
    finalAnswerSeen: false,
    pendingCollaborations: new Set(),
    activeSubagentTurns: new Set(),
    completionTimer: null,
    finalMessage: '',
    messages: [],
    mcpToolCallsMap: new Map(),
    mcpToolCallsOrder: [],
    commandExecutions: [],
    fileChanges: [],
    reasoningSummary: [],
    error: null,
  };

  function upsertMcpToolCall(item, threadId, turnId) {
    const id = item.id || `mcp-${state.mcpToolCallsOrder.length + 1}`;
    const existing = state.mcpToolCallsMap.get(id);
    const merged = {
      ...(existing ?? {}),
      ...item,
      id,
      threadId: threadId ?? existing?.threadId ?? rootThreadId,
      turnId: turnId ?? existing?.turnId ?? state.turnId,
      progress: existing?.progress ?? [],
    };
    if (!existing) state.mcpToolCallsOrder.push(id);
    state.mcpToolCallsMap.set(id, merged);
  }

  function appendMcpProgress(itemId, progressMessage, threadId, turnId) {
    if (!itemId) return;
    const existing = state.mcpToolCallsMap.get(itemId);
    if (existing) {
      existing.progress.push(progressMessage);
    } else {
      const placeholder = {
        id: itemId,
        type: 'mcpToolCall',
        status: 'inProgress',
        threadId: threadId ?? rootThreadId,
        turnId: turnId ?? state.turnId,
        progress: [progressMessage],
      };
      state.mcpToolCallsOrder.push(itemId);
      state.mcpToolCallsMap.set(itemId, placeholder);
    }
  }

  function recordItem(item, lifecycle, threadId, turnId) {
    if (!item || typeof item !== 'object') return;

    if (item.type === 'collabAgentToolCall') {
      if (!threadId || threadId === state.rootThreadId) {
        if (lifecycle === 'started' || item.status === 'inProgress') {
          state.pendingCollaborations.add(item.id);
        } else if (lifecycle === 'completed') {
          state.pendingCollaborations.delete(item.id);
        }
      }
      for (const receiverId of item.receiverThreadIds ?? []) {
        if (receiverId) state.threadIds.add(receiverId);
      }
      return;
    }

    if (item.type === 'mcpToolCall') {
      upsertMcpToolCall(item, threadId, turnId);
      return;
    }

    if (item.type === 'agentMessage') {
      if (lifecycle === 'completed') {
        const text = item.text ?? '';
        state.messages.push({
          id: item.id ?? null,
          threadId: threadId ?? state.rootThreadId,
          phase: item.phase ?? null,
          text,
        });
        if (text && (!threadId || threadId === state.rootThreadId)) {
          state.finalMessage = text;
          if (item.phase === 'final_answer') {
            state.finalAnswerSeen = true;
          }
        }
      }
      return;
    }

    if (item.type === 'reasoning' && lifecycle === 'completed') {
      for (const section of extractReasoningText(item.summary)) {
        if (!state.reasoningSummary.includes(section)) {
          state.reasoningSummary.push(section);
        }
      }
      return;
    }

    if (item.type === 'commandExecution' && lifecycle === 'completed') {
      state.commandExecutions.push({
        id: item.id ?? null,
        command: item.command ?? null,
        cwd: item.cwd ?? null,
        status: item.status ?? null,
        exitCode: item.exitCode ?? null,
        durationMs: item.durationMs ?? null,
        aggregatedOutput: item.aggregatedOutput ?? null,
      });
      return;
    }

    if (item.type === 'fileChange' && lifecycle === 'completed') {
      state.fileChanges.push(item);
    }
  }

  function belongsToTurn(message) {
    const msgThreadId = extractThreadId(message);
    if (!msgThreadId || !state.threadIds.has(msgThreadId)) return false;
    const trackedTurnId = state.threadTurnIds.get(msgThreadId) ?? null;
    const msgTurnId = extractTurnId(message);
    return trackedTurnId === null || msgTurnId === null || msgTurnId === trackedTurnId;
  }

  function getMcpToolCalls() {
    return state.mcpToolCallsOrder.map(id => state.mcpToolCallsMap.get(id));
  }

  return {
    state,
    recordItem,
    appendMcpProgress,
    belongsToTurn,
    getMcpToolCalls,
  };
}

async function withDirectClient(cwd, env, signal, fn) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error(
      `Codex CLI is not available (${availability.detail}). Install it with \`npm install -g @openai/codex\` and authenticate first.`,
    );
  }

  const client = await CodexAppServerClient.connect(cwd, {
    disableBroker: true,
    env,
    capabilities: DEFAULT_CAPABILITIES,
    clientInfo: {
      title: 'AGY Codex MCP',
      name: 'agy-codex-review',
      version: '1.8.0',
    },
  });

  const onAbort = () => {
    client.close().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      await client.close().catch(() => {});
      throw new Error('Request aborted.');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    return await fn(client);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await client.close().catch(() => {});
  }
}

export async function runCodexTurn({
  cwd,
  prompt,
  threadId: resumeThreadId = null,
  threadName = null,
  model = null,
  effort = null,
  sandbox = 'read-only',
  approvalPolicy = 'never',
  ephemeral = false,
  openInApp = false,
  outputSchema = null,
  timeoutMs = null,
  env = process.env,
  signal = null,
}) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0')) {
    throw new Error('Pass an absolute path for cwd.');
  }
  const trimmedPrompt = String(prompt ?? '').trim();
  if (!trimmedPrompt) {
    throw new Error('Pass a nonempty prompt.');
  }

  const resolvedModel = resolveModelAlias(model);
  const resolvedSandbox = sandbox || 'read-only';
  const resolvedApproval = approvalPolicy || 'never';
  const isEphemeral = Boolean(ephemeral);

  return withDirectClient(cwd, env, signal, async client => {
    let threadId = resumeThreadId ? String(resumeThreadId).trim() : null;
    let threadMeta = null;

    if (threadId) {
      const resumed = await client.request('thread/resume', {
        threadId,
        cwd,
        model: resolvedModel,
        approvalPolicy: resolvedApproval,
        sandbox: resolvedSandbox,
      });
      threadMeta = resumed?.thread ?? null;
      threadId = threadMeta?.id ?? threadId;
    } else {
      const started = await client.request('thread/start', {
        cwd,
        model: resolvedModel,
        approvalPolicy: resolvedApproval,
        sandbox: resolvedSandbox,
        serviceName: SERVICE_NAME,
        ephemeral: isEphemeral,
      });
      threadMeta = started?.thread ?? null;
      threadId = threadMeta?.id;
      if (!threadId) {
        throw new Error('Codex app-server did not return a thread ID.');
      }

      const effectiveTitle =
        typeof threadName === 'string' && threadName.trim()
          ? threadName.trim()
          : `${DEFAULT_THREAD_PREFIX}: ${shorten(trimmedPrompt, 56)}`;
      try {
        await client.request('thread/name/set', { threadId, name: effectiveTitle });
        if (threadMeta) threadMeta.name = effectiveTitle;
      } catch (err) {
        const msg = String(err?.message ?? err ?? '');
        if (!msg.includes('unknown variant') && !msg.includes('unknown method')) {
          throw err;
        }
      }
    }

    const recorder = createTurnRecorder(threadId);
    const { state } = recorder;
    const buffered = [];
    let resolveDone;
    let rejectDone;
    const donePromise = new Promise((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const clearTimer = () => {
      if (state.completionTimer) {
        clearTimeout(state.completionTimer);
        state.completionTimer = null;
      }
    };

    const finish = (turn = null) => {
      if (state.completed) return;
      clearTimer();
      state.completed = true;
      if (turn) {
        state.finalTurn = turn;
        if (!state.turnId) state.turnId = turn.id;
      } else if (!state.finalTurn) {
        state.finalTurn = { id: state.turnId ?? 'inferred-turn', status: 'completed' };
      }
      resolveDone(state);
    };

    const scheduleInferredFinish = () => {
      if (state.completed || state.finalTurn || !state.finalAnswerSeen) return;
      if (state.pendingCollaborations.size > 0 || state.activeSubagentTurns.size > 0) return;
      clearTimer();
      state.completionTimer = setTimeout(() => {
        state.completionTimer = null;
        if (state.completed || state.finalTurn || !state.finalAnswerSeen) return;
        if (state.pendingCollaborations.size > 0 || state.activeSubagentTurns.size > 0) return;
        finish(null);
      }, 250);
      state.completionTimer.unref?.();
    };

    const handleNotification = message => {
      switch (message.method) {
        case 'thread/started':
          if (message.params?.thread?.id) state.threadIds.add(message.params.thread.id);
          break;
        case 'turn/started': {
          const msgThreadId = message.params?.threadId ?? null;
          const msgTurnId = message.params?.turn?.id ?? null;
          if (msgThreadId) {
            state.threadIds.add(msgThreadId);
            if (msgTurnId) state.threadTurnIds.set(msgThreadId, msgTurnId);
            if (msgThreadId !== state.rootThreadId) state.activeSubagentTurns.add(msgThreadId);
          }
          break;
        }
        case 'item/started':
          recorder.recordItem(
            message.params?.item,
            'started',
            message.params?.threadId ?? null,
            message.params?.turnId ?? null,
          );
          break;
        case 'item/completed':
          recorder.recordItem(
            message.params?.item,
            'completed',
            message.params?.threadId ?? null,
            message.params?.turnId ?? null,
          );
          if (state.finalAnswerSeen) scheduleInferredFinish();
          break;
        case 'item/mcpToolCall/progress':
          recorder.appendMcpProgress(
            message.params?.itemId,
            message.params?.message ?? '',
            message.params?.threadId ?? null,
            message.params?.turnId ?? null,
          );
          break;
        case 'error':
          state.error = message.params?.error ?? { message: 'Unknown Codex error' };
          break;
        case 'turn/completed': {
          const msgThreadId = message.params?.threadId ?? null;
          if (msgThreadId && msgThreadId !== state.rootThreadId) {
            state.activeSubagentTurns.delete(msgThreadId);
            scheduleInferredFinish();
            break;
          }
          finish(message.params?.turn ?? null);
          break;
        }
        default:
          break;
      }
    };

    client.setNotificationHandler(message => {
      if (!state.turnId) {
        buffered.push(message);
        return;
      }
      if (message.method === 'thread/started' || recorder.belongsToTurn(message)) {
        handleNotification(message);
      }
    });

    const onExitWatch = client.exitPromise.then(() => {
      if (!state.completed) {
        rejectDone(client.exitError ?? new Error('codex app-server exited before turn completed.'));
      }
    });
    void onExitWatch.catch(() => {});

    let timeoutTimer = null;
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (!state.completed) {
          if (state.turnId) {
            client.request('turn/interrupt', { threadId, turnId: state.turnId }).catch(() => {});
          }
          rejectDone(new Error(`Codex turn timed out after ${timeoutMs}ms.`));
        }
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    try {
      const startResponse = await client.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: trimmedPrompt, text_elements: [] }],
        model: resolvedModel,
        effort: effort || null,
        outputSchema: outputSchema ?? null,
      });
      state.turnId = startResponse?.turn?.id ?? null;
      if (state.turnId) {
        state.threadTurnIds.set(state.rootThreadId, state.turnId);
      }
      for (const message of buffered) {
        if (message.method === 'thread/started' || recorder.belongsToTurn(message)) {
          handleNotification(message);
        }
      }
      buffered.length = 0;

      if (startResponse?.turn?.status && startResponse.turn.status !== 'inProgress') {
        finish(startResponse.turn);
      }

      await donePromise;
    } finally {
      clearTimer();
      if (timeoutTimer) clearTimeout(timeoutTimer);
      client.setNotificationHandler(null);
    }

    const deepLink = buildThreadDeepLink(threadId);
    const openResult = openInApp && !isEphemeral ? openThreadInCodexApp(threadId) : null;

    return {
      threadId,
      turnId: state.turnId,
      threadName: threadMeta?.name ?? null,
      ephemeral: isEphemeral,
      deepLink: isEphemeral ? null : deepLink,
      resumeCommand: isEphemeral ? null : `codex resume ${threadId}`,
      ...(openResult ? { openInApp: openResult } : {}),
      status: state.finalTurn?.status ?? 'unknown',
      finalMessage: state.finalMessage,
      messages: state.messages,
      mcpToolCalls: recorder.getMcpToolCalls(),
      commandExecutions: state.commandExecutions,
      fileChanges: state.fileChanges,
      reasoningSummary: state.reasoningSummary,
      error: state.error ?? state.finalTurn?.error ?? null,
      stderr: cleanStderr(client.stderr) || null,
    };
  });
}

function extractItemsFromTurns(turns) {
  const mcpToolCalls = [];
  const messages = [];
  let finalMessage = '';

  for (const turn of turns ?? []) {
    const turnId = turn?.id ?? null;
    for (const item of turn?.items ?? []) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'mcpToolCall') {
        mcpToolCalls.push({ ...item, turnId });
      } else if (item.type === 'agentMessage') {
        const text = item.text ?? '';
        messages.push({
          id: item.id ?? null,
          turnId,
          phase: item.phase ?? null,
          text,
        });
        if (text) finalMessage = text;
      }
    }
  }
  return { mcpToolCalls, messages, finalMessage };
}

export async function readCodexThread({
  cwd,
  threadId,
  includeTurns = true,
  turnId = null,
  env = process.env,
  signal = null,
}) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0')) {
    throw new Error('Pass an absolute path for cwd.');
  }
  const normalizedThreadId = String(threadId ?? '').trim();
  if (!normalizedThreadId) {
    throw new Error('Pass a nonempty thread_id.');
  }

  return withDirectClient(cwd, env, signal, async client => {
    const readResp = await client.request('thread/read', {
      threadId: normalizedThreadId,
      includeTurns: Boolean(includeTurns),
    });
    const thread = readResp?.thread ?? {};
    let turns = Array.isArray(thread.turns) ? thread.turns : [];

    // Fallback for paginated threads where thread/read omits inline turn items.
    if (includeTurns && (turns.length === 0 || turnId)) {
      try {
        const collectedItems = [];
        let cursor = null;
        for (let page = 0; page < 20; page += 1) {
          const pageResp = await client.request('thread/items/list', {
            threadId: normalizedThreadId,
            turnId: turnId || null,
            cursor,
            limit: 100,
          });
          const entries = Array.isArray(pageResp?.data) ? pageResp.data : [];
          collectedItems.push(...entries);
          cursor = pageResp?.nextCursor ?? null;
          if (!cursor) break;
        }
        if (collectedItems.length > 0) {
          const byTurn = new Map();
          for (const entry of collectedItems) {
            const tid = entry.turnId ?? 'unknown';
            if (!byTurn.has(tid)) byTurn.set(tid, { id: tid, items: [] });
            byTurn.get(tid).items.push(entry.item);
          }
          turns = [...byTurn.values()];
        }
      } catch {
        // Older codex versions may not support thread/items/list; keep thread/read turns.
      }
    }

    const filteredTurns = turnId ? turns.filter(t => t?.id === turnId) : turns;
    const { mcpToolCalls, messages, finalMessage } = extractItemsFromTurns(filteredTurns);

    return {
      threadId: thread.id ?? normalizedThreadId,
      name: thread.name ?? null,
      cwd: thread.cwd ?? null,
      source: thread.source ?? null,
      ephemeral: thread.ephemeral ?? null,
      createdAt: thread.createdAt ?? null,
      updatedAt: thread.updatedAt ?? null,
      deepLink: buildThreadDeepLink(thread.id ?? normalizedThreadId),
      resumeCommand: `codex resume ${thread.id ?? normalizedThreadId}`,
      turnCount: filteredTurns.length,
      finalMessage,
      messages,
      mcpToolCalls,
      turns: includeTurns ? filteredTurns : undefined,
    };
  });
}

export async function listCodexMcpServers({
  cwd,
  serverName = null,
  threadId = null,
  detail = null,
  env = process.env,
  signal = null,
}) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0')) {
    throw new Error('Pass an absolute path for cwd.');
  }

  return withDirectClient(cwd, env, signal, async client => {
    const servers = [];
    let cursor = null;
    for (let page = 0; page < 20; page += 1) {
      const params = {
        cursor,
        limit: 100,
        ...(serverName ? { serverName } : {}),
        ...(threadId ? { threadId } : {}),
        ...(detail ? { detail } : {}),
      };
      const resp = await client.request('mcpServerStatus/list', params);
      if (Array.isArray(resp?.data)) {
        servers.push(...resp.data);
      }
      cursor = resp?.nextCursor ?? null;
      if (!cursor) break;
    }

    return {
      count: servers.length,
      servers,
    };
  });
}
