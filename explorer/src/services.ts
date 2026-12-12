/**
 * Client-side application (service) model.
 *
 * Pure data derivation with no DOM or worker dependencies: the Web Worker uses it for layout,
 * aggregation and territory computation, and the main thread uses the same functions for the
 * navigator, inspector and impact grouping so both always agree.
 *
 * Ownership follows the integration contract (§6): a node belongs to the application whose
 * `metadata.root` is the longest directory prefix of the node's path. Nodes without a path are
 * shared resources. `belongs_to` edges to `…#worker:…` style process units mark files owned by
 * that process.
 */
import type { GraphDeltaPayload, NodeContext, WeavexEdge, WeavexNode } from './types';

export type RegionKind = 'service' | 'shared' | 'packages' | 'structure';

/** Region identifiers that are not application ids. */
export const SHARED_REGION = 'region:shared';
export const PACKAGES_REGION = 'region:packages';
export const STRUCTURE_REGION = 'region:structure';

export interface AppInfo {
  id: string;
  name: string;
  /** Boundary directory, '' = repository root. */
  root: string;
  kind: string;
  appType: string;
  framework: string | null;
  frameworks: string[];
  runtime: string | null;
  language: string | null;
  primary: boolean;
  /** True when derived from a legacy graph that has no `application` nodes. */
  legacy: boolean;
  /** Graph node used as the region's hub (application / service / package node), when one exists. */
  hubNodeId: string | null;
  confidence: number | null;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** `app:<root>#worker:<entry>` and friends are additional processes of a boundary's container. */
export function isProcessUnit(id: string): boolean {
  return id.startsWith('app:') && id.includes('#');
}

/**
 * The path a node is owned by: its file, else the structural path carried by directories /
 * subsystems / services. Build targets live in a manifest but name the package directory they
 * belong to (`metadata.pkgDir`), which is the more precise owner.
 */
export function nodePath(node: WeavexNode): string | undefined {
  const m = node.metadata;
  if (m && typeof m.pkgDir === 'string' && m.pkgDir && m.pkgDir !== '.') return m.pkgDir;
  if (typeof node.file === 'string' && node.file) return node.file;
  const p = m?.path;
  return typeof p === 'string' && p && p !== '.' ? p : undefined;
}

export function dirname(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

function isUnder(path: string, root: string): boolean {
  return root === '' || path === root || path.startsWith(root + '/');
}

function relativeTo(path: string, root: string): string {
  if (root === '') return path;
  return path === root ? '' : path.slice(root.length + 1);
}

function appFromNode(node: WeavexNode): AppInfo {
  const m = node.metadata ?? {};
  return {
    id: node.id,
    name: node.name || node.id,
    root: str(m.root) ?? '',
    kind: str(m.kind) ?? 'application',
    appType: str(m.appType) ?? 'unknown',
    framework: str(m.framework),
    frameworks: strList(m.frameworks),
    runtime: str(m.runtime),
    language: str(m.language),
    primary: m.primary === true || m.primary === undefined,
    legacy: false,
    hubNodeId: node.id,
    confidence: typeof m.confidence === 'number' ? m.confidence : null,
  };
}

/**
 * Applications of a graph. New-model graphs carry `application` nodes (CONTRACT §1).
 * Legacy graphs (no `application` nodes) are mapped onto the same model from the structural
 * nodes they do have: `service` nodes and package manifests declared in a sub-directory each
 * become a boundary, and the repository root is a boundary when a root manifest exists.
 */
export function deriveApplications(nodes: Iterable<WeavexNode>): AppInfo[] {
  const appNodes: WeavexNode[] = [];
  const legacyServices: WeavexNode[] = [];
  const legacyPackages: WeavexNode[] = [];
  let repoName: string | null = null;
  for (const n of nodes) {
    if (n.type === 'application') appNodes.push(n);
    else if (n.type === 'service') legacyServices.push(n);
    else if (n.type === 'internal_package') legacyPackages.push(n);
    else if (n.type === 'repository' && repoName === null) repoName = n.name || null;
  }

  let apps: AppInfo[];
  if (appNodes.length > 0) {
    apps = appNodes.map(appFromNode);
  } else {
    const byRoot = new Map<string, AppInfo>();
    for (const n of legacyServices) {
      const root = str(n.metadata?.path) ?? '';
      byRoot.set(root, {
        id: `legacy:${root || '.'}`, name: n.name || root || 'repository', root,
        kind: 'service', appType: 'unknown', framework: null, frameworks: [], runtime: null, language: null,
        primary: root === '', legacy: true, hubNodeId: n.id, confidence: null,
      });
    }
    for (const n of legacyPackages) {
      const raw = str(n.metadata?.path) ?? (n.file ? dirname(n.file) : '');
      const root = raw === '.' ? '' : raw.replace(/\/+$/, '');
      const existing = byRoot.get(root);
      if (existing) {
        if (existing.legacy && !existing.hubNodeId) existing.hubNodeId = n.id;
        continue;
      }
      byRoot.set(root, {
        id: `legacy:${root || '.'}`, name: root || n.name || repoName || 'repository', root,
        kind: 'application', appType: 'unknown', framework: null, frameworks: [],
        runtime: null, language: null, primary: root === '', legacy: true, hubNodeId: n.id, confidence: null,
      });
    }
    apps = [...byRoot.values()];
  }
  apps.sort((a, b) => a.root.localeCompare(b.root) || a.id.localeCompare(b.id));
  return apps;
}

export function appById(apps: AppInfo[]): Map<string, AppInfo> {
  return new Map(apps.map(a => [a.id, a]));
}

export type OwnerResolver = (path: string | undefined) => string | null;

/** Longest-root-prefix ownership (CONTRACT §6). Process units (`…#worker:…`) never own by prefix. */
export function makeOwnerResolver(apps: AppInfo[]): OwnerResolver {
  const byRoot = new Map<string, string>();
  let rootApp: string | null = null;
  for (const a of apps) {
    if (isProcessUnit(a.id)) continue;
    if (!byRoot.has(a.root)) byRoot.set(a.root, a.id);
    if (a.root === '') rootApp = a.id;
  }
  return (path) => {
    if (!path) return null;
    let p = path;
    for (;;) {
      const hit = byRoot.get(p);
      if (hit) return hit;
      const i = p.lastIndexOf('/');
      if (i < 0) break;
      p = p.slice(0, i);
    }
    return rootApp;
  };
}

/**
 * Final ownership of a node given prefix ownership and the applications that claim its file
 * through `belongs_to`. Only process units (`…#worker:…`) change ownership: a file reached by
 * exactly one worker belongs to that worker, whether or not the container claims it too. A file
 * reached by several workers is common code and stays with the container, as does a file a
 * worker reaches inside another application's boundary.
 */
export function resolveOwner(
  prefixOwner: string | null,
  claims: readonly string[] | undefined,
  rootOf: (id: string) => string | undefined,
): string | null {
  if (!claims || claims.length === 0) return prefixOwner;
  let unit: string | null = null;
  for (const claim of claims) {
    if (!isProcessUnit(claim)) continue;
    if (unit) return prefixOwner;
    unit = claim;
  }
  if (!unit) return prefixOwner;
  if (prefixOwner !== null && rootOf(unit) !== rootOf(prefixOwner)) return prefixOwner;
  return unit;
}

/** Non-production categories inferred from node types when a graph carries no `metadata.context`. */
const TYPE_CONTEXT: Record<string, string> = {
  test_suite: 'test', test_case: 'test', fixture: 'fixture', mock: 'mock',
  migration: 'migration', ci_pipeline: 'ci', build_target: 'build', configuration: 'config',
  document: 'docs', architectural_decision: 'docs',
};

export function readContext(v: unknown): NodeContext | null {
  if (!v || typeof v !== 'object') return null;
  const c = (v as { category?: unknown }).category;
  if (typeof c !== 'string' || !c) return null;
  const r = (v as { runtime?: unknown }).runtime;
  return { category: c.toLowerCase(), ...(typeof r === 'string' && r ? { runtime: r.toLowerCase() } : {}) };
}

/** Context of a node: its own metadata, else its file's, else its node type (CONTRACT §3). */
export function contextOfNode(node: WeavexNode, fileContext: Map<string, NodeContext>): NodeContext {
  const own = readContext(node.metadata?.context);
  if (own) return own;
  if (node.file) {
    const fromFile = fileContext.get(node.file);
    if (fromFile) return fromFile;
  }
  const t = TYPE_CONTEXT[node.type];
  return t ? { category: t } : { category: 'production' };
}

export interface SubsystemInfo {
  /** Stable key: `<appId>|<path relative to nothing>`. */
  key: string;
  appId: string;
  /** Directory of the subsystem (repository-relative). */
  path: string;
  label: string;
  /** True when the key comes from a real `subsystem` node rather than a derived directory. */
  declared: boolean;
  nodeId: string | null;
}

const GENERIC_CONTAINERS = new Set(['src', 'lib', 'libs', 'app', 'apps', 'source', 'sources', 'pkg', 'internal', 'main', 'packages']);

export function lastSegment(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? path : path.slice(i + 1);
}

/**
 * Subsystem of a file: the declared `subsystem` node whose path is the longest prefix and lies
 * inside the owning application's boundary; otherwise the first meaningful directory below the
 * boundary root.
 */
export function makeSubsystemResolver(apps: AppInfo[], subsystemNodes: WeavexNode[]): (path: string | undefined, appId: string | null) => SubsystemInfo | null {
  const declared = subsystemNodes
    .map(n => ({ path: str(n.metadata?.path) ?? n.id.replace(/^subsystem:/, ''), id: n.id }))
    .filter(s => s.path !== undefined && s.path !== null)
    .sort((a, b) => b.path.length - a.path.length || a.path.localeCompare(b.path));
  const rootOf = new Map(apps.map(a => [a.id, a.root]));

  return (path, appId) => {
    if (!path) return null;
    const owner = appId ?? '';
    const boundary = appId ? (rootOf.get(appId) ?? '') : '';
    for (const s of declared) {
      if (!isUnder(s.path, boundary) || !isUnder(path, s.path)) continue;
      const label = s.path === boundary ? (lastSegment(s.path) || 'root') : relativeTo(s.path, boundary);
      return { key: `${owner}|${s.path}`, appId: owner, path: s.path, label: label || 'root', declared: true, nodeId: s.id };
    }
    const rel = relativeTo(dirname(path), boundary);
    let derived = '.';
    if (rel) {
      const segs = rel.split('/');
      derived = segs.length > 1 && GENERIC_CONTAINERS.has(segs[0]) ? `${segs[0]}/${segs[1]}` : segs[0];
    }
    const full = derived === '.' ? boundary : (boundary ? `${boundary}/${derived}` : derived);
    return { key: `${owner}|${full}`, appId: owner, path: full, label: derived === '.' ? 'root' : lastSegment(derived), declared: false, nodeId: null };
  };
}

/** Shared resources are grouped by what they are, so a database, a queue and an external API read differently. */
export function resourceCategory(type: string): { key: string; label: string } {
  switch (type) {
    case 'database': case 'table': case 'collection': case 'model': case 'column': case 'migration':
    case 'cache': case 'cache_key': case 'index': case 'storage_bucket':
      return { key: 'data', label: 'Data stores' };
    case 'queue': case 'topic': case 'event': case 'scheduled_task': case 'job': case 'worker':
    case 'event_listener':
      return { key: 'messaging', label: 'Queues & events' };
    case 'external_api': case 'ai_model':
      return { key: 'external', label: 'External services' };
    case 'env_var': case 'configuration': case 'feature_flag': case 'build_target': case 'ci_pipeline':
    case 'container': case 'deployment':
      return { key: 'config', label: 'Config & infrastructure' };
    default:
      return { key: 'other', label: 'Other shared' };
  }
}

export function regionOfNode(node: WeavexNode, owner: string | null): string {
  if (node.type === 'repository' || node.type === 'workspace') return STRUCTURE_REGION;
  if (node.type === 'external_package') return PACKAGES_REGION;
  if (owner) return owner;
  return SHARED_REGION;
}

/** Short human role derived from the contract's `kind` / `appType` enumerations (never from names). */
export function appRoleLabel(app: Pick<AppInfo, 'kind' | 'appType' | 'runtime'>): string {
  const k = app.kind;
  const t = app.appType;
  if (k === 'worker' || t === 'worker') return 'Worker';
  if (k === 'library' || t === 'library') return 'Shared library';
  if (k === 'cli' || t === 'cli') return 'CLI';
  if (t === 'web-frontend') return 'Frontend';
  if (t === 'api' || t === 'backend') return 'API service';
  if (t === 'fullstack' || t === 'web-app') return 'Web application';
  if (t === 'desktop') return 'Desktop app';
  if (k === 'service') return 'Service';
  if (app.runtime === 'browser') return 'Frontend';
  return 'Application';
}

export function appTechLabel(app: { framework: string | null; frameworks?: string[]; runtime: string | null; language: string | null }): string | null {
  const fw = app.framework ?? app.frameworks?.[0] ?? null;
  const rt = app.runtime && app.runtime !== 'unknown' ? app.runtime : null;
  if (fw && rt && fw.toLowerCase() !== rt.toLowerCase()) return `${fw} · ${rt}`;
  return fw ?? rt ?? app.language ?? null;
}

// ---------------------------------------------------------------------------
// Incremental graph index (shared by the main thread and the worker)
// ---------------------------------------------------------------------------

const edgeKey = (e: { source: string; target: string; label: string }) => `${e.source}\u0000${e.target}\u0000${e.label}`;

/**
 * Node/edge lookup plus the derived application model. Updates are applied incrementally so a
 * live delta costs O(delta) rather than a full rescan of the graph.
 */
export class GraphIndex {
  byId = new Map<string, WeavexNode>();
  edges = new Map<string, WeavexEdge>();
  apps: AppInfo[] = [];
  /** file path → context declared by that file's node. */
  fileContext = new Map<string, NodeContext>();
  /** file path → application ids claiming the file through `belongs_to`. */
  claims = new Map<string, string[]>();

  private prefixOwner: OwnerResolver = () => null;
  private roots = new Map<string, string>();
  private ownerCache = new Map<string, string | null>();
  private legacy = true;

  reset(nodes: WeavexNode[], edges: WeavexEdge[]): void {
    this.byId.clear();
    this.edges.clear();
    this.fileContext.clear();
    this.claims.clear();
    this.ownerCache.clear();
    this.legacy = true;
    for (const n of nodes) {
      this.byId.set(n.id, n);
      this.noteNode(n);
    }
    for (const e of edges) {
      this.edges.set(edgeKey(e), e);
      this.noteEdge(e);
    }
    this.rebuildApps();
  }

  applyDelta(delta: GraphDeltaPayload): void {
    let appsDirty = false;
    for (const id of delta.removedNodeIds) {
      const prev = this.byId.get(id);
      if (!prev) continue;
      if (prev.type === 'application' || (this.legacy && (prev.type === 'service' || prev.type === 'internal_package'))) appsDirty = true;
      if (prev.type === 'file' && prev.file && readContext(prev.metadata?.context)) this.fileContext.delete(prev.file);
      this.byId.delete(id);
    }
    for (const n of [...delta.addedNodes, ...delta.updatedNodes]) {
      if (n.type === 'application' || (this.legacy && (n.type === 'service' || n.type === 'internal_package'))) appsDirty = true;
      const prev = this.byId.get(n.id);
      // A file that lost its context must not keep a stale entry.
      if (prev?.type === 'file' && prev.file && prev.file !== n.file) this.fileContext.delete(prev.file);
      if (n.type === 'file' && n.file && !readContext(n.metadata?.context)) this.fileContext.delete(n.file);
      this.byId.set(n.id, n);
      this.noteNode(n);
    }
    if (delta.removedEdges.length || delta.addedEdges.length) {
      let claimsDirty = false;
      for (const e of delta.removedEdges) {
        this.edges.delete(edgeKey(e));
        if (e.label === 'belongs_to') claimsDirty = true;
      }
      for (const e of delta.addedEdges) {
        this.edges.set(edgeKey(e), e);
        if (e.label === 'belongs_to') claimsDirty = true;
      }
      if (claimsDirty) this.rebuildClaims();
    }
    for (const id of [...delta.removedNodeIds, ...delta.addedNodes.map(n => n.id), ...delta.updatedNodes.map(n => n.id)]) {
      this.ownerCache.delete(id);
    }
    if (appsDirty) this.rebuildApps();
  }

  private noteNode(n: WeavexNode): void {
    if (n.type === 'file' && n.file) {
      const ctx = readContext(n.metadata?.context);
      if (ctx) this.fileContext.set(n.file, ctx);
    }
  }

  private noteEdge(e: WeavexEdge): void {
    if (e.label !== 'belongs_to') return;
    // Unreached physical-container fallback edges in multi-unit boundaries must not override runtime ownership.
    if (e.metadata?.physicalContainer === true && e.metadata?.runtimeReachable === false) return;
    const s = this.byId.get(e.source);
    const t = this.byId.get(e.target);
    let owner: string | null = null;
    let file: string | undefined;
    if (s?.type === 'application' && t?.file) { owner = s.id; file = t.file; }
    else if (t?.type === 'application' && s?.file) { owner = t.id; file = s.file; }
    if (!owner || !file) return;
    const list = this.claims.get(file);
    if (list) { if (!list.includes(owner)) list.push(owner); }
    else this.claims.set(file, [owner]);
  }

  private rebuildClaims(): void {
    this.claims.clear();
    for (const e of this.edges.values()) this.noteEdge(e);
    this.ownerCache.clear();
  }

  private rebuildApps(): void {
    this.apps = deriveApplications(this.byId.values());
    this.legacy = this.apps.length > 0 && this.apps.every(a => a.legacy);
    this.prefixOwner = makeOwnerResolver(this.apps);
    this.roots = new Map(this.apps.map(a => [a.id, a.root]));
    this.ownerCache.clear();
  }

  ownerOfId(id: string): string | null {
    if (this.ownerCache.has(id)) return this.ownerCache.get(id) ?? null;
    const node = this.byId.get(id);
    const owner = node ? this.ownerOfNode(node) : null;
    this.ownerCache.set(id, owner);
    return owner;
  }

  ownerOfNode(node: WeavexNode): string | null {
    if (node.type === 'application') return node.id;
    if (node.type === 'repository' || node.type === 'workspace' || node.type === 'external_package') return null;
    const path = nodePath(node);
    if (!path) return null;
    const claims = this.claims.get(path);
    if (claims && claims.length === 1) return claims[0];
    const prefix = this.prefixOwner(path);
    return resolveOwner(prefix, claims, (id) => this.roots.get(id));
  }

  /** Returns all runtime owning applications of a node (length > 1 means shared across units). */
  runtimeOwnersOfNode(node: WeavexNode): string[] {
    if (node.type === 'application') return [node.id];
    if (node.type === 'repository' || node.type === 'workspace' || node.type === 'external_package') return [];
    const path = nodePath(node);
    if (!path) return [];
    const claims = this.claims.get(path);
    if (claims && claims.length > 0) return claims;
    const single = this.ownerOfNode(node);
    return single ? [single] : [];
  }

  regionOfNode(node: WeavexNode): string {
    return regionOfNode(node, this.ownerOfNode(node));
  }

  contextOf(node: WeavexNode): NodeContext {
    return contextOfNode(node, this.fileContext);
  }

  app(id: string | null | undefined): AppInfo | undefined {
    return id ? this.apps.find(a => a.id === id) : undefined;
  }

  get isLegacy(): boolean {
    return this.legacy;
  }
}
