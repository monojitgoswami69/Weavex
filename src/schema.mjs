/**
 * Canonical graph schema, relationship vocabulary, provenance rules,
 * evidence handling, and shared GraphBuilder for Weavex.
 *
 * Backward compatibility:
 *   Existing primary node types (`file`, `function`, `class`, `route`) and
 *   existing edge labels (`contains`, `imports`, `calls`, `routes`, `handles`)
 *   remain canonical lowercase identifiers so existing stores, queries and
 *   tests continue to work unchanged.
 */

import { sanitizeGraph, sanitizeValue } from './sanitize.mjs';

export const SCHEMA_VERSION = 5;

export const PROVENANCE = Object.freeze({
  OBSERVED: 'OBSERVED',       // Reserved for future runtime instrumentation
  RESOLVED: 'RESOLVED',       // Compiler/type-checker or exact manifest resolution
  EXTRACTED: 'EXTRACTED',     // Direct syntactic or structural extraction
  INFERRED: 'INFERRED',       // Heuristic / convention-based linkage
  UNRESOLVED: 'UNRESOLVED',   // Candidate reference whose target could not be established
});

export const PROVENANCE_RANK = new Map([
  ['UNRESOLVED', 0],
  ['INFERRED', 1],
  ['EXTRACTED', 2],
  ['RESOLVED', 3],
  ['OBSERVED', 4],
]);

/** Node type taxonomy grouped by architectural layer and default LOD tier (0=overview..4=detail). */
export const NODE_TYPES = Object.freeze({
  // A. Repository and package structure
  repository: { group: 'structure', lod: 0, label: 'Repository' },
  workspace: { group: 'structure', lod: 0, label: 'Workspace' },
  // Independently runnable runtime unit (application, API service, worker, CLI) or shared library.
  // `metadata.kind` distinguishes them; `metadata.root` is the repository-relative boundary.
  application: { group: 'structure', lod: 0, label: 'Application' },
  service: { group: 'structure', lod: 0, label: 'Service' },
  subsystem: { group: 'structure', lod: 1, label: 'Subsystem' },
  directory: { group: 'structure', lod: 1, label: 'Directory' },
  internal_package: { group: 'structure', lod: 0, label: 'Internal Package' },
  external_package: { group: 'structure', lod: 0, label: 'External Package' },
  entry_point: { group: 'structure', lod: 1, label: 'Entry Point' },
  file: { group: 'structure', lod: 2, label: 'File' },

  // B. Language semantics
  function: { group: 'language', lod: 3, label: 'Function' },
  class: { group: 'language', lod: 3, label: 'Class' },
  method: { group: 'language', lod: 3, label: 'Method' },
  interface: { group: 'language', lod: 3, label: 'Interface' },
  type_alias: { group: 'language', lod: 4, label: 'Type Alias' },
  enum: { group: 'language', lod: 3, label: 'Enum' },
  exported_constant: { group: 'language', lod: 4, label: 'Exported Constant' },
  decorator: { group: 'language', lod: 4, label: 'Decorator' },
  validation_schema: { group: 'language', lod: 3, label: 'Validation Schema' },

  // C. Frontend architecture
  component: { group: 'frontend', lod: 2, label: 'Component' },
  page: { group: 'frontend', lod: 1, label: 'Page' },
  layout: { group: 'frontend', lod: 2, label: 'Layout' },
  hook: { group: 'frontend', lod: 3, label: 'Hook' },
  provider: { group: 'frontend', lod: 2, label: 'Provider' },
  store: { group: 'frontend', lod: 2, label: 'Store' },
  server_action: { group: 'frontend', lod: 2, label: 'Server Action' },
  api_client: { group: 'frontend', lod: 2, label: 'API Client' },

  // D. Backend and networking
  route: { group: 'backend', lod: 1, label: 'Endpoint' },
  endpoint: { group: 'backend', lod: 1, label: 'Endpoint' },
  router: { group: 'backend', lod: 2, label: 'Router' },
  controller: { group: 'backend', lod: 2, label: 'Controller' },
  middleware: { group: 'backend', lod: 2, label: 'Middleware' },
  proxy: { group: 'backend', lod: 1, label: 'Proxy' },
  rewrite_rule: { group: 'backend', lod: 2, label: 'Rewrite Rule' },
  guard: { group: 'backend', lod: 2, label: 'Guard' },
  dependency_provider: { group: 'backend', lod: 3, label: 'Dependency Provider' },
  external_api: { group: 'backend', lod: 0, label: 'External API' },
  webhook: { group: 'backend', lod: 1, label: 'Webhook' },
  websocket_event: { group: 'backend', lod: 2, label: 'WebSocket Event' },
  graphql_operation: { group: 'backend', lod: 2, label: 'GraphQL Operation' },
  // AI model invoked through a provider SDK (e.g. chat, completion or embedding model).
  ai_model: { group: 'backend', lod: 2, label: 'AI Model' },

  // F. Database and persistence
  database: { group: 'data', lod: 0, label: 'Database' },
  table: { group: 'data', lod: 1, label: 'Table' },
  collection: { group: 'data', lod: 1, label: 'Collection' },
  model: { group: 'data', lod: 2, label: 'Model' },
  column: { group: 'data', lod: 4, label: 'Column' },
  migration: { group: 'data', lod: 2, label: 'Migration' },
  cache: { group: 'data', lod: 0, label: 'Cache' },
  cache_key: { group: 'data', lod: 3, label: 'Cache Key' },
  index: { group: 'data', lod: 4, label: 'Index' },
  storage_bucket: { group: 'data', lod: 0, label: 'Storage Bucket' },

  // G. Asynchronous architecture
  queue: { group: 'async', lod: 1, label: 'Queue' },
  job: { group: 'async', lod: 2, label: 'Job' },
  worker: { group: 'async', lod: 1, label: 'Worker' },
  scheduled_task: { group: 'async', lod: 1, label: 'Scheduled Task' },
  event: { group: 'async', lod: 2, label: 'Event' },
  event_listener: { group: 'async', lod: 2, label: 'Event Listener' },
  topic: { group: 'async', lod: 1, label: 'Topic' },

  // H. Configuration and infrastructure
  env_var: { group: 'infra', lod: 2, label: 'Environment Variable' },
  configuration: { group: 'infra', lod: 2, label: 'Configuration' },
  feature_flag: { group: 'infra', lod: 2, label: 'Feature Flag' },
  container: { group: 'infra', lod: 0, label: 'Container' },
  deployment: { group: 'infra', lod: 0, label: 'Deployment' },
  ci_pipeline: { group: 'infra', lod: 1, label: 'CI Pipeline' },
  build_target: { group: 'infra', lod: 1, label: 'Build Target' },

  // I. Testing and historical intelligence
  test_suite: { group: 'testing', lod: 2, label: 'Test Suite' },
  test_case: { group: 'testing', lod: 3, label: 'Test Case' },
  fixture: { group: 'testing', lod: 3, label: 'Fixture' },
  mock: { group: 'testing', lod: 3, label: 'Mock' },
  contributor: { group: 'history', lod: 2, label: 'Contributor' },
  commit: { group: 'history', lod: 2, label: 'Commit' },
  change_set: { group: 'history', lod: 2, label: 'Change Set' },
  document: { group: 'docs', lod: 2, label: 'Document' },
  architectural_decision: { group: 'docs', lod: 2, label: 'ADR' },
});

/**
 * Relationship vocabulary.
 *
 * `impactDirection`:
 *   - 'reverse': changing `target` impacts `source` (default for dependency edges: A imports/calls/reads B => changing B breaks A)
 *   - 'forward': changing `source` impacts `target` (e.g. middleware intercepts route, route handles handler)
 *   - 'both': tight coupling in both directions (rare)
 *   - 'none': structural containment / metadata edges that must NOT explode blast radius
 */
export const EDGE_TYPES = Object.freeze({
  // Structural
  contains: { group: 'structural', impactDirection: 'none', description: 'Parent container encloses child declaration/file' },
  belongs_to: { group: 'structural', impactDirection: 'none', description: 'Child belongs to logical workspace/service/subsystem' },
  exports: { group: 'structural', impactDirection: 'none', description: 'Module exports symbol' },
  reexports: { group: 'structural', impactDirection: 'reverse', description: 'Module re-exports from another module' },
  imports: { group: 'structural', impactDirection: 'reverse', description: 'Source file imports target file/module' },
  depends_on: { group: 'structural', impactDirection: 'reverse', description: 'Package or service depends on target' },
  imports_from: { group: 'structural', impactDirection: 'reverse', description: 'Application imports source owned by another application or shared library' },
  implements: { group: 'structural', impactDirection: 'reverse', description: 'Class implements interface' },
  extends: { group: 'structural', impactDirection: 'reverse', description: 'Class/interface extends base' },
  overrides: { group: 'structural', impactDirection: 'reverse', description: 'Method overrides base method' },
  instantiates: { group: 'structural', impactDirection: 'reverse', description: 'Constructs an instance of class' },

  // Execution
  calls: { group: 'execution', impactDirection: 'reverse', description: 'Caller invokes target function/method' },
  invokes_callback: { group: 'execution', impactDirection: 'reverse', description: 'Passes/invokes callback symbol' },
  accepts_type: { group: 'execution', impactDirection: 'reverse', description: 'Function parameter uses type' },
  returns_type: { group: 'execution', impactDirection: 'reverse', description: 'Function return signature uses type' },
  uses_type: { group: 'execution', impactDirection: 'reverse', description: 'Symbol references type/interface/enum' },
  validates_with: { group: 'execution', impactDirection: 'reverse', description: 'Handler/model validates input with schema' },
  decorated_by: { group: 'execution', impactDirection: 'reverse', description: 'Symbol is annotated by decorator' },
  injects: { group: 'execution', impactDirection: 'reverse', description: 'Dependency injection provides target to source' },
  invokes_llm: { group: 'execution', impactDirection: 'reverse', description: 'Function invokes an AI model for chat or completion' },
  generates_embedding: { group: 'execution', impactDirection: 'reverse', description: 'Function generates embeddings with an AI model' },

  // Frontend
  renders: { group: 'frontend', impactDirection: 'reverse', description: 'Component renders child component' },
  uses_hook: { group: 'frontend', impactDirection: 'reverse', description: 'Component/hook calls custom hook' },
  uses_store: { group: 'frontend', impactDirection: 'reverse', description: 'Component/hook reads or writes store' },
  provides_context: { group: 'frontend', impactDirection: 'forward', description: 'Provider exposes React context' },
  consumes_context: { group: 'frontend', impactDirection: 'reverse', description: 'Component/hook consumes React context' },
  navigates_to: { group: 'frontend', impactDirection: 'reverse', description: 'UI navigates to route/page' },
  invokes_action: { group: 'frontend', impactDirection: 'reverse', description: 'Frontend invokes server action' },
  fetches: { group: 'frontend', impactDirection: 'reverse', description: 'Frontend client fetches backend endpoint' },
  submits_to: { group: 'frontend', impactDirection: 'reverse', description: 'Form submits to endpoint or server action' },

  // Networking
  exposes: { group: 'networking', impactDirection: 'none', description: 'Service/router exposes endpoint' },
  routes: { group: 'networking', impactDirection: 'none', description: 'File/router defines route' },
  handles: { group: 'networking', impactDirection: 'reverse', description: 'Route/endpoint dispatches to handler (changing handler breaks route)' },
  mounts: { group: 'networking', impactDirection: 'forward', description: 'App/router mounts sub-router at prefix' },
  intercepts: { group: 'networking', impactDirection: 'forward', description: 'Middleware intercepts route/router' },
  protects: { group: 'networking', impactDirection: 'forward', description: 'Auth guard/middleware protects endpoint' },
  forwards_to: { group: 'networking', impactDirection: 'reverse', description: 'Proxy forwards request to upstream target' },
  rewrites_to: { group: 'networking', impactDirection: 'reverse', description: 'Rewrite rule maps path to target' },
  redirects_to: { group: 'networking', impactDirection: 'reverse', description: 'Redirect rule sends client to target' },
  requests: { group: 'networking', impactDirection: 'reverse', description: 'Service/function makes HTTP request to endpoint/external API' },
  calls_service: { group: 'networking', impactDirection: 'reverse', description: 'Client invokes another service or external API (aggregated across application boundaries, or through an SDK)' },

  // Data
  reads_from: { group: 'data', impactDirection: 'reverse', description: 'Code reads from table/collection/model/cache' },
  writes_to: { group: 'data', impactDirection: 'reverse', description: 'Code inserts/updates table/collection/model/cache' },
  deletes_from: { group: 'data', impactDirection: 'reverse', description: 'Code deletes from table/collection/model/cache' },
  queries: { group: 'data', impactDirection: 'reverse', description: 'Code executes query against database/table' },
  maps_to: { group: 'data', impactDirection: 'reverse', description: 'ORM model maps to table/collection' },
  references: { group: 'data', impactDirection: 'reverse', description: 'Foreign key / relation reference between models or tables' },
  migrates: { group: 'data', impactDirection: 'forward', description: 'Migration alters table/schema' },
  caches: { group: 'data', impactDirection: 'reverse', description: 'Function caches data in cache store' },
  invalidates: { group: 'data', impactDirection: 'reverse', description: 'Mutation invalidates cache key/store' },

  // Asynchronous
  publishes: { group: 'async', impactDirection: 'forward', description: 'Code publishes event/message to topic/event' },
  subscribes_to: { group: 'async', impactDirection: 'reverse', description: 'Listener subscribes to event/topic' },
  enqueues: { group: 'async', impactDirection: 'forward', description: 'Producer enqueues job onto queue' },
  consumes: { group: 'async', impactDirection: 'reverse', description: 'Worker consumes jobs from queue' },
  schedules: { group: 'async', impactDirection: 'forward', description: 'Scheduler triggers task/job' },
  triggers: { group: 'async', impactDirection: 'forward', description: 'Source triggers target event/job/workflow' },

  // Operational
  uses_env: { group: 'operational', impactDirection: 'reverse', description: 'Code references environment variable name' },
  configured_by: { group: 'operational', impactDirection: 'reverse', description: 'Module/service is configured by config file/env' },
  builds: { group: 'operational', impactDirection: 'forward', description: 'Build target/CI builds artifact/service' },
  deploys: { group: 'operational', impactDirection: 'forward', description: 'Deployment/CI deploys container/service' },
  runs: { group: 'operational', impactDirection: 'forward', description: 'Container/workflow runs target' },
  executes: { group: 'operational', impactDirection: 'forward', description: 'Script, CI job or process manager executes an application entry point' },
  requires_package: { group: 'operational', impactDirection: 'reverse', description: 'File/service imports external or internal package' },

  // Testing and historical
  tests: { group: 'testing', impactDirection: 'reverse', description: 'Test suite/case tests target symbol/file' },
  mocks: { group: 'testing', impactDirection: 'reverse', description: 'Test mocks target module/symbol' },
  // Runtime/test overrides are kept apart from production `calls` edges so that blast-radius
  // queries can include or exclude them without contaminating production relationships.
  patches: { group: 'testing', impactDirection: 'forward', description: 'Fixture, polyfill or monkey patch replaces a runtime or global function for target callers' },
  substitutes: { group: 'testing', impactDirection: 'reverse', description: 'Test, fixture or module substitution replaces target module implementation' },
  uses_fixture: { group: 'testing', impactDirection: 'reverse', description: 'Test uses fixture' },
  modified_by: { group: 'history', impactDirection: 'none', description: 'Node modified by commit' },
  introduced_in: { group: 'history', impactDirection: 'none', description: 'Symbol introduced in commit' },
  removed_in: { group: 'history', impactDirection: 'none', description: 'Symbol removed in commit' },
  renamed_from: { group: 'history', impactDirection: 'none', description: 'Symbol renamed from prior name' },
  documents: { group: 'docs', impactDirection: 'none', description: 'Document describes module/architecture' },
});

export const canonicalLabel = (label) => String(label ?? '').trim().toLowerCase();

export const normalizeProvenance = (value, fallback = 'INFERRED') => {
  const upper = String(value ?? '').toUpperCase();
  return PROVENANCE_RANK.has(upper) ? upper : fallback;
};

export const normalizeNodeType = (type) => {
  const lower = String(type ?? 'file').trim().toLowerCase();
  return Object.hasOwn(NODE_TYPES, lower) ? lower : 'file';
};

export const edgeMeta = (label) => EDGE_TYPES[canonicalLabel(label)] ?? {
  group: 'other',
  impactDirection: 'none',
  description: 'Custom relationship',
};

export const nodeMeta = (type) => NODE_TYPES[canonicalLabel(type)] ?? {
  group: 'other',
  lod: 3,
  label: String(type || 'Node'),
};

/** Build a compact, serializable evidence entry without secret values. */
export function makeEvidence({
  file = null,
  line = null,
  column = null,
  endLine = null,
  endColumn = null,
  detector = 'core',
  method = null,
  provenance = 'EXTRACTED',
  confidence = null,
  detail = null,
} = {}) {
  const entry = {
    detector,
    provenance: normalizeProvenance(provenance),
  };
  if (file) entry.file = file;
  if (Number.isInteger(line) && line > 0) entry.line = line;
  if (Number.isInteger(column) && column > 0) entry.column = column;
  if (Number.isInteger(endLine) && endLine > 0) entry.endLine = endLine;
  if (Number.isInteger(endColumn) && endColumn > 0) entry.endColumn = endColumn;
  if (method) entry.method = method;
  if (confidence) entry.confidence = confidence;
  if (detail && typeof detail === 'string') entry.detail = detail.slice(0, 240);
  return entry;
}

function evidenceKey(e) {
  return `${e.detector ?? ''}\0${e.file ?? ''}\0${e.line ?? ''}\0${e.column ?? ''}\0${e.method ?? ''}`;
}

export function mergeEdge(existing, incoming) {
  const existingRank = PROVENANCE_RANK.get(normalizeProvenance(existing.provenance)) ?? 0;
  const incomingRank = PROVENANCE_RANK.get(normalizeProvenance(incoming.provenance)) ?? 0;
  const winner = incomingRank > existingRank ? { ...existing, ...incoming } : { ...existing };

  // Merge metadata without dropping prior fields
  if (existing.metadata || incoming.metadata) {
    winner.metadata = { ...(existing.metadata ?? {}), ...(incoming.metadata ?? {}) };
  }

  // The graph stores one edge per source, target and label. Preserve every
  // URL prefix when an application mounts the same URL module more than once.
  if (existing.label === 'mounts' && existing.metadata?.prefix != null && incoming.metadata?.prefix != null) {
    const prefixes = new Set([
      ...(existing.metadata.prefixes ?? [existing.metadata.prefix]),
      ...(incoming.metadata.prefixes ?? [incoming.metadata.prefix]),
    ]);
    if (prefixes.size > 1) {
      winner.metadata.prefix = existing.metadata.prefix;
      winner.metadata.prefixes = [...prefixes];
    }
  }

  // Merge evidence arrays (cap at 12 distinct locations per logical edge to bound memory)
  const evList = [];
  const seen = new Set();
  for (const src of [existing.evidence, incoming.evidence]) {
    if (!Array.isArray(src)) continue;
    for (const item of src) {
      if (!item || typeof item !== 'object') continue;
      const key = evidenceKey(item);
      if (!seen.has(key)) {
        seen.add(key);
        evList.push(item);
      }
      if (evList.length >= 12) break;
    }
    if (evList.length >= 12) break;
  }
  if (evList.length) winner.evidence = evList;
  if (existing.file == null && incoming.file != null) winner.file = incoming.file;
  if (existing.line == null && incoming.line != null) winner.line = incoming.line;
  if (existing.detector == null && incoming.detector != null) winner.detector = incoming.detector;
  winner.provenance = incomingRank > existingRank
    ? normalizeProvenance(incoming.provenance)
    : normalizeProvenance(existing.provenance);
  return winner;
}

/**
 * Shared GraphBuilder used by detectors to add nodes, edges and evidence
 * consistently while maintaining live indexes.
 */
export class GraphBuilder {
  constructor(graph) {
    this.graph = graph;
    this.nodes = new Map();
    this.edges = new Map();
    this.byFile = new Map();
    this.byType = new Map();
    this.byName = new Map();
    for (const node of graph.nodes ?? []) this._indexNode(node);
    for (const edge of graph.edges ?? []) this.addEdge(edge);
  }

  _indexNode(node) {
    this.nodes.set(node.id, node);
    if (node.file) {
      let list = this.byFile.get(node.file);
      if (!list) this.byFile.set(node.file, list = []);
      list.push(node);
    }
    const typeKey = canonicalLabel(node.type);
    let tlist = this.byType.get(typeKey);
    if (!tlist) this.byType.set(typeKey, tlist = []);
    tlist.push(node);
    if (node.name) {
      let nlist = this.byName.get(node.name);
      if (!nlist) this.byName.set(node.name, nlist = []);
      nlist.push(node);
    }
  }

  hasNode(id) {
    return this.nodes.has(id);
  }

  getNode(id) {
    return this.nodes.get(id);
  }

  nodesOfType(type) {
    return this.byType.get(canonicalLabel(type)) ?? [];
  }

  nodesInFile(file) {
    return this.byFile.get(file) ?? [];
  }

  addNode(raw) {
    if (!raw || !raw.id) return null;
    const id = String(raw.id);
    const existing = this.nodes.get(id);
    if (existing) {
      // Merge non-destructive structural fields onto existing node
      for (const [k, v] of Object.entries(raw)) {
        if (v === undefined || k === 'id') continue;
        if (k === 'metadata' && v && typeof v === 'object') {
          existing.metadata = { ...(existing.metadata ?? {}), ...v };
        } else if (k === 'tags' && Array.isArray(v)) {
          existing.tags = [...new Set([...(existing.tags ?? []), ...v])];
        } else if (existing[k] === undefined) {
          existing[k] = v;
        }
      }
      return existing;
    }
    const node = { ...raw, id };
    if (!node.type) node.type = 'file';
    this._indexNode(node);
    return node;
  }

  addEdge(raw) {
    if (!raw || !raw.source || !raw.target || !raw.label) return null;
    const label = canonicalLabel(raw.label);
    if (label === 'imports' && raw.source === raw.target) return null;
    const edge = {
      source: String(raw.source),
      target: String(raw.target),
      label,
      provenance: normalizeProvenance(raw.provenance, 'INFERRED'),
    };
    if (raw.file) edge.file = raw.file;
    if (Number.isInteger(raw.line) && raw.line > 0) edge.line = raw.line;
    if (raw.detector) edge.detector = raw.detector;
    if (raw.confidence) edge.confidence = raw.confidence;
    if (raw.metadata && Object.keys(raw.metadata).length) edge.metadata = raw.metadata;
    if (Array.isArray(raw.evidence) && raw.evidence.length) {
      edge.evidence = raw.evidence;
    } else if (raw.file || raw.detector || raw.line) {
      edge.evidence = [makeEvidence({
        file: raw.file,
        line: raw.line,
        column: raw.column,
        detector: raw.detector ?? 'core',
        method: raw.method,
        provenance: edge.provenance,
        confidence: raw.confidence,
        detail: raw.detail,
      })];
    }
    const key = `${edge.source}\0${edge.target}\0${edge.label}`;
    const prior = this.edges.get(key);
    const merged = prior ? mergeEdge(prior, edge) : edge;
    this.edges.set(key, merged);
    return merged;
  }

  addUnresolved(entry) {
    this.graph.unresolved ??= [];
    this.graph.unresolved.push({ ...entry, provenance: 'UNRESOLVED' });
  }

  addDiagnostic(entry) {
    this.graph.diagnostics ??= [];
    this.graph.diagnostics.push(entry);
  }

  commit() {
    this.graph.nodes = [...this.nodes.values()];
    this.graph.edges = [...this.edges.values()];
    return this.graph;
  }
}

/**
 * Validate and reconcile a graph before persistence or rendering.
 * Guarantees:
 *   - No duplicate node IDs
 *   - No dangling edges
 *   - Valid provenance on every edge
 *   - Self-import edges removed
 *   - Deterministic edge deduplication with evidence merging
 */
export function validateAndReconcile(graph) {
  const ids = new Set();
  const dedupedNodes = [];
  for (const node of graph.nodes ?? []) {
    if (!node || !node.id) throw new Error(`Invalid graph node: ${node?.id}`);
    if (ids.has(node.id)) continue;
    // File-backed nodes must reference a known file in graph.files unless they
    // are virtual architectural nodes (packages, services, env vars, DBs, etc.)
    const isFileBacked = node.type === 'file' || node.type === 'function' || node.type === 'class';
    if (isFileBacked && node.file && !Object.hasOwn(graph.files, node.file)) {
      throw new Error(`Invalid graph node: ${node.id}`);
    }
    ids.add(node.id);
    dedupedNodes.push(node);
  }
  graph.nodes = dedupedNodes;

  const uniqueEdges = new Map();
  for (const edge of graph.edges ?? []) {
    const label = canonicalLabel(edge.label);
    if (label === 'imports' && edge.source === edge.target) continue;
    if (!ids.has(edge.source) || !ids.has(edge.target)) {
      graph.diagnostics ??= [];
      graph.diagnostics.push({ message: 'Dropped edge with missing endpoint', edge });
      continue;
    }
    const prov = normalizeProvenance(edge.provenance, '');
    if (!prov || !PROVENANCE_RANK.has(prov)) {
      throw new Error('Missing relationship provenance');
    }
    const normalized = { ...edge, label, provenance: prov };
    const key = `${normalized.source}\0${normalized.target}\0${normalized.label}`;
    const prior = uniqueEdges.get(key);
    uniqueEdges.set(key, prior ? mergeEdge(prior, normalized) : normalized);
  }
  graph.edges = [...uniqueEdges.values()];
  graph.unresolved = (graph.unresolved ?? []).map(item => ({ ...item, provenance: 'UNRESOLVED' }));
  graph.schemaVersion = SCHEMA_VERSION;
  sanitizeGraph(graph);

  // Compute summary stats for fast UI/CLI inspection
  const nodesByType = {};
  for (const node of graph.nodes) {
    const t = canonicalLabel(node.type);
    nodesByType[t] = (nodesByType[t] ?? 0) + 1;
  }
  const edgesByLabel = {};
  const edgesByProvenance = {};
  for (const edge of graph.edges) {
    edgesByLabel[edge.label] = (edgesByLabel[edge.label] ?? 0) + 1;
    edgesByProvenance[edge.provenance] = (edgesByProvenance[edge.provenance] ?? 0) + 1;
  }
  graph.stats = {
    nodeCount: graph.nodes.length,
    edgeCount: graph.edges.length,
    fileCount: Object.keys(graph.files ?? {}).length,
    unresolvedCount: graph.unresolved.length,
    nodesByType,
    edgesByLabel,
    edgesByProvenance,
  };
  return graph;
}

/** Build reusable adjacency indexes for fast traversal without scanning edge arrays. */
export function buildAdjacencyIndex(graph) {
  const byId = new Map();
  const outgoing = new Map();
  const incoming = new Map();
  for (const node of graph.nodes ?? []) {
    byId.set(node.id, node);
    outgoing.set(node.id, []);
    incoming.set(node.id, []);
  }
  for (const edge of graph.edges ?? []) {
    if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
    outgoing.get(edge.source).push(edge);
    incoming.get(edge.target).push(edge);
  }
  return { byId, outgoing, incoming };
}
