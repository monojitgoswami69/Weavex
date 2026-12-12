import { analyze } from './analyze.mjs';
import { enrich, retainSummaries } from './enrich.mjs';

/**
 * Centralized worktree analyzer shared by:
 *   - weavex init
 *   - weavex sync
 *   - weavex watch
 *   - weavex serve
 *
 * Guarantees:
 *   - Valid existing AI summaries and summaryDigests are retained across sync/watch/serve.
 *   - Structural preview updates (onStructure) never clobber an enriched WORKTREE snapshot.
 *   - AI enrichment only runs when `enableEnrich` is true and an AI endpoint is configured;
 *     unavailable/failing AI endpoints never destroy previously retained valid summaries.
 */
export function createWorktreeAnalyzer({ store = null, enableEnrich = false, onEnrichSummary = null } = {}) {
  async function analyzeWorktree(files, previous, onStructure) {
    const graph = await analyze(files, previous, onStructure);

    // Always retain valid cached summaries from the prior snapshot first
    // (or from the current store WORKTREE if `previous` was not provided).
    let baseline = previous;
    if (!baseline?.nodes?.some(n => n.summary) && store) {
      try {
        const persisted = store.load('WORKTREE');
        if (persisted?.nodes?.some(n => n.summary)) baseline = persisted;
      } catch {
        // Ignore store read failures here; sync handles persistence safely.
      }
    }

    if (baseline?.nodes?.some(node => node.summary)) {
      retainSummaries(graph, baseline);
    }

    if (enableEnrich) {
      // Save static reconciled graph first (with retained summaries intact) before AI enrichment
      if (store) {
        try { store.save('WORKTREE', graph); } catch {}
      }
      try {
        await enrich(graph, baseline);
        const count = graph.nodes.filter(node => node.summary).length;
        onEnrichSummary?.(count);
      } catch (err) {
        graph.diagnostics ??= [];
        graph.diagnostics.push({ kind: 'enrichment', message: `AI enrichment skipped: ${err.message}` });
      }
    }

    return graph;
  }
  analyzeWorktree.pipelineVersion = analyze.pipelineVersion;
  return analyzeWorktree;
}
