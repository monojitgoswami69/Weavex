import { fingerprintTree } from './intake.mjs';
import { analyze } from './analyze.mjs';
import { enrich } from './enrich.mjs';
import { headRevision, treeFiles } from './sync.mjs';

// A single cached Git baseline per session. Never enrich historical code.
export function createHeadReader(root, store) {
  let revision, pending;
  const recent = new Map();
  const readHead = async () => {
    const head = headRevision(root);
    if (head === 'UNBORN') return null;
    if (revision !== head) {
      revision = head;
      pending = (async () => {
        const files = treeFiles(root, head);
        const key = fingerprintTree(head, files);
        const saved = store.load(head);
        const graph = saved?.pipelineVersion === analyze.pipelineVersion ? saved : await analyze(files);
        return { graph, key };
      })().catch(() => { if (revision === head) revision = undefined; return null; });
    }
    const baseline = await pending;
    if (!baseline) return null;
    const { graph, key } = baseline;
    const summaries = recent.get(key);
    if (!summaries) return graph;
    return { ...graph, nodes: graph.nodes.map(node => summaries.has(node.id)
      ? { ...node, summary: summaries.get(node.id) } : node) };
  };
  // Retain only a few worktree summary maps in memory. Reuse one only when
  // HEAD and the complete indexed tree match, never write AI into history.
  readHead.remember = graph => {
    if (!graph?.worktreeKey) return;
    const summaries = new Map(graph.nodes.filter(n => n.summary).map(n => [n.id, n.summary]));
    if (!summaries.size) return;
    recent.set(graph.worktreeKey, summaries);
    if (recent.size > 3) recent.delete(recent.keys().next().value);
  };
  return readHead;
}

export function createLiveEnrichment({ root, store, enabled, notify, publish }) {
  const configured = Boolean(process.env.WEAVEX_AI_URL && process.env.WEAVEX_AI_MODEL);
  const base = {
    configured, enabled: Boolean(enabled && configured),
    mode: process.env.WEAVEX_AI_MODE === 'source' ? 'source' : 'metadata',
    completed: 0, failed: 0, cached: 0, pending: 0, total: 0,
  };
  let state = { ...base, status: 'idle' };
  let active, lastKey, closed = false, queued;
  function update(status, progress = {}) {
    state = { ...base, ...progress, status };
    notify(state);
  }
  async function run(key, symbol, priorNodes) {
    const controller = new AbortController();
    active = controller;
    update('running');
    try {
      const stamp = store.changeStamp();
      const previous = store.load('WORKTREE');
      if (!previous || previous.worktreeKey !== key) return update('idle');
      const graph = { ...previous, nodes: previous.nodes.map(node => ({ ...node })) };
      await enrich(graph, previous, {
        root, symbol, priorNodes, signal: controller.signal,
        onProgress: progress => {
          if (controller.signal.aborted) return;
          // Cached nodes can settle by the thousand in a single event loop turn.
          if (progress.pending === 0 || progress.cached % 100 === 0 ||
              progress.completed !== state.completed || progress.failed !== state.failed) update('running', progress);
        },
      });
      // A superseded run cannot publish its answers on a newer snapshot.
      if (controller.signal.aborted) return;
      if (graph.nodes.some((node, i) => node.summaryDigest !== previous.nodes[i]?.summaryDigest)) {
        if (store.save('WORKTREE', graph, stamp) === false) {
          return update('idle', { message: 'Snapshot changed. Discarded stale analysis.' });
        }
        publish(graph);
      }
      update(state.failed && !state.completed ? 'failed' : 'completed', state);
    } catch {
      if (!controller.signal.aborted) update('failed', { ...state, message: 'Analysis failed. Check the model and try again.' });
    } finally {
      if (active === controller) {
        active = undefined;
        if (queued && !closed) {
          const next = queued;
          queued = undefined;
          void run(key, next);
        }
      }
    }
  }
  return {
    status: () => state,
    refresh(graph, priorNodes) {
      if (closed || !base.enabled || !graph.worktreeKey || graph.worktreeKey === lastKey) return;
      lastKey = graph.worktreeKey;
      queued = undefined;
      active?.abort();
      void run(lastKey, undefined, priorNodes);
    },
    request(id) {
      if (closed || !base.enabled || !lastKey) return false;
      if (active) {
        if (queued && queued !== id) return false;
        queued = id;
      } else void run(lastKey, id);
      return true;
    },
    close() { closed = true; active?.abort(); },
  };
}
