import { watch as watchFs } from 'node:fs';
import path from 'node:path';
import {
  MAX_EXTRA_BYTES,
  fingerprintTree,
  isEligibleFile,
  isSourceCodeFile,
  loadIgnoreRules,
  readEligibleWorktreeFiles,
  runGit,
} from './intake.mjs';

const cached = new Map();

function headRevision(root) {
  try {
    return runGit(root, ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'UNBORN';
  }
}

function statusSignature(root) {
  try {
    const raw = runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    return raw.toString('utf8').split('\0').filter(Boolean).filter((record) => {
      const relPath = record.slice(3);
      return !relPath.split('/').some((part) => part === '.weavex' || part.startsWith('.weavex'));
    }).join('\0');
  } catch {
    return '';
  }
}

function ignoredWatchPath(filename) {
  if (!filename) return false;
  const value = filename.toString();
  const parts = value.split(/[\\/]/);
  if (parts.some((part) => part === '.git' || part === '.weavex' || part.startsWith('.weavex'))) return true;
  const base = parts.at(-1);
  return /^\.env(?:rc)?(?:\.|$)/i.test(base) && !/^\.env\.(?:example|sample|template)$/i.test(base);
}

function loadPrevious(store, revision) {
  try {
    return store.load(revision);
  } catch {
    return undefined;
  }
}

/**
 * Analyze the current tracked and non-ignored untracked worktree.
 * Preserves persisted snapshots across process restarts when the worktree fingerprint
 * and pipeline version already match, preventing accidental enrichment loss.
 */
export async function sync(root, store, analyze, onStructure) {
  const absRoot = path.resolve(root);
  const head = headRevision(absRoot);
  const files = readEligibleWorktreeFiles(absRoot);
  const key = fingerprintTree(head, files);

  const prior = cached.get(absRoot);
  if (prior?.key === key) return prior.graph;

  const persisted = loadPrevious(store, 'WORKTREE');
  const expectedVersion = analyze.pipelineVersion ?? null;
  if (persisted && persisted.worktreeKey === key &&
      (expectedVersion == null || persisted.pipelineVersion === expectedVersion)) {
    cached.set(absRoot, { key, graph: persisted });
    return persisted;
  }

  const graph = await analyze(files, prior?.graph ?? persisted, onStructure);
  graph.worktreeKey = key;
  store.save('WORKTREE', graph);
  cached.set(absRoot, { key, graph });
  return graph;
}

/**
 * Read eligible files from a historical Git revision using the exact same
 * intake and size rules as the worktree scanner.
 */
export function treeFiles(root, revision) {
  const absRoot = path.resolve(root);
  const ignoreRules = loadIgnoreRules(absRoot);
  const raw = runGit(absRoot, ['ls-tree', '-r', '-l', '-z', '--full-tree', revision]);
  const entries = [];
  for (const record of raw.toString('utf8').split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const headerParts = record.slice(0, tab).trim().split(/\s+/);
    const [mode, type, objectId, sizeStr] = headerParts;
    const size = Number(sizeStr);
    const relPath = record.slice(tab + 1);
    if (type !== 'blob' || mode === '120000') continue;
    if (!isEligibleFile(relPath, ignoreRules)) continue;
    if (!isSourceCodeFile(relPath) && Number.isFinite(size) && size > MAX_EXTRA_BYTES) continue;
    entries.push([relPath, objectId]);
  }
  const contents = entries.length
    ? runGit(absRoot, ['cat-file', '--batch'], { input: Buffer.from(`${entries.map(([, oid]) => oid).join('\n')}\n`) })
    : Buffer.alloc(0);
  const files = Object.create(null);
  let offset = 0;
  for (const [relPath] of entries) {
    const headerEnd = contents.indexOf(10, offset);
    if (headerEnd < 0) throw new Error('Invalid git cat-file batch response');
    const header = contents.toString('ascii', offset, headerEnd).split(' ');
    const size = Number(header[2]);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid git cat-file object size');
    const start = headerEnd + 1;
    files[relPath] = contents.toString('utf8', start, start + size);
    offset = start + size + 1;
  }
  return files;
}

/** Watch the worktree and HEAD. Changes are debounced and idle snapshots are skipped. */
export async function watch(root, store, analyze, onUpdate) {
  const absRoot = path.resolve(root);
  let closed = false;
  let running;
  let pending = false;
  let timer;
  const notify = (graph) => {
    if (!closed) onUpdate(graph);
  };
  const refresh = () => {
    if (closed) return;
    if (running) {
      pending = true;
      return;
    }
    const before = cached.get(absRoot)?.key;
    running = sync(absRoot, store, analyze, notify)
      .then(graph => {
        if (cached.get(absRoot)?.key !== before) notify(graph);
      })
      .catch(error => console.error('weavex: refresh failed:', error.message))
      .finally(() => {
        running = undefined;
        if (pending && !closed) {
          pending = false;
          refresh();
        }
      });
  };
  notify(await sync(absRoot, store, analyze, notify));
  const schedule = (filename) => {
    if (closed || ignoredWatchPath(filename)) return;
    clearTimeout(timer);
    timer = setTimeout(refresh, 80);
  };
  let fsWatcher;
  try {
    fsWatcher = watchFs(absRoot, { recursive: true }, (_event, filename) => schedule(filename));
    fsWatcher.on('error', () => {});
  } catch {
    try {
      fsWatcher = watchFs(absRoot, (_event, filename) => schedule(filename));
      fsWatcher.on('error', () => {});
    } catch {
      fsWatcher = undefined;
    }
  }
  let observed = `${headRevision(absRoot)}\0${statusSignature(absRoot)}`;
  // Git status and refs are polled cheaply; a slower full scan catches missed FS events.
  const gitPoller = setInterval(() => {
    const next = `${headRevision(absRoot)}\0${statusSignature(absRoot)}`;
    if (next !== observed) {
      observed = next;
      schedule();
    }
  }, 1000);
  const fallbackPoller = setInterval(schedule, 5000);
  return () => {
    closed = true;
    clearTimeout(timer);
    clearInterval(gitPoller);
    clearInterval(fallbackPoller);
    fsWatcher?.close();
    return running;
  };
}

/** Save analyzed snapshots for the newest commits without AI enrichment. */
export async function history(root, store, analyze, limit = 20) {
  const absRoot = path.resolve(root);
  const count = Math.max(0, Math.floor(Number(limit) || 0));
  if (!count) return [];
  let revisions;
  try {
    revisions = runGit(absRoot, ['log', `-${count}`, '--format=%H'], { encoding: 'utf8' })
      .split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
  } catch {
    return [];
  }
  let existing = new Set();
  try {
    existing = new Set(store.list());
  } catch {
    // A store without list support simply rebuilds requested snapshots.
  }
  let previous;
  for (const revision of revisions.slice().reverse()) {
    let graph = existing.has(revision) ? loadPrevious(store, revision) : undefined;
    if (!graph || graph.pipelineVersion !== analyze.pipelineVersion) {
      graph = await analyze(treeFiles(absRoot, revision), previous);
      store.save(revision, graph);
    }
    previous = graph;
  }
  return revisions;
}
