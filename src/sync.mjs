import { watch as watchFs } from 'node:fs';
import path from 'node:path';
import { analyze as analyzeRepo } from './analyze.mjs';
import { computeAnalysisCapability, resolveAnalysisMode } from './analysis-mode.mjs';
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

export function headRevision(root) {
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
 * Reuses persisted snapshots across restarts when worktree fingerprint, pipeline version,
 * analysis mode, and runtime capabilities remain compatible.
 */
export async function sync(root, store, analyze, onStructure, options = {}) {
  const absRoot = path.resolve(root);
  const forceRefresh = options.forceRefresh ?? (analyze.forceRefresh === true);
  // A source edit can land while an analysis pass is running. Re-read
  // the full source snapshot before committing and retry against the newer snapshot.
  for (;;) {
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
      bypassCache: true,
    });
    const effectiveMode = cap.mode;
    const versionMatches = graph => expectedVersion == null || graph?.pipelineVersion === expectedVersion;
    const modeMatches = graph => !expectsCapability || graph?.analysis?.mode === effectiveMode;
    const capabilityMatches = graph => !expectsCapability || Boolean(graph?.analysis?.capabilityKey && graph.analysis.capabilityKey === cap.capabilityKey);
    const isCompatible = graph => Boolean(graph) && versionMatches(graph) && modeMatches(graph) && capabilityMatches(graph);
    const persistedMatches = persisted?.worktreeKey === key && isCompatible(persisted);
    if (!forceRefresh && !persisted && stamp === undefined && prior?.store === store && prior.key === key && isCompatible(prior.graph)) {
      return prior.graph;
    }
    if (!forceRefresh && persistedMatches) {
      recordHeadTransition(store, absRoot, head);
      cached.set(absRoot, { key, graph: persisted, store, stamp });
      return persisted;
    }

    const previous = persisted ?? (prior?.store === store ? prior.graph : null);
    const graph = await analyze(files, previous, onStructure, { analysisMode: effectiveMode, ...(pythonBin !== undefined ? { pythonBin } : {}) });
    // Never publish an analysis for a snapshot that ceased to be current while it ran.
    const currentFiles = readEligibleWorktreeFiles(absRoot);
    const currentKey = fingerprintTree(headRevision(absRoot), currentFiles);
    if (currentKey !== key) continue;

    graph.worktreeKey = key;
    // A writer may have committed even after the filesystem check. Compare
    // under SQLite's write lock and retry against the newer snapshot on conflict.
    if (store.save('WORKTREE', graph, stamp) === false) continue;
    recordHeadTransition(store, absRoot, head);
    cached.set(absRoot, { key, graph, store, stamp: store.changeStamp?.() });
    return graph;
  }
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
    running = sync(absRoot, store, analyze, notify, { forceRefresh: false })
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

/** Save analyzed snapshots for the newest commits cleanly offline. */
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
