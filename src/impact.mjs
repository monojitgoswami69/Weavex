import { canonicalLabel, edgeMeta, buildAdjacencyIndex } from './schema.mjs';

/**
 * Validate and normalize impact query options consistently for CLI and HTTP API.
 */
export function normalizeImpactOptions({ depth, edges, tests } = {}) {
  let maxDepth = Infinity;
  if (depth !== undefined && depth !== null && depth !== '') {
    const parsed = Number(depth);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error('--depth must be a positive integer');
    }
    maxDepth = parsed;
  }

  let edgeTypes = null;
  if (Array.isArray(edges)) {
    const list = edges.map(s => canonicalLabel(s)).filter(Boolean);
    if (list.length) edgeTypes = new Set(list);
  } else if (typeof edges === 'string' && edges.trim()) {
    const list = edges.split(',').map(s => canonicalLabel(s)).filter(Boolean);
    if (list.length) edgeTypes = new Set(list);
  }

  const onlyTests = tests === true || tests === '1' || tests === 'true';
  return { maxDepth, edgeTypes, onlyTests };
}

/**
 * Relationship-aware blast radius engine.
 *
 * Separates storage direction from change propagation direction:
 *   - 'reverse': changing `target` impacts `source` (imports, calls, handles, reads_from, fetches, tests, etc.)
 *   - 'forward': changing `source` impacts `target` (intercepts, protects, migrates, publishes, enqueues, etc.)
 *   - 'both': tight bidirectional coupling
 *   - 'none': structural containment / metadata edges (contains, belongs_to, exports, modified_by, etc.)
 *             are NEVER traversed generally, avoiding whole-repository blast radius explosion.
 *
 * Dedicated schema rule:
 *   When a `column` node changes, propagate one upward step across `table --contains--> column`
 *   to reach the owning `table` (and from there any queries/services/routes/clients), without ever
 *   traversing arbitrary `contains` edges between files/directories/repos.
 */
export function impact(graph, symbol, options = {}) {
  const {
    maxDepth = Infinity,
    edgeTypes = null,
    onlyTests = false,
    includeAllDirections = false,
  } = options;

  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  let target = nodes.find((node) => node.id === symbol);
  if (!target) {
    const matches = nodes.filter((node) => node.name === symbol);
    if (matches.length > 1) {
      throw new Error(`Ambiguous symbol "${symbol}"; use an exact node ID. Matches: ${matches.map((node) => node.id).join(', ')}`);
    }
    target = matches[0];
  }
  if (!target) throw new Error(`Symbol "${symbol}" was not found by exact ID or unique name.`);

  const allowedLabels = edgeTypes
    ? new Set([...edgeTypes].map(canonicalLabel))
    : null;

  const { byId } = buildAdjacencyIndex({ nodes, edges });

  const propagate = new Map();
  const pushNeighbor = (from, to, edge, direction) => {
    let list = propagate.get(from);
    if (!list) propagate.set(from, list = []);
    list.push({ neighbor: to, edge, direction });
  };

  for (const edge of edges) {
    const label = canonicalLabel(edge.label);
    if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
    const srcNode = byId.get(edge.source);
    const tgtNode = byId.get(edge.target);

    // Special schema-column propagation: changing a column impacts its owning table/model
    if (label === 'contains' && canonicalLabel(tgtNode.type) === 'column' &&
        ['table', 'collection', 'model'].includes(canonicalLabel(srcNode.type))) {
      if (!allowedLabels || allowedLabels.has('contains')) {
        pushNeighbor(edge.target, edge.source, edge, 'reverse');
      }
      continue;
    }

    if (allowedLabels && !allowedLabels.has(label)) continue;
    const meta = edgeMeta(label);
    const dir = includeAllDirections && meta.impactDirection !== 'none'
      ? 'both'
      : meta.impactDirection;
    if (dir === 'none') continue;
    if (dir === 'reverse' || dir === 'both') {
      pushNeighbor(edge.target, edge.source, edge, 'reverse');
    }
    if (dir === 'forward' || dir === 'both') {
      pushNeighbor(edge.source, edge.target, edge, 'forward');
    }
  }

  for (const list of propagate.values()) {
    list.sort((a, b) => a.neighbor.localeCompare(b.neighbor) || a.edge.label.localeCompare(b.edge.label));
  }

  const queue = [{ id: target.id, depth: 0 }];
  const visited = new Map([[target.id, { path: [target.id], relations: [], evidence: [], definite: true }]]);

  for (let head = 0; head < queue.length; head++) {
    const { id: current, depth } = queue[head];
    if (depth >= maxDepth) continue;
    const currentState = visited.get(current);
    for (const { neighbor, edge } of propagate.get(current) ?? []) {
      if (visited.has(neighbor)) continue;
      const ev = Array.isArray(edge.evidence) && edge.evidence.length
        ? edge.evidence[0]
        : (edge.file || edge.detector ? { file: edge.file ?? null, line: edge.line ?? null, detector: edge.detector ?? 'core', provenance: edge.provenance } : null);
      const stepDefinite = edge.provenance === 'RESOLVED' || edge.provenance === 'EXTRACTED' || edge.provenance === 'OBSERVED';
      visited.set(neighbor, {
        path: [...currentState.path, neighbor],
        definite: currentState.definite && stepDefinite,
        relations: [...currentState.relations, {
          from: current,
          to: neighbor,
          label: canonicalLabel(edge.label),
          provenance: edge.provenance,
          evidence: ev,
        }],
        evidence: ev ? [...currentState.evidence, ev] : currentState.evidence,
      });
      queue.push({ id: neighbor, depth: depth + 1 });
    }
  }

  const isTestNode = (node) => {
    const t = canonicalLabel(node.type);
    if (t === 'test_suite' || t === 'test_case') return true;
    const f = String(node.file ?? '');
    return /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.py$|^test_.*\.py$/i.test(f);
  };

  let results = [...visited.entries()]
    .filter(([id]) => id !== target.id)
    .map(([id, state]) => {
      const node = byId.get(id);
      return {
        node,
        path: state.path,
        hops: state.path.length - 1,
        direct: state.path.length === 2,
        confidence: state.definite ? 'definite' : 'possible',
        relations: state.relations,
        evidence: state.evidence,
        isTest: isTestNode(node),
      };
    });

  if (onlyTests) results = results.filter(r => r.isTest);

  return results.sort((a, b) => a.path.length - b.path.length || a.node.id.localeCompare(b.node.id));
}

/** Return direct outgoing dependencies and incoming dependents for a node ID. */
export function neighborhood(graph, nodeId) {
  const { byId, outgoing, incoming } = buildAdjacencyIndex(graph);
  const node = byId.get(nodeId);
  if (!node) return null;
  return {
    node,
    dependencies: (outgoing.get(nodeId) ?? []).map(edge => ({ edge, node: byId.get(edge.target) })).filter(x => x.node),
    dependents: (incoming.get(nodeId) ?? []).map(edge => ({ edge, node: byId.get(edge.source) })).filter(x => x.node),
  };
}
