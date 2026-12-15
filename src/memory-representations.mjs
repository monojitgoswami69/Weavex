// Evidence-based textual representations of the local Weavex graph, for upload to Geniffy.
//
// Grounding rule: every statement is derived from facts Weavex already extracted — node
// signature/docstring (existing comments), route metadata, typed relationships and stats.
// We never invent a function's purpose from its name. Verified (EXTRACTED/RESOLVED) facts are
// stated plainly; INFERRED relationships are labelled "inferred". Full source files are NOT
// uploaded — only concise descriptions, signatures and existing docstrings.
//
// Each record carries a stable Weavex external_id (so re-sync updates the same Geniffy source),
// a content hash (for incremental diff), the referenced entity ids (for freshness validation)
// and Geniffy labels (project / category / kind / service / language).
import { createHash } from 'node:crypto';

const sha = (text) => createHash('sha256').update(String(text)).digest('hex');

const LANG_BY_EXT = {
  '.mjs': 'javascript', '.js': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.py': 'python', '.pyi': 'python', '.go': 'go', '.rs': 'rust', '.rb': 'ruby',
  '.java': 'java', '.kt': 'kotlin', '.php': 'php', '.cs': 'csharp', '.vue': 'vue', '.svelte': 'svelte',
};

function languageOf(file) {
  if (!file) return null;
  const dot = file.lastIndexOf('.');
  return dot >= 0 ? (LANG_BY_EXT[file.slice(dot).toLowerCase()] ?? null) : null;
}

// Label names allow only letters, digits, dot, dash, underscore (Geniffy bad_labels otherwise).
// Exported so memory.mjs uses the IDENTICAL project-label sanitization for search/forget filters.
export function labelName(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60) || 'unknown';
}

function externalId(repoId, kind, nodeId) {
  const raw = `weavex:${repoId}:${kind}:${nodeId}`;
  // external_id: <=300 chars, no line break, must not start with "file:" (ours starts "weavex:").
  const clean = raw.replace(/[\r\n]+/g, ' ');
  return clean.length <= 300 ? clean : `weavex:${repoId}:${kind}:${sha(nodeId).slice(0, 24)}`;
}

const REL_LABELS = new Set([
  'calls', 'imports', 'imports_from', 'requests', 'calls_service', 'handles', 'exposes',
  'reads_from', 'writes_to', 'queries', 'enqueues', 'consumes', 'publishes', 'subscribes_to',
  'tests', 'depends_on', 'renders', 'fetches', 'schedules', 'triggers', 'decorated_by',
  'protects', 'intercepts', 'routes', 'deletes_from',
]);

function buildAdjacency(graph) {
  const out = new Map();
  const inc = new Map();
  for (const edge of graph.edges ?? []) {
    if (!REL_LABELS.has(edge.label)) continue;
    if (!out.has(edge.source)) out.set(edge.source, []);
    out.get(edge.source).push(edge);
    if (!inc.has(edge.target)) inc.set(edge.target, []);
    inc.get(edge.target).push(edge);
  }
  return { out, inc };
}

function nameOf(nodesById, id) {
  const n = nodesById.get(id);
  return n ? (n.name || n.id) : id;
}

function relList(edges, nodesById, direction, max = 6) {
  const seen = new Set();
  const parts = [];
  for (const e of edges ?? []) {
    const otherId = direction === 'out' ? e.target : e.source;
    if (seen.has(otherId)) continue;
    seen.add(otherId);
    const inferred = e.provenance === 'INFERRED' ? ' (inferred)' : '';
    parts.push(`${e.label} ${nameOf(nodesById, otherId)}${inferred}`);
    if (parts.length >= max) break;
  }
  return parts;
}

function makeRecord({ repoId, project, kind, node, title, text, service, refs }) {
  const labels = {
    project: labelName(project),
    category: kind,
    kind: labelName(node?.type || kind),
  };
  if (service) labels.service = labelName(service);
  const lang = languageOf(node?.file);
  if (lang) labels.language = lang;
  // Primary entity id as a label value so retrieved memories resolve back to the local graph
  // even when Geniffy aggregates learned facts (label values may contain any characters).
  if (node?.id) labels.entity = String(node.id).slice(0, 300);
  return {
    external_id: externalId(repoId, kind, node?.id || title),
    title: String(title).slice(0, 300),
    text,
    labels,
    hash: sha(text + '|' + (node?.symbolHash ?? node?.hash ?? '')),
    kind,
    file: node?.file ?? null,
    refs: refs ?? (node?.id ? [node.id] : []),
    nodeId: node?.id ?? null,
    nodeHash: node?.symbolHash ?? node?.hash ?? null,
  };
}

/**
 * Build prioritized, evidence-based records from a graph.
 * @param {object} graph  Weavex graph {nodes, edges, files, applications?, stats?}
 * @param {object} opts   {repoId, project, maxSymbols=300, maxRoutes=200, maxResources=120, maxTests=120}
 * @returns {Array<{external_id,title,text,labels,hash,kind,file,refs,nodeId}>}
 */
export function buildRepresentations(graph, opts = {}) {
  const repoId = opts.repoId || 'repo';
  const project = opts.project || repoId;
  const maxSymbols = opts.maxSymbols ?? 300;
  const maxRoutes = opts.maxRoutes ?? 200;
  const maxResources = opts.maxResources ?? 120;
  const maxTests = opts.maxTests ?? 120;
  const nodes = graph.nodes ?? [];
  const nodesById = new Map(nodes.map((n) => [n.id, n]));
  const { out, inc } = buildAdjacency(graph);
  const records = [];

  const apps = nodes.filter((n) => n.type === 'application' || n.type === 'service');
  const routes = nodes.filter((n) => n.type === 'route' || n.type === 'endpoint');
  const resources = nodes.filter((n) => ['database', 'table', 'collection', 'queue', 'cache', 'storage_bucket', 'topic'].includes(n.type));
  const tests = nodes.filter((n) => n.type === 'test_suite' || n.type === 'test_case');
  const fileCount = Object.keys(graph.files ?? {}).length || nodes.filter((n) => n.type === 'file').length;
  const langs = [...new Set(nodes.map((n) => languageOf(n.file)).filter(Boolean))];

  // 1. Repository overview (highest value, single record).
  const appNames = apps.slice(0, 12).map((a) => a.name).join(', ');
  const overviewText = [
    `Repository overview: ${project}.`,
    `${fileCount} files, ${nodes.length} graph entities, ${(graph.edges ?? []).length} relationships.`,
    apps.length ? `Services/applications (${apps.length}): ${appNames}${apps.length > 12 ? ', …' : ''}.` : 'No distinct services detected.',
    routes.length ? `${routes.length} API routes/endpoints.` : null,
    resources.length ? `${resources.length} data/queue resources.` : null,
    langs.length ? `Languages: ${langs.join(', ')}.` : null,
    `Structural source of truth: the local Weavex graph (deterministic, offline). This record is a derived summary for semantic recall.`,
  ].filter(Boolean).join(' ');
  records.push(makeRecord({ repoId, project, kind: 'overview', node: { id: `repository:${repoId}`, type: 'repository', file: null }, title: `Repository overview: ${project}`, text: overviewText, refs: apps.slice(0, 12).map((a) => a.id) }));

  // 2. Service descriptions.
  for (const app of apps) {
    const exposed = (out.get(app.id) ?? []).filter((e) => e.label === 'exposes' || e.label === 'routes');
    const deps = relList((out.get(app.id) ?? []).filter((e) => e.label === 'depends_on' || e.label === 'imports_from'), nodesById, 'out', 8);
    const appRoutes = routes.filter((r) => app.communityId != null && r.communityId === app.communityId).slice(0, 10);
    const root = app.metadata?.root || app.file || '';
    const text = [
      `Service '${app.name}' (${app.metadata?.kind || app.type})${root ? ` rooted at ${root}` : ''}.`,
      appRoutes.length ? `Routes: ${appRoutes.map((r) => `${r.metadata?.method || ''} ${r.metadata?.path || r.name}`.trim()).join('; ')}.` : null,
      exposed.length ? `Exposes ${exposed.length} endpoints.` : null,
      deps.length ? `Depends on: ${deps.join('; ')}.` : null,
    ].filter(Boolean).join(' ');
    records.push(makeRecord({ repoId, project, kind: 'service', node: app, title: `Service: ${app.name}`, text, service: app.name, refs: [app.id, ...appRoutes.map((r) => r.id)] }));
  }

  // 3. API routes / cross-service flows.
  for (const route of routes.slice(0, maxRoutes)) {
    const method = route.metadata?.method || '';
    const path = route.metadata?.path || route.name;
    const handlerEdges = (out.get(route.id) ?? []).filter((e) => e.label === 'handles');
    const handler = handlerEdges.length ? nameOf(nodesById, handlerEdges[0].target) : (route.metadata?.handler || null);
    const serviceNode = apps.find((a) => route.communityId != null && a.communityId === route.communityId);
    const downstream = relList((out.get(route.id) ?? []).filter((e) => e.label === 'requests' || e.label === 'calls_service'), nodesById, 'out', 5);
    const guards = relList((inc.get(route.id) ?? []).filter((e) => e.label === 'protects' || e.label === 'intercepts'), nodesById, 'in', 4);
    const loc = route.file ? `${route.file}${route.line ? `:${route.line}` : ''}` : '';
    const text = [
      `API route ${method} ${path}${loc ? ` (${loc})` : ''}.`,
      handler ? `Handled by ${handler}.` : null,
      serviceNode ? `Owning service: ${serviceNode.name}.` : null,
      guards.length ? `Guarded/intercepted by: ${guards.join('; ')}.` : null,
      downstream.length ? `Calls downstream: ${downstream.join('; ')}.` : null,
    ].filter(Boolean).join(' ');
    records.push(makeRecord({ repoId, project, kind: 'route', node: route, title: `Route ${method} ${path}`.trim(), text, service: serviceNode?.name, refs: [route.id, ...handlerEdges.map((e) => e.target)] }));
  }

  // 4. Important functions/classes/methods: exported, documented, or well-connected.
  const degree = new Map();
  for (const e of graph.edges ?? []) {
    if (!REL_LABELS.has(e.label)) continue;
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
  }
  const symbols = nodes.filter((n) => ['function', 'class', 'method', 'interface', 'component', 'hook'].includes(n.type));
  // Exported symbols are marked by an `exports` edge (file -> symbol) in the local graph.
  const exportedIds = new Set((graph.edges ?? []).filter((e) => e.label === 'exports').map((e) => e.target));
  const important = symbols.filter((n) => exportedIds.has(n.id) || n.metadata?.exported || n.docstring || (degree.get(n.id) ?? 0) >= 2);
  important.sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0));
  for (const sym of important.slice(0, maxSymbols)) {
    const calls = relList((out.get(sym.id) ?? []).filter((e) => e.label === 'calls'), nodesById, 'out', 6);
    const callers = relList((inc.get(sym.id) ?? []).filter((e) => e.label === 'calls'), nodesById, 'in', 6);
    const serviceNode = apps.find((a) => sym.communityId != null && a.communityId === sym.communityId);
    const loc = sym.file ? `${sym.file}${sym.line ? `:${sym.line}` : ''}${sym.endLine ? `-${sym.endLine}` : ''}` : '';
    const doc = sym.docstring ? ` Documentation: "${String(sym.docstring).replace(/\s+/g, ' ').trim().slice(0, 400)}".` : '';
    const sig = sym.signature ? ` Signature: ${String(sym.signature).replace(/\s+/g, ' ').trim().slice(0, 300)}.` : '';
    const text = [
      `${sym.type} '${sym.name}'${loc ? ` in ${loc}` : ''}.`,
      sig.trim(),
      doc.trim(),
      (exportedIds.has(sym.id) || sym.metadata?.exported) ? 'Exported.' : null,
      calls.length ? `Calls: ${calls.join('; ')}.` : null,
      callers.length ? `Called by: ${callers.join('; ')}.` : null,
      serviceNode ? `Service: ${serviceNode.name}.` : null,
    ].filter(Boolean).join(' ');
    records.push(makeRecord({ repoId, project, kind: 'symbol', node: sym, title: `${sym.type} ${sym.name}`, text, service: serviceNode?.name, refs: [sym.id] }));
  }

  // 5. Database / queue resources.
  for (const res of resources.slice(0, maxResources)) {
    const readers = relList((inc.get(res.id) ?? []).filter((e) => e.label === 'reads_from' || e.label === 'queries'), nodesById, 'in', 6);
    const writers = relList((inc.get(res.id) ?? []).filter((e) => e.label === 'writes_to' || e.label === 'deletes_from'), nodesById, 'in', 6);
    const producers = relList((inc.get(res.id) ?? []).filter((e) => e.label === 'enqueues' || e.label === 'publishes'), nodesById, 'in', 6);
    const consumers = relList((out.get(res.id) ?? []).filter((e) => e.label === 'consumes' || e.label === 'subscribes_to'), nodesById, 'out', 6);
    const text = [
      `${res.type} '${res.name}'${res.file ? ` (${res.file}${res.line ? `:${res.line}` : ''})` : ''}.`,
      readers.length ? `Read by: ${readers.join('; ')}.` : null,
      writers.length ? `Written by: ${writers.join('; ')}.` : null,
      producers.length ? `Producers: ${producers.join('; ')}.` : null,
      consumers.length ? `Consumers: ${consumers.join('; ')}.` : null,
    ].filter(Boolean).join(' ');
    records.push(makeRecord({ repoId, project, kind: 'resource', node: res, title: `${res.type} ${res.name}`, text, refs: [res.id] }));
  }

  // 6. Test associations (suites only, to bound volume).
  const suites = tests.filter((t) => t.type === 'test_suite');
  for (const suite of (suites.length ? suites : tests).slice(0, maxTests)) {
    const targets = relList((out.get(suite.id) ?? []).filter((e) => e.label === 'tests'), nodesById, 'out', 8);
    const text = [
      `Test suite '${suite.name}'${suite.file ? ` (${suite.file}${suite.line ? `:${suite.line}` : ''})` : ''}.`,
      targets.length ? `Tests: ${targets.join('; ')}.` : 'No resolved test targets.',
    ].filter(Boolean).join(' ');
    records.push(makeRecord({ repoId, project, kind: 'test', node: suite, title: `Test suite ${suite.name}`, text, refs: [suite.id, ...(out.get(suite.id) ?? []).filter((e) => e.label === 'tests').map((e) => e.target)] }));
  }

  return records;
}

/** Compute a stable repository identity for space derivation (remote URL preferred, else abs path). */
export function repoIdentity(root, remoteUrl) {
  return remoteUrl || root || 'weavex';
}
