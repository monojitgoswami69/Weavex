import { analyze } from './analyze.mjs';
import { resolveAnalysisMode } from './analysis-mode.mjs';

/**
 * Centralized worktree analyzer shared by:
 *   - weavex init
 *   - weavex sync
 *   - weavex watch
 *   - weavex serve
 */
export function createWorktreeAnalyzer({ store = null, analysisMode = undefined, pythonBin = undefined } = {}) {
  const effectiveMode = resolveAnalysisMode(analysisMode);
  async function analyzeWorktree(files, previous, onStructure) {
    let baseline = previous;
    if (!baseline && store) {
      try {
        baseline = store.load('WORKTREE') ?? null;
      } catch {
        // Ignore store read failures here; sync handles persistence safely.
      }
    }
    return analyze(files, baseline, onStructure, {
      analysisMode: effectiveMode,
      ...(pythonBin !== undefined ? { pythonBin } : {}),
    });
  }
  analyzeWorktree.pipelineVersion = analyze.pipelineVersion;
  analyzeWorktree.analysisMode = effectiveMode;
  analyzeWorktree.supportsAnalysisCapability = true;
  if (pythonBin !== undefined) analyzeWorktree.pythonBin = pythonBin;
  return analyzeWorktree;
}
