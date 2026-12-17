import { canonicalLabel, edgeMeta, buildAdjacencyIndex } from './schema.mjs';
import { contextOf } from './contexts.mjs';

export const IMPACT_SCOPES = new Set(['all', 'production']);

/**
 * Validate and normalize impact query options consistently for CLI and HTTP API.
 * `scope` is 'all' (default) or 'production', which excludes test, fixture, mock,
 * script, migration and tooling files from the blast radius.
 */
export function normalizeImpactOptions({ depth, edges, tests, scope } = {}) {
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

  let impactScope = 'all';
  if (scope !== undefined && scope !== null && scope !== '') {
    const value = String(scope).trim().toLowerCase();
    if (!IMPACT_SCOPES.has(value)) throw new Error('--scope must be "all" or "production"');
    impactScope = value;
  }

  const onlyTests = tests === true || tests === '1' || tests === 'true';
  return { maxDepth, edgeTypes, onlyTests, scope: impactScope };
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
 *
 * Service rule:
 *   When an `application` changes, everything it serves changes with it: one step forward
 *   across `app --exposes--> route`, from which the callers of those routes are reached.
 *
 * Scope:
 *   `scope: 'production'` neither passes through nor returns nodes whose file is not
 *   production runtime code (tests, fixtures, mocks, scripts, migrations, tooling).
 *   Every result reports its execution context, its owning application and whether the
 *   path crosses an application boundary.
 */
export function impact(graph, symbol, options = {}) {
  const {
    maxDepth = Infinity,
    edgeTypes = null,
    onlyTests = false,
    includeAllDirections = false,
    scope = 'all',
  } = options;
  const productionOnly = scope === 'production';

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

  // Execution context of a node, derived from its file.
  const contextCache = new Map();
  const contextFor = (node) => {
    if (!node?.file) return null;
    if (!contextCache.has(node.file)) {
      contextCache.set(node.file, byId.get(`file:${node.file}`)?.metadata?.context ?? contextOf(graph, node.file) ?? null);
    }
    return contextCache.get(node.file);
  };

  // Effective runtime owning application(s) of a node: prefers runtime-reachable
  // belongs_to owners (so worker-exclusive files belong to their worker, not root primary),
  // preserves multiple shared owners cleanly, and falls back to container prefixes.
  const applications = nodes.filter((node) => canonicalLabel(node.type) === 'application');
  const ownersByFile = new Map();
  const containerFallbackByFile = new Map();
  for (const edge of edges) {
    if (canonicalLabel(edge.label) !== 'belongs_to' || !edge.target.startsWith('file:')) continue;
    const owner = byId.get(edge.source);
    if (!owner || canonicalLabel(owner.type) !== 'application') continue;
    const file = edge.target.slice(5);
    if (edge.metadata?.physicalContainer && edge.metadata?.runtimeReachable === false) {
      const fb = containerFallbackByFile.get(file) ?? [];
      if (!fb.includes(owner.id)) fb.push(owner.id);
      containerFallbackByFile.set(file, fb);
      continue;
    }
    const owners = ownersByFile.get(file) ?? [];
    if (!owners.includes(owner.id)) owners.push(owner.id);
    ownersByFile.set(file, owners);
  }
  const sortOwners = (list) => [...list].sort((a, b) => {
    const ap = byId.get(a)?.metadata?.primary ? 0 : 1;
    const bp = byId.get(b)?.metadata?.primary ? 0 : 1;
    return ap - bp || a.localeCompare(b);
  });
  const applicationsFor = (node) => {
    if (!node) return [];
    if (canonicalLabel(node.type) === 'application') return [node.id];
    if (!node.file) return [];
    const fileNode = byId.get(`file:${node.file}`);
    if (Array.isArray(fileNode?.metadata?.runtimeOwners)) {
      return sortOwners(fileNode.metadata.runtimeOwners);
    }
    const owners = ownersByFile.get(node.file);
    if (owners?.length) return sortOwners(owners);
    const fb = containerFallbackByFile.get(node.file);
    if (fb?.length) return [];
    const declared = graph?._apps?.ownerByFile?.[node.file];
    if (declared) return [declared];
    let best = null;
    for (const app of applications) {
      const root = String(app.metadata?.root ?? app.metadata?.path ?? '');
      const base = root === '.' ? '' : root.replace(/\/$/, '');
      if (base && !(node.file === base || node.file.startsWith(`${base}/`))) continue;
      const primary = Boolean(app.metadata?.primary);
      if (!best || base.length > best.base.length || (base.length === best.base.length && primary && !best.primary)) {
        best = { id: app.id, base, primary };
      }
    }
    return best?.id ? [best.id] : [];
  };
  const applicationFor = (node) => {
    const list = applicationsFor(node);
    if (!list.length) return null;
    return list[0];
  };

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

    // Service propagation: changing an application changes every route it exposes.
    if (label === 'exposes' && canonicalLabel(srcNode.type) === 'application') {
      if (!allowedLabels || allowedLabels.has('exposes')) {
        pushNeighbor(edge.source, edge.target, edge, 'forward');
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
      // The production scope neither passes through nor returns non-production files.
      if (productionOnly && (contextFor(byId.get(neighbor))?.category ?? 'production') !== 'production') continue;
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
          confidence: edge.confidence ?? null,
          evidence: ev,
        }],
        evidence: ev ? [...currentState.evidence, ev] : currentState.evidence,
      });
      queue.push({ id: neighbor, depth: depth + 1 });
    }
  }

  // With an execution context the category decides; graphs without one fall back to
  // the test types and path conventions.
  const isTestNode = (node) => {
    const context = contextFor(node);
    if (context) return context.category === 'test';
    const t = canonicalLabel(node.type);
    if (t === 'test_suite' || t === 'test_case') return true;
    const f = String(node.file ?? '');
    return /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.py$|^test_.*\.py$/i.test(f);
  };

  let results = [...visited.entries()]
    .filter(([id]) => id !== target.id)
    .map(([id, state]) => {
      const node = byId.get(id);
      // The path crosses a service boundary when adjacent nodes share no common owning application set.
      let crossed = false;
      for (let index = 1; index < state.path.length && !crossed; index++) {
        const fromApps = applicationsFor(byId.get(state.path[index - 1]));
        const toApps = applicationsFor(byId.get(state.path[index]));
        if (fromApps.length && toApps.length) {
          const overlap = fromApps.some((a) => toApps.includes(a));
          crossed = !overlap || fromApps.length !== toApps.length;
        }
      }
      const nodeApps = applicationsFor(node);
      return {
        node,
        path: state.path,
        hops: state.path.length - 1,
        direct: state.path.length === 2,
        confidence: state.definite ? 'definite' : 'possible',
        pathConfidence: state.relations.reduce((min, r) => Math.min(min, r.confidence ?? 1), 1),
        relations: state.relations,
        evidence: state.evidence,
        isTest: isTestNode(node),
        context: contextFor(node),
        application: applicationFor(node),
        applications: nodeApps,
        shared: nodeApps.length > 1,
        crossService: crossed,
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
