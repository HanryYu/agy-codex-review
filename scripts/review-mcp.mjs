import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const WATCHED_FILES = ['mcp-handler.mjs', 'pr-review.mjs', 'preferences.mjs', 'codex-session.mjs'];

let initialized = false;
let currentStamp = null;
let currentBundle = null;
let loadingPromise = null;
let watchTimer = null;

const pending = new Map();
const send = (id, body) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`);
const notify = (method, params) => {
  const payload = params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
};
const errorResult = message => ({ content: [{ type: 'text', text: message }], isError: true });

function computeVersionStamp() {
  return WATCHED_FILES.map(file => {
    try {
      const stat = fs.statSync(path.join(scriptsDir, file));
      return `${file}:${stat.mtimeMs}:${stat.size}`;
    } catch {
      return `${file}:missing`;
    }
  }).join('|');
}

async function importFresh(file, stamp) {
  const url = pathToFileURL(path.join(scriptsDir, file));
  url.searchParams.set('v', stamp);
  return import(url.href);
}

async function ensureBundle({ notifyOnChange = false } = {}) {
  const stamp = computeVersionStamp();
  if (currentBundle && currentStamp === stamp) return currentBundle;
  if (loadingPromise) return loadingPromise;

  const previousStamp = currentStamp;
  loadingPromise = (async () => {
    const [preferences, prReview, codexSession, handler] = await Promise.all([
      importFresh('preferences.mjs', stamp),
      importFresh('pr-review.mjs', stamp),
      importFresh('codex-session.mjs', stamp),
      importFresh('mcp-handler.mjs', stamp),
    ]);
    currentStamp = stamp;
    currentBundle = { handler, deps: { preferences, prReview, codexSession } };
    if (notifyOnChange && initialized && previousStamp && previousStamp !== stamp) {
      notify('notifications/tools/list_changed');
    }
    return currentBundle;
  })();

  try {
    return await loadingPromise;
  } catch (error) {
    if (currentBundle) return currentBundle;
    throw error;
  } finally {
    loadingPromise = null;
  }
}

function startWatcher() {
  try {
    const watcher = fs.watch(scriptsDir, (_event, filename) => {
      if (filename && !WATCHED_FILES.includes(filename)) return;
      if (watchTimer) clearTimeout(watchTimer);
      watchTimer = setTimeout(() => {
        watchTimer = null;
        ensureBundle({ notifyOnChange: true }).catch(() => {});
      }, 150);
      watchTimer.unref?.();
    });
    watcher.unref?.();
  } catch {
    // Fallback: ensureBundle() still checks file mtimes on every MCP request.
  }
}

startWatcher();

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  const { method, id, params = {} } = request;
  if (method === 'notifications/cancelled') {
    pending.get(params.requestId)?.abort();
    return;
  }
  if (id == null) return;

  if (method === 'ping') {
    send(id, { result: {} });
    return;
  }

  if (method === 'initialize') {
    initialized = true;
    ensureBundle()
      .then(({ handler }) => {
        send(id, {
          result: {
            protocolVersion: params.protocolVersion ?? '2024-11-05',
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: 'codex-review-agy-adapter', version: handler.SERVER_VERSION ?? '1.8.0' },
          },
        });
      })
      .catch(error => {
        send(id, { error: { code: -32603, message: error.message } });
      });
    return;
  }

  if (method === 'tools/list') {
    ensureBundle()
      .then(({ handler }) => {
        send(id, { result: { tools: handler.getTools() } });
      })
      .catch(error => {
        send(id, { error: { code: -32603, message: error.message } });
      });
    return;
  }

  if (method !== 'tools/call') {
    send(id, { error: { code: -32601, message: 'Method not found' } });
    return;
  }

  const control = new AbortController();
  pending.set(id, control);
  ensureBundle({ notifyOnChange: true })
    .then(({ handler, deps }) => handler.execute(params, control.signal, deps))
    .then(
      result => {
        if (!control.signal.aborted) send(id, { result });
      },
      error => {
        if (!control.signal.aborted) send(id, { result: errorResult(error.message) });
      },
    )
    .finally(() => pending.delete(id));
});

input.on('close', () => {
  for (const control of pending.values()) control.abort();
});
process.on('SIGTERM', () => input.close());
