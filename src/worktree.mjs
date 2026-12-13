import { analyze } from './analyze.mjs';
import { resolveAnalysisMode } from './analysis-mode.mjs';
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
export function createWorktreeAnalyzer({ store = null, enableEnrich = false, root, symbol, analysisMode = undefined, pythonBin = undefined, onProgress, onEnrichSummary = null } = {}) {
  const effectiveMode = resolveAnalysisMode(analysisMode);
  async function analyzeWorktree(files, previous, onStructure) {
    const graph = await analyze(files, previous, onStructure, {
      analysisMode: effectiveMode,
      ...(pythonBin !== undefined ? { pythonBin } : {}),
    });

    // Always retain valid cached summaries from the prior snapshot first
    // (or from the current store WORKTREE if `previous` was not provided).
    let baseline = previous;
    if (!baseline && store) {
      try {
        const persisted = store.load('WORKTREE');
        if (persisted?.nodes?.some(n => n.summary)) baseline = persisted;
      } catch {
        // Ignore store read failures here; sync handles persistence safely.
      }
    }

    if (!enableEnrich && baseline?.nodes?.some(node => node.summary)) {
      retainSummaries(graph, baseline);
    }

    if (enableEnrich) {
      try {
        await enrich(graph, baseline, { root, symbol, onProgress });
        const count = graph.nodes.filter(node => node.summary).length;
        onEnrichSummary?.(count);
      } catch (err) {
        if (symbol) throw err;
        graph.diagnostics ??= [];
        graph.diagnostics.push({ kind: 'enrichment', message: `AI enrichment skipped: ${err.message}` });
      }
    }

    return graph;
  }
  analyzeWorktree.pipelineVersion = analyze.pipelineVersion;
  analyzeWorktree.analysisMode = effectiveMode;
  analyzeWorktree.supportsAnalysisCapability = true;
  if (pythonBin !== undefined) analyzeWorktree.pythonBin = pythonBin;
  // Explicit --enrich is an instruction to run the analyzer even for an unchanged tree.
  analyzeWorktree.forceRefresh = enableEnrich;
  return analyzeWorktree;
}
