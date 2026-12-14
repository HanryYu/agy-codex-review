import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const GITHUB_PR_URL_RE =
  /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/(?:files|commits|checks|changes))?(?:[?#][^\s]*)?/i;

const PR_WORKSPACES_DIR = 'pr-workspaces';
const PR_REPO_CACHE_DIR = 'pr-repo-cache';
const PR_WORKSPACE_INDEX = 'pr-workspaces-index.json';
const STALE_WORKTREE_MS = 24 * 60 * 60 * 1000;

const GENERIC_REVIEW_PHRASE_RE =
  /^(?:(?:请|帮我|帮忙|麻烦|可以|能不能|please|pls|can you|could you)\s*)*(?:(?:code\s+)?review|审查|评审|看|检查)(?:\s*(?:一下|下|看看|this|the|that|这个|该|此))*\s*(?:pr|pull\s*request)?\s*[。！!,.，?？]*$/iu;

function stripTrailingPunctuation(token) {
  return token.replace(/[),.;:!?，。；：！？】）>]+$/u, '');
}

export function extractGitHubPrReference(positionals) {
  if (!Array.isArray(positionals) || positionals.length === 0) return null;

  let matched = null;
  const remaining = [];

  for (const token of positionals) {
    if (!matched && typeof token === 'string') {
      const cleaned = stripTrailingPunctuation(token);
      const match = cleaned.match(GITHUB_PR_URL_RE);
      if (match) {
        const [, owner, repo, num] = match;
        matched = {
          owner,
          repo,
          repoSlug: `${owner}/${repo}`,
          number: Number(num),
          url: `https://github.com/${owner}/${repo}/pull/${num}`,
        };
        const leftover = token.replace(match[0], '').replace(/^[),.;:!?，。；：！？】）>]+/u, '').trim();
        if (leftover) remaining.push(leftover);
        continue;
      }
    }
    if (typeof token === 'string' && token.trim()) {
      remaining.push(token);
    }
  }

  if (!matched) return null;
  const focusText = remaining.join(' ').trim();
  return {
    ...matched,
    focusText,
    hasSpecificFocus: Boolean(focusText) && !GENERIC_REVIEW_PHRASE_RE.test(focusText),
  };
}

function runCommand(cmd, args, env, { cwd, timeout = 30_000, maxBuffer = 16 * 1024 * 1024 } = {}) {
  const run = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    env: { ...env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    timeout,
    maxBuffer,
  });
  return run;
}

function runGh(args, env, { timeout = 20_000, maxBuffer = 16 * 1024 * 1024 } = {}) {
  const run = runCommand('gh', args, env, { timeout, maxBuffer });
  if (run.error) {
    if (run.error.code === 'ENOENT') {
      throw new Error(
        'GitHub CLI (`gh`) is required to review GitHub PR URLs. Install `gh` and authenticate with `gh auth login`.',
      );
    }
    throw new Error(`Failed to run gh CLI: ${run.error.message}`);
  }
  if (run.status !== 0) {
    const detail = (run.stderr || run.stdout || '').trim();
    throw new Error(
      `Failed to fetch GitHub PR via \`gh\`: ${detail || `exit code ${run.status}`}. Check that you have access and run \`gh auth status\`.`,
    );
  }
  return run.stdout;
}

function runGit(args, env, { cwd, timeout = 120_000, maxBuffer = 16 * 1024 * 1024, allowFailure = false } = {}) {
  const run = runCommand('git', args, env, { cwd, timeout, maxBuffer });
  if (run.error) {
    if (allowFailure) return null;
    throw new Error(`Failed to run git: ${run.error.message}`);
  }
  if (run.status !== 0) {
    if (allowFailure) return null;
    const detail = (run.stderr || run.stdout || '').trim();
    throw new Error(`git ${args.slice(0, 3).join(' ')} failed: ${detail || `exit code ${run.status}`}`);
  }
  return run.stdout.trim();
}

export function fetchGitHubPrMetadata(prRef, env) {
  const fields = [
    'number',
    'title',
    'body',
    'url',
    'state',
    'isDraft',
    'author',
    'baseRefName',
    'headRefName',
    'baseRefOid',
    'headRefOid',
    'additions',
    'deletions',
    'changedFiles',
    'files',
  ].join(',');

  const stdout = runGh(['pr', 'view', String(prRef.number), '--repo', prRef.repoSlug, '--json', fields], env, {
    timeout: 20_000,
    maxBuffer: 4 * 1024 * 1024,
  });

  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`Could not parse GitHub PR metadata for ${prRef.url}.`);
  }

  return parsed;
}

export function inspectGitHubPr(prRef, env) {
  const pr = fetchGitHubPrMetadata(prRef, env);
  const files = Number.isFinite(pr.changedFiles)
    ? pr.changedFiles
    : Array.isArray(pr.files)
      ? pr.files.length
      : 0;
  const additions = Number.isFinite(pr.additions) ? pr.additions : 0;
  const deletions = Number.isFinite(pr.deletions) ? pr.deletions : 0;
  const lines = additions + deletions;
  const empty = files === 0 && lines === 0;
  const branchScope = pr.headRefName && pr.baseRefName ? ` (${pr.headRefName} -> ${pr.baseRefName})` : '';

  return {
    action: empty ? 'nothing-to-review' : 'choose-mode',
    scope: `GitHub PR ${prRef.repoSlug}#${prRef.number}${branchScope}`,
    files,
    recommended: files >= 1 && files <= 2 && lines <= 100 ? 'wait' : 'background',
  };
}

function remoteMatchesRepo(remoteUrl, repoSlug) {
  if (!remoteUrl) return false;
  const match = remoteUrl.trim().match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i);
  return Boolean(match && match[1].toLowerCase() === repoSlug.toLowerCase());
}

function findLocalReferenceObjectsDir(cwd, repoSlug, env) {
  const repoName = repoSlug.split('/')[1];
  const candidates = new Set();
  if (cwd) {
    candidates.add(cwd);
    const parent = path.dirname(cwd);
    if (parent && parent !== cwd) {
      candidates.add(path.join(parent, repoName));
    }
  }

  for (const dir of candidates) {
    if (!dir || !fs.existsSync(dir)) continue;
    const remotes = runGit(['remote', '-v'], env, { cwd: dir, timeout: 3000, allowFailure: true });
    if (!remotes) continue;
    const matched = remotes
      .split('\n')
      .some(line => remoteMatchesRepo(line.split(/\s+/)[1] || '', repoSlug));
    if (!matched) continue;
    const commonDir = runGit(['rev-parse', '--git-common-dir'], env, { cwd: dir, timeout: 3000, allowFailure: true });
    if (!commonDir) continue;
    const absObjects = path.resolve(dir, commonDir, 'objects');
    if (fs.existsSync(absObjects)) return absObjects;
  }
  return null;
}

function ensureAlternatesEntry(bareDir, objectsDir) {
  if (!objectsDir) return;
  const infoDir = path.join(bareDir, 'objects', 'info');
  fs.mkdirSync(infoDir, { recursive: true });
  const alternatesFile = path.join(infoDir, 'alternates');
  const existing = fs.existsSync(alternatesFile)
    ? fs.readFileSync(alternatesFile, 'utf8').split(/\r?\n/).filter(Boolean)
    : [];
  if (!existing.includes(objectsDir)) {
    existing.push(objectsDir);
    fs.writeFileSync(alternatesFile, `${existing.join('\n')}\n`, 'utf8');
  }
}

function safeSlug(value) {
  return String(value).replace(/[^A-Za-z0-9_.-]/g, '_');
}

function readWorkspaceIndex(dataDir) {
  const file = path.join(dataDir, PR_WORKSPACE_INDEX);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeWorkspaceIndex(dataDir, entries) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, PR_WORKSPACE_INDEX);
  fs.writeFileSync(file, `${JSON.stringify(entries.slice(-30), null, 2)}\n`, 'utf8');
}

export function recordPrWorkspace(dataDir, entry) {
  const entries = readWorkspaceIndex(dataDir).filter(item => item.worktreeDir !== entry.worktreeDir);
  entries.push({ ...entry, createdAt: Date.now() });
  writeWorkspaceIndex(dataDir, entries);
}

export function listRecordedPrWorkspaces(dataDir, { originCwd = null, conversationId = null } = {}) {
  const entries = readWorkspaceIndex(dataDir).filter(item => item?.worktreeDir && fs.existsSync(item.worktreeDir));
  const filtered = entries.filter(item => {
    if (conversationId && item.conversationId && item.conversationId !== conversationId) return false;
    if (originCwd && item.originCwd && item.originCwd !== originCwd) return false;
    return true;
  });
  return filtered.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

export function cleanupPrWorkspace(bareDir, worktreeDir, env) {
  if (!worktreeDir) return;
  try {
    if (bareDir && fs.existsSync(bareDir)) {
      runGit(['worktree', 'remove', '--force', worktreeDir], env, {
        cwd: bareDir,
        timeout: 15_000,
        allowFailure: true,
      });
      runGit(['worktree', 'prune'], env, { cwd: bareDir, timeout: 10_000, allowFailure: true });
    }
  } catch {}
  try {
    fs.rmSync(worktreeDir, { recursive: true, force: true });
  } catch {}
}

export function pruneStalePrWorkspaces(dataDir, env) {
  const root = path.join(dataDir, PR_WORKSPACES_DIR);
  if (!fs.existsSync(root)) return;
  const now = Date.now();
  const entries = readWorkspaceIndex(dataDir);
  const keptEntries = [];

  for (const entry of entries) {
    const expired = now - (entry.createdAt ?? 0) > STALE_WORKTREE_MS;
    if (expired && entry.worktreeDir) {
      cleanupPrWorkspace(entry.bareDir, entry.worktreeDir, env);
    } else if (entry.worktreeDir && fs.existsSync(entry.worktreeDir)) {
      keptEntries.push(entry);
    }
  }
  writeWorkspaceIndex(dataDir, keptEntries);

  try {
    for (const name of fs.readdirSync(root)) {
      const fullPath = path.join(root, name);
      try {
        const stat = fs.statSync(fullPath);
        if (now - stat.mtimeMs > STALE_WORKTREE_MS) {
          fs.rmSync(fullPath, { recursive: true, force: true });
        }
      } catch {}
    }
  } catch {}
}

export function prepareGitHubPrWorkspace(prRef, pr, { cwd, dataDir, env }) {
  pruneStalePrWorkspaces(dataDir, env);

  const cacheRoot = path.join(dataDir, PR_REPO_CACHE_DIR);
  const workspacesRoot = path.join(dataDir, PR_WORKSPACES_DIR);
  fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspacesRoot, { recursive: true, mode: 0o700 });

  const bareDir = path.join(cacheRoot, `${safeSlug(prRef.owner)}__${safeSlug(prRef.repo)}.git`);
  const remoteUrl = `https://github.com/${prRef.repoSlug}.git`;
  const isNewCache = !fs.existsSync(path.join(bareDir, 'HEAD'));

  if (isNewCache) {
    fs.mkdirSync(bareDir, { recursive: true, mode: 0o700 });
    runGit(['init', '--bare', bareDir], env, { timeout: 15_000 });
    runGit(['remote', 'add', 'origin', remoteUrl], env, { cwd: bareDir, timeout: 10_000 });
  }

  const localObjects = findLocalReferenceObjectsDir(cwd, prRef.repoSlug, env);
  if (localObjects) {
    ensureAlternatesEntry(bareDir, localObjects);
  }

  const authArgs = ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential'];
  const prHeadRef = `refs/codex-pr/pr-${prRef.number}-head`;
  const prBaseRef = `refs/codex-pr/pr-${prRef.number}-base`;
  const baseBranchSpec = pr?.baseRefName
    ? `+refs/heads/${pr.baseRefName}:${prBaseRef}`
    : null;
  const refspecs = [`+refs/pull/${prRef.number}/head:${prHeadRef}`];
  if (baseBranchSpec) refspecs.push(baseBranchSpec);

  // Use partial clone filter when no local objects are available to avoid downloading full repo history blobs.
  const fetchArgs = [...authArgs, 'fetch', '--no-tags', '--force'];
  if (!localObjects) {
    fetchArgs.push('--filter=blob:none');
  }
  fetchArgs.push('origin', ...refspecs);

  const fetched = runGit(fetchArgs, env, { cwd: bareDir, timeout: 180_000, allowFailure: true });
  if (fetched === null) {
    // Retry without --filter=blob:none in case the remote or git version does not support partial clone.
    runGit([...authArgs, 'fetch', '--no-tags', '--force', 'origin', ...refspecs], env, {
      cwd: bareDir,
      timeout: 180_000,
    });
  }

  const headCommit = runGit(['rev-parse', '--verify', `${prHeadRef}^{commit}`], env, {
    cwd: bareDir,
    timeout: 10_000,
  });

  // Resolve exact merge-base so the review diff matches the GitHub PR exactly.
  let baseCommit = null;
  const baseCandidates = [pr?.baseRefOid, baseBranchSpec ? prBaseRef : null].filter(Boolean);
  for (const candidate of baseCandidates) {
    const resolved = runGit(['rev-parse', '--verify', `${candidate}^{commit}`], env, {
      cwd: bareDir,
      timeout: 10_000,
      allowFailure: true,
    });
    if (!resolved) continue;
    const mergeBase = runGit(['merge-base', resolved, headCommit], env, {
      cwd: bareDir,
      timeout: 15_000,
      allowFailure: true,
    });
    baseCommit = mergeBase || resolved;
    break;
  }

  if (!baseCommit) {
    throw new Error(`Could not resolve base commit for GitHub PR ${prRef.url}.`);
  }

  const worktreeName = `${safeSlug(prRef.owner)}__${safeSlug(prRef.repo)}__pr-${prRef.number}-${process.pid}-${Date.now()}`;
  const worktreeDir = path.join(workspacesRoot, worktreeName);
  runGit([...authArgs, 'worktree', 'add', '--detach', worktreeDir, headCommit], env, {
    cwd: bareDir,
    timeout: 180_000,
  });

  return {
    bareDir,
    worktreeDir,
    headCommit,
    baseCommit,
    prLabel: `GitHub PR ${prRef.repoSlug}#${prRef.number} (${pr?.headRefName || headCommit.slice(0, 8)} -> ${pr?.baseRefName || baseCommit.slice(0, 8)})`,
  };
}
