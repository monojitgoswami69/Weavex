/**
 * plan_change: given a symbol an agent intends to edit, return the SAFE sequence
 * of steps grounded in the graph — blast radius, test gaps, compatibility shim for
 * hubs, cross-service coordination, and a final verify. Agents love actionable
 * plans; this turns the risk assessment into an ordered workflow.
 */
import { assessChange } from './risk.mjs';
import { selectAffectedTests } from './test-selector.mjs';

export function planChange(graph, symbol, { intent = null, depth = 3 } = {}) {
  const risk = assessChange(graph, symbol, { depth });
  const node = (graph.nodes ?? []).find(n => n.id === risk.symbol);
  const affected = selectAffectedTests({
    afterGraph: graph,
    changedNodeIds: [risk.symbol],
    changedFiles: node?.file ? [node.file] : [],
    files: graph.files ?? {},
  });

  const steps = [];
  const push = (action, detail, extra = {}) => steps.push({ order: steps.length + 1, action, detail, ...extra });

  push('review-blast-radius',
    `${risk.blastTotal} symbol(s) impacted across ${risk.crossService} cross-service path(s); risk ${risk.riskScore}/100 (${risk.verdict}).`,
    { tool: 'get_blast_radius', symbol: risk.symbol });

  if (risk.untestedAffected > 0) {
    push('add-or-run-tests',
      `${risk.untestedAffected} impacted production symbol(s) have no linked tests. Add coverage or run the affected tests before changing.`,
      { tool: 'get_affected_tests' });
  }
  if ((risk.targetMetrics?.centrality ?? 0) >= 0.5) {
    push('keep-compatible-shim',
      `"${risk.name}" is a high-centrality hub. Keep a backward-compatible signature/shim and stage the change rather than a hard rename.`);
  }
  if (risk.crossService > 0) {
    push('coordinate-service-owners',
      `Impact crosses ${risk.crossService} service boundary path(s). Coordinate with owning teams (see weavex owners) before merging.`);
  }
  if ((risk.targetMetrics?.complexity ?? 0) >= 10) {
    push('reduce-complexity-first',
      `Changed symbol is complex (cyclomatic ~${risk.targetMetrics.complexity}). Consider refactoring or adding characterization tests first.`);
  }
  push('verify-change',
    'Run the deterministic gate + affected tests and confirm a clean verdict before committing.',
    { tool: 'verify_change', cli: 'weavex check --strict (or weavex review --run)' });

  return {
    symbol: risk.symbol,
    name: risk.name,
    intent,
    riskScore: risk.riskScore,
    verdict: risk.verdict,
    reviewRequired: risk.reviewRequired,
    steps,
    affectedTests: { count: affected.tests?.length ?? 0, commands: affected.commands ?? [] },
    recommendations: risk.recommendations,
  };
}