/**
 * Change-risk assessment — the Weavex differentiator.
 *
 * graphify-style tools return an impact map and explicitly disclaim that it is
 * "not a proof that a change is safe". Weavex goes further: it quantifies the
 * risk of changing a symbol from deterministic graph evidence and returns an
 * explainable verdict with proof paths (per-hop provenance + confidence +
 * file:line), so an agent or reviewer can see WHY a change is risky and what to
 * do about it. This is guidance grounded in the graph, not a formal proof.
 *
 * Risk factors (all derived from the local graph + metrics, no model):
 *   - blast size            : how many symbols are impacted
 *   - hub centrality        : changing a well-connected hub is riskier
 *   - cross-service spread  : impact crossing application boundaries
 *   - test-coverage gap     : impacted production symbols with no linked tests
 *   - uncertainty           : share of impact paths that are only "possible"
 *   - complexity            : cyclomatic complexity of the changed symbol
 */
import { impact, normalizeImpactOptions } from './impact.mjs';

const clamp01 = (n) => Math.max(0, Math.min(1, n));

function resolveSymbol(graph, symbol) {
  const nodes = graph.nodes ?? [];
  let target = nodes.find(n => n.id === symbol);
  if (!target) {
    const matches = nodes.filter(n => n.name === symbol);
    if (matches.length > 1) {
      const err = new Error(`Ambiguous symbol "${symbol}"; use an exact node ID.`);
      err.ambiguous = matches.map(n => n.id);
      throw err;
    }
    target = matches[0];
  }
  if (!target) throw new Error(`Symbol "${symbol}" was not found by exact ID or unique name.`);
  return target;
}

const WEIGHTS = Object.freeze({
  blast: 0.30, hub: 0.20, cross: 0.15, testGap: 0.15, uncertainty: 0.10, complexity: 0.10,
});

/**
 * Assess the risk of changing `symbol`. Returns a quantified score, a verdict,
 * the contributing factors, aggregate impact counts, and explainable proof paths.
 */
export function assessChange(graph, symbol, options = {}) {
  const target = resolveSymbol(graph, symbol);
  const opts = normalizeImpactOptions({
    depth: options.depth ?? 4,
    scope: options.scope ?? 'all',
    tests: false,
  });
  const hits = impact(graph, target.id, opts);

  const blastTotal = hits.length;
  const crossService = hits.filter(h => h.crossService).length;
  const production = hits.filter(h => !h.isTest);
  const untested = production.filter(h => !(h.node.metadata?.metrics?.tested)).length;
  const possible = hits.filter(h => h.confidence === 'possible').length;

  const m = target.metadata?.metrics ?? {};
  const centrality = m.centrality ?? 0;
  const complexity = m.complexity ?? 1;

  const factors = {
    blast: clamp01(blastTotal / 50),
    hub: clamp01(centrality),
    cross: clamp01(crossService / 5),
    testGap: production.length ? clamp01(untested / production.length) : 0,
    uncertainty: blastTotal ? clamp01(possible / blastTotal) : 0,
    complexity: clamp01(complexity / 20),
  };
  const riskScore = Math.round(100 * Object.entries(WEIGHTS).reduce((sum, [k, w]) => sum + w * factors[k], 0));
  const verdict = riskScore >= 70 ? 'critical' : riskScore >= 45 ? 'high' : riskScore >= 20 ? 'moderate' : 'low';

  const proofLimit = options.proofLimit ?? 8;
  const proofPaths = hits.slice(0, proofLimit).map(h => ({
    consumer: h.node.id,
    file: h.node.file ?? null,
    line: h.node.line ?? null,
    hops: h.hops,
    confidence: h.confidence,
    pathConfidence: h.pathConfidence ?? null,
    crossService: h.crossService,
    isTest: h.isTest,
    path: h.relations.map(r => ({
      from: r.from, to: r.to, label: r.label,
      provenance: r.provenance, confidence: r.confidence ?? null,
      file: r.evidence?.file ?? null, line: r.evidence?.line ?? null,
    })),
  }));

  const recommendations = [];
  if (untested > 0) recommendations.push(`${untested} impacted production symbol(s) have no linked tests — add or run coverage before changing.`);
  if (crossService > 0) recommendations.push(`Impact crosses ${crossService} service boundary path(s) — coordinate with the owning service teams.`);
  if (centrality >= 0.5) recommendations.push(`"${target.name}" is a high-centrality hub — stage the change and keep a compatible shim.`);
  if (possible > 0) recommendations.push(`${possible} impact path(s) are only "possible" (inferred edges) — verify them before relying on the blast radius.`);
  if (complexity >= 10) recommendations.push(`Changed symbol is complex (cyclomatic ~${complexity}) — refactor or add characterization tests first.`);
  if (!recommendations.length) recommendations.push('Low blast radius and well-tested — safe to proceed with normal review.');

  return {
    symbol: target.id,
    name: target.name,
    riskScore,
    verdict,
    reviewRequired: riskScore >= 45,
    factors,
    weights: WEIGHTS,
    blastTotal,
    crossService,
    untestedAffected: untested,
    possiblePaths: possible,
    targetMetrics: m,
    proofPaths,
    recommendations,
  };
}