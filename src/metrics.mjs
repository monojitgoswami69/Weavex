/**
 * Node metrics + edge confidence enrichment.
 *
 * Weavex already guarantees provenance on every edge (schema.validateAndReconcile).
 * This pass adds the quantitative layer that distinguishes a trustworthy graph:
 *   - per-edge confidence derived from provenance rank + independent evidence count
 *   - per-node fan-in / fan-out (semantic edges only, never containment)
 *   - provenance-weighted fan-in (a RESOLVED caller counts more than an INFERRED one)
 *   - normalized degree centrality (hub detection)
 *   - cyclomatic-complexity proxy from the declaration's source span
 *   - test linkage (how many test cases/suites target the node)
 *   - a provenance profile + mean confidence of the edges touching the node
 *
 * Pure and deterministic: operates on the reconciled graph + source text only.
 * Git churn is added separately by the risk layer (which has repository access).
 */
import { buildAdjacencyIndex, edgeMeta, PROVENANCE_RANK } from './schema.mjs';

const CONFIDENCE_BY_PROVENANCE = Object.freeze({
  OBSERVED: 1.0,
  RESOLVED: 0.95,
  EXTRACTED: 0.9,
  INFERRED: 0.6,
  UNRESOLVED: 0.2,
});

const round2 = (n) => Math.round(n * 100) / 100;

/** Confidence in [0,1] from provenance plus a small bump for independent evidence. */
export function edgeConfidence(edge) {
  const base = CONFIDENCE_BY_PROVENANCE[edge.provenance] ?? 0.5;
  const evidence = Array.isArray(edge.evidence) ? edge.evidence.length : 0;
  return round2(Math.min(1, base + Math.min(0.05, evidence * 0.01)));
}

const DECISION_RE = /\b(if|for|while|case|catch|elif|except|match|when)\b|&&|\|\||\?(?!=)/g;

/** Cyclomatic-complexity proxy: decision points in the declaration span + 1. */
export function symbolComplexity(source, node) {
  if (!source || !Number.isInteger(node.line) || !Number.isInteger(node.endLine)) return null;
  const lines = source.split(/\r?\n/);
  if (node.line < 1 || node.endLine < node.line || node.endLine > lines.length) return null;
  const span = lines.slice(node.line - 1, node.endLine).join('\n');
  const decisions = (span.match(DECISION_RE) ?? []).length;
  return decisions + 1;
}

const isSemantic = (edge) => edgeMeta(edge.label).impactDirection !== 'none';

/**
 * Enrich a reconciled graph in place with node metrics + edge confidence.
 * Returns the same graph. Safe to call once per analysis.
 */
export function enrichGraph(graph, { sources = {} } = {}) {
  const { outgoing, incoming } = buildAdjacencyIndex(graph);

  for (const edge of graph.edges ?? []) {
    if (edge.confidence == null) edge.confidence = edgeConfidence(edge);
  }

  const degrees = [];
  let confidenceSum = 0;
  let confidenceN = 0;
  let testedSymbols = 0;
  let symbolCount = 0;

  for (const node of graph.nodes ?? []) {
    const inc = incoming.get(node.id) ?? [];
    const out = outgoing.get(node.id) ?? [];
    const semIn = inc.filter(isSemantic);
    const semOut = out.filter(isSemantic);
    const fanIn = semIn.length;
    const fanOut = semOut.length;
    const weightedFanIn = semIn.reduce((sum, e) => sum + (PROVENANCE_RANK.get(e.provenance) ?? 1), 0);
    const testCount = inc.filter(e => e.label === 'tests').length;

    const provenanceProfile = {};
    let touchConfidence = 0;
    let touchN = 0;
    for (const e of [...inc, ...out]) {
      provenanceProfile[e.provenance] = (provenanceProfile[e.provenance] ?? 0) + 1;
      const c = e.confidence ?? edgeConfidence(e);
      touchConfidence += c;
      touchN++;
      confidenceSum += c;
      confidenceN++;
    }

    const metrics = {
      fanIn,
      fanOut,
      degree: fanIn + fanOut,
      weightedFanIn,
      testCount,
      tested: testCount > 0,
      provenance: provenanceProfile,
      confidence: touchN ? round2(touchConfidence / touchN) : null,
    };

    const isSymbol = node.type === 'function' || node.type === 'method' || node.type === 'class';
    if (isSymbol) {
      symbolCount++;
      if (testCount > 0) testedSymbols++;
      const complexity = symbolComplexity(sources[node.file], node);
      if (complexity != null) metrics.complexity = complexity;
    }

    node.metadata = { ...(node.metadata ?? {}), metrics };
    degrees.push({ id: node.id, degree: metrics.degree, weightedFanIn });
  }

  const maxDegree = Math.max(1, ...degrees.map(d => d.degree));
  for (const node of graph.nodes ?? []) {
    node.metadata.metrics.centrality = round2(node.metadata.metrics.degree / maxDegree);
  }

  const topCentral = degrees
    .filter(d => d.degree > 0)
    .sort((a, b) => b.weightedFanIn - a.weightedFanIn || b.degree - a.degree || a.id.localeCompare(b.id))
    .slice(0, 10);

  graph.stats = {
    ...(graph.stats ?? {}),
    metrics: {
      avgConfidence: confidenceN ? round2(confidenceSum / confidenceN) : null,
      symbolCount,
      testedSymbols,
      testedRatio: symbolCount ? round2(testedSymbols / symbolCount) : null,
      topCentral,
    },
  };
  return graph;
}