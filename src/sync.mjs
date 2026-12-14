import { watch as watchFs } from 'node:fs';
import path from 'node:path';
import { analyze as analyzeRepo } from './analyze.mjs';
import { computeAnalysisCapability, resolveAnalysisMode } from './analysis-mode.mjs';
import {
  MAX_EXTRA_BYTES,
  SKIP_DIRS,
  clearIntakeCache,
  fingerprintTree,
  isEligibleFile,
  isSourceCodeFile,
  loadIgnoreRules,
  readEligibleWorktreeFiles,
  runGit,
  runGitAsync,
} from './intake.mjs';

const cached = new Map();

// ST-01: bounded conflict handling. The first few conflicts retry immediately
// (one-off edits); beyond that we back off, and after MAX_TOTAL_ATTEMPTS we stop
// and return the last committed snapshot so continuous edits cannot livelock.
const MAX_CONSECUTIVE_CONFLICTS = 3;
const MAX_TOTAL_ATTEMPTS = 8;
const CONFLICT_BACKOFF_MS = 150;
const MAX_BACKOFF_MS = 2000;
const DEBOUNCE_MS = 80;
const MAX_DEBOUNCE_WAIT_MS = 1500;
const GIT_POLL_MS = 1000;
const FALLBACK_POLL_MS = 5000;

/** Snapshot retention (ST-09): newest N commit snapshots are kept; WORKTREE never pruned. */
export const DEFAULT_SNAPSHOT_RETENTION = 20;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function resolveRetention(value) {
  const raw = value ?? process.env.WEAVEX_SNAPSHOT_RETENTION;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_SNAPSHOT_RETENTION;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_SNAPSHOT_RETENTION;
  return Math.floor(parsed);
}

function pruneSnapshotsSafe(store, keep) {
  try { store.pruneSnapshots?.(keep); } catch { /* retention is best-effort */ }
}

export function headRevision(root) {
  try {
    return runGit(root, ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'UNBORN';
  }
}

async function headRevisionAsync(root) {
  try {
    return (await runGitAsync(root, ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' })).trim();
  } catch {
    return 'UNBORN';
  }
}

function filterStatusRecords(raw) {
  return raw.toString('utf8').split('\0').filter(Boolean).filter((record) => {
    const relPath = record.slice(3);
    return !relPath.split('/').some((part) => part === '.weavex' || part.startsWith('.weavex'));
  }).join('\0');
}

function statusSignature(root) {
  try {
    return filterStatusRecords(runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']));
  } catch {
    return '';
  }
}

async function statusSignatureAsync(root) {
  try {
    return filterStatusRecords(await runGitAsync(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']));
  } catch {
    return '';
  }
}

function ignoredWatchPath(filename) {
  if (!filename) return false;
  const value = filename.toString();
  const parts = value.split(/[\\/]/);
  // Mirrors intake eligibility: ignored directories never trigger refresh work.
  if (parts.some((part) => part === '.git' || part === '.weavex' || part.startsWith('.weavex') || SKIP_DIRS.has(part))) return true;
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

// ST-14: process-local semantic caches are non-enumerable and never persisted.
// When a DB-loaded snapshot replaces the in-memory one, reattach compatible
// caches. Every consumer re-validates provenance (per-file hashes, jsKey,
// configKey, appModel.key), so a stale cache can never leak into a new analysis.
const SEMANTIC_CACHE_FIELDS = ['_trees', '_apps', '_jsKey', '_jsSnapshot', '_configKey'];
function reattachSemanticCache(source, target) {
  if (!source || !target || source === target) return;
  if (source.pipelineVersion !== target.pipelineVersion) return;
  for (const field of SEMANTIC_CACHE_FIELDS) {
    if (Object.hasOwn(source, field) && !Object.hasOwn(target, field)) {
      Object.defineProperty(target, field, { value: source[field], configurable: true, writable: true, enumerable: false });
    }
  }
  // _python is validated against previous.files hashes, so only reattach it when
  // both snapshots describe the exact same worktree content.
  if (source.worktreeKey === target.worktreeKey && Object.hasOwn(source, '_python') && !Object.hasOwn(target, '_python')) {
    Object.defineProperty(target, '_python', { value: source._python, configurable: true, writable: true, enumerable: false });
  }
}

/**
 * Analyze the current tracked and non-ignored untracked worktree.
 * Reuses persisted snapshots across restarts when worktree fingerprint, pipeline version,
 * analysis mode, and runtime capabilities remain compatible.
 *
 * Options: `acceptOtherModes` (used by live-watch refreshes) accepts a persisted
 * snapshot with a matching worktreeKey even when another process published it in
 * a different analysis mode, preventing cross-process mode ping-pong (ST-06).
 * One-shot sync keeps strict mode transitions.
 * Returns the last committed snapshot (or null when none exists) if the worktree
 * never settles within the conflict budget (ST-01).
 */
export async function sync(root, store, analyze, onStructure, options = {}) {
  const absRoot = path.resolve(root);
  const forceRefresh = options.forceRefresh ?? (analyze.forceRefresh === true);
  const acceptOtherModes = options.acceptOtherModes === true;
  const retention = resolveRetention(options.retention);
  let conflicts = 0;
  let attempts = 0;
  // A source edit can land while an analysis pass is running. Re-read
  // the full source snapshot before committing and retry against the newer snapshot.
  for (;;) {
    attempts += 1;
    const head = headRevision(absRoot);
    const files = readEligibleWorktreeFiles(absRoot);
    const key = fingerprintTree(head, files);

    const prior = cached.get(absRoot);
    const stamp = store.changeStamp?.();
    // Keep the compiler's in-memory facts for unchanged snapshots. Reload only
    // when another writer has actually published since this process last read.
    const fresh = stamp !== undefined && prior?.store === store && prior.stamp === stamp;
    const persisted = fresh ? prior.graph : loadPrevious(store, 'WORKTREE');
    const expectedVersion = analyze.pipelineVersion ?? null;
    const expectsCapability = Boolean(analyze.supportsAnalysisCapability);
    const requestedMode = options.analysisMode ?? analyze.analysisMode;
    const pythonBin = options.pythonBin ?? analyze.pythonBin;
    const cap = computeAnalysisCapability(files, {
      analysisMode: requestedMode,
      pythonBin,
      pipelineVersion: expectedVersion,
    });
    const effectiveMode = cap.mode;
    const versionMatches = graph => expectedVersion == null || graph?.pipelineVersion === expectedVersion;
    const modeMatches = graph => !expectsCapability || graph?.analysis?.mode === effectiveMode;
    const capabilityMatches = graph => !expectsCapability || Boolean(graph?.analysis?.capabilityKey && graph.analysis.capabilityKey === cap.capabilityKey);
    const isCompatible = graph => Boolean(graph) && versionMatches(graph) && modeMatches(graph) && capabilityMatches(graph);
    const persistedMatches = persisted?.worktreeKey === key
      && (acceptOtherModes ? versionMatches(persisted) : isCompatible(persisted));
    if (!forceRefresh && !persisted && stamp === undefined && prior?.store === store && prior.key === key && isCompatible(prior.graph)) {
      return prior.graph;
    }
    if (!forceRefresh && persistedMatches) {
      recordHeadTransition(store, absRoot, head);
      cached.set(absRoot, { key, graph: persisted, store, stamp });
      return persisted;
    }

    const previous = persisted ?? (prior?.store === store ? prior.graph : null);
    if (persisted && prior?.store === store && prior.graph) reattachSemanticCache(prior.graph, persisted);
    // ST-01: publish a structural preview only on the first attempt; discarded
    // retry iterations must not broadcast previews for snapshots never committed.
    const graph = await analyze(files, previous, conflicts === 0 ? onStructure : undefined, { analysisMode: effectiveMode, ...(pythonBin !== undefined ? { pythonBin } : {}) });
    // Never publish an analysis for a snapshot that ceased to be current while it ran.
    const currentFiles = readEligibleWorktreeFiles(absRoot);
    const currentKey = fingerprintTree(headRevision(absRoot), currentFiles);
    if (currentKey !== key) {
      conflicts += 1;
      if (attempts >= MAX_TOTAL_ATTEMPTS) break;
      if (conflicts > MAX_CONSECUTIVE_CONFLICTS) {
        await sleep(Math.min(MAX_BACKOFF_MS, CONFLICT_BACKOFF_MS * 2 ** (conflicts - MAX_CONSECUTIVE_CONFLICTS - 1)));
      }
      continue;
    }

    graph.worktreeKey = key;
    // A writer may have committed even after the filesystem check. Compare
    // under SQLite's write lock and retry against the newer snapshot on conflict.
    if (store.save('WORKTREE', graph, stamp) === false) {
      conflicts += 1;
      if (attempts >= MAX_TOTAL_ATTEMPTS) break;
      if (conflicts > MAX_CONSECUTIVE_CONFLICTS) {
        await sleep(Math.min(MAX_BACKOFF_MS, CONFLICT_BACKOFF_MS * 2 ** (conflicts - MAX_CONSECUTIVE_CONFLICTS - 1)));
      }
      continue;
    }
    recordHeadTransition(store, absRoot, head);
    cached.set(absRoot, { key, graph, store, stamp: store.changeStamp?.() });
    pruneSnapshotsSafe(store, retention);
    return graph;
  }
  // Conflict budget exhausted under continuous edits: return the last COMMITTED
  // snapshot (never the discarded in-flight analysis). The watcher's debounce
  // re-enters sync on the next change; null means nothing was ever committed.
  const prior = cached.get(absRoot);
  return loadPrevious(store, 'WORKTREE') ?? (prior?.store === store ? prior.graph : null) ?? null;
}

function recordHeadTransition(store, absRoot, currentHead) {
  if (!currentHead || currentHead === 'UNBORN' || typeof store?.getMeta !== 'function' || typeof store?.setMeta !== 'function') {
    return;
  }
  try {
    const prevState = store.getMeta('head_state');
    if (prevState?.head === currentHead) return;
    if (prevState?.head && prevState.head !== 'UNBORN' && prevState.head !== currentHead) {
      let prevReachable = false;
      let currReachable = true;
      try {
        runGit(absRoot, ['cat-file', '-e', `${prevState.head}^{commit}`], { encoding: 'utf8' });
        prevReachable = true;
      } catch {
        prevReachable = Boolean(store.load(prevState.head));
      }
      store.setMeta('last_head_transition', {
        kind: 'head-transition',
        previousHead: prevState.head,
        currentHead,
        previousSnapshotAvailable: prevReachable,
        currentSnapshotAvailable: currReachable,
        timestamp: new Date().toISOString(),
      });
    }
    store.setMeta('head_state', { head: currentHead, updatedAt: new Date().toISOString() });
  } catch {
    // Non-fatal metadata persistence
  }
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

function publishedSnapshotIdentity(graph) {
  if (!graph || typeof graph !== 'object') return '';
  return [
    graph.worktreeKey ?? '',
    graph.pipelineVersion ?? '',
    graph.phase ?? 'complete',
    graph.analysis?.mode ?? '',
    graph.analysis?.capabilityKey ?? '',
  ].join('|');
}

/** Lazily analyze and cache the current Git HEAD structural baseline for change reporting. */
export function createHeadReader(root, store) {
  let revision;
  let pending;
  const readHead = async () => {
    const head = headRevision(root);
    if (head === 'UNBORN') return null;
    if (revision !== head) {
      revision = head;
      pending = (async () => {
        const files = treeFiles(root, head);
        const saved = store?.load(head);
        return saved?.pipelineVersion === analyzeRepo.pipelineVersion ? saved : await analyzeRepo(files);
      })().catch(() => {
        if (revision === head) revision = undefined;
        return null;
      });
    }
    return await pending;
  };
  return readHead;
}

/** Watch the worktree and HEAD. Changes are debounced and idle snapshots are skipped. */
export async function watch(root, store, analyze, onUpdate) {
  const absRoot = path.resolve(root);
  let closed = false;
  let running;
  let pending = false;
  let timer;
  let maxTimer;
  let fsEventPending = false;
  let lastPublishedGraph = null;
  let lastPublishedIdentity = '';
  const notify = (graph) => {
    if (closed || !graph) return;
    if (graph.phase !== 'structural') {
      lastPublishedGraph = graph;
      lastPublishedIdentity = publishedSnapshotIdentity(graph);
    }
    onUpdate(graph);
  };
  const refresh = () => {
    if (closed) return;
    if (running) {
      pending = true;
      return;
    }
    fsEventPending = false;
    clearTimeout(maxTimer);
    maxTimer = undefined;
    // Background refreshes accept a persisted snapshot published by another
    // process in a different mode when the worktree is unchanged (ST-06).
    running = sync(absRoot, store, analyze, notify, { forceRefresh: false, acceptOtherModes: true })
      .then(graph => {
        if (!graph) return;
        const nextIdentity = publishedSnapshotIdentity(graph);
        if (graph !== lastPublishedGraph || nextIdentity !== lastPublishedIdentity) {
          notify(graph);
        }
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
    fsEventPending = true;
    clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; refresh(); }, DEBOUNCE_MS);
    // maxWait: continuous activity can no longer starve updates (ST-04).
    if (!maxTimer) {
      maxTimer = setTimeout(() => {
        maxTimer = undefined;
        clearTimeout(timer);
        timer = undefined;
        refresh();
      }, MAX_DEBOUNCE_WAIT_MS);
    }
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
  // Git status/refs are polled ASYNC so spawns never block the event loop
  // (ST-03); a refresh is triggered only when the signature actually changes.
  let polling = false;
  const gitPoller = setInterval(async () => {
    if (closed || polling) return;
    polling = true;
    try {
      const next = `${await headRevisionAsync(absRoot)}\0${await statusSignatureAsync(absRoot)}`;
      if (closed) return;
      if (next !== observed) {
        observed = next;
        schedule();
      }
    } finally {
      polling = false;
    }
  }, GIT_POLL_MS);
  // The slower fallback only re-checks when an FS event fired since the last
  // refresh; an idle watcher performs no full scans (ST-03).
  const fallbackPoller = setInterval(() => {
    if (fsEventPending) schedule();
  }, FALLBACK_POLL_MS);
  return () => {
    closed = true;
    clearTimeout(timer);
    clearTimeout(maxTimer);
    clearInterval(gitPoller);
    clearInterval(fallbackPoller);
    fsWatcher?.close();
    // ST-12: release this root's module-level caches when the watcher closes.
    cached.delete(absRoot);
    clearIntakeCache(absRoot);
    return running;
  };
}

/** Save analyzed snapshots for the newest commits cleanly offline. */
export async function history(root, store, analyze, limit = 20, options = {}) {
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
  // ST-09: bound snapshot retention (newest N commits + WORKTREE). An explicit
  // history limit larger than the configured retention is honored for this call.
  pruneSnapshotsSafe(store, Math.max(resolveRetention(options.retention), count));
  return revisions;
}
