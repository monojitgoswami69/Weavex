/**
 * Worker protocol and columnar view results shared by the layout worker and the renderer.
 *
 * Views are columnar (typed arrays plus small dictionaries) so that a 50k-node view crosses the
 * worker boundary in a few milliseconds instead of cloning tens of thousands of objects.
 */

import type { LodLevel } from './types';

// ---- Region kinds -------------------------------------------------------------------------------

export type RegionKind = 'service' | 'shared' | 'packages' | 'structure';

// ---- Requests (main thread → worker) -----------------------------------------------------------

export interface GraphRequest {
  kind: 'graph';
  nodes: WeavexNodeLite[];
  edges: WeavexEdgeLite[];
  /** Preserve existing node positions, region layout, and service hues (e.g. revision switches). */
  preserveLayout?: boolean;
}

export interface WeavexNodeLite {
  id: string;
  name: string;
  type: string;
  kind?: string;
  role?: string;
  file?: string;
  line?: number;
  method?: string;
  path?: string;
  metadata?: Record<string, unknown>;
}

export interface WeavexEdgeLite {
  source: string;
  target: string;
  label: string;
  provenance?: string;
  detector?: string;
  file?: string;
  line?: number;
  metadata?: Record<string, unknown>;
  evidence?: Array<{ detector?: string; provenance?: string; file?: string; line?: number; method?: string; detail?: string }>;
}

export interface DeltaRequest {
  kind: 'delta';
  addedNodes: WeavexNodeLite[];
  updatedNodes: WeavexNodeLite[];
  removedNodeIds: string[];
  addedEdges: WeavexEdgeLite[];
  removedEdges: Array<{ source: string; target: string; label: string }>;
}

/** One impacted node: `[id, hops, category]` where category is 0 production, 1 test, 2 other non-production. */
export type ImpactHit = [id: string, hops: number, category: number];

export interface ImpactInput {
  selected: string | null;
  hits: ImpactHit[];
  /** Node ids of consecutive steps of every impact path, flattened: [a0, b0, a1, b1, …]. */
  pairs: string[];
}

export interface ViewRequest {
  kind: 'view';
  seq: number;
  lod: LodLevel;
  /** Regions rendered as a single hub node. */
  collapsed: string[];
  /** Regions not rendered at all. */
  hidden: string[];
  /** Region shown alone (plus the shared resources it uses). */
  isolated: string | null;
  /** Aggregate ids whose members are shown directly. */
  expanded: string[];
  /** Node ids shown directly whatever the level of detail. */
  force: string[];
  selected: string | null;
  impact: ImpactInput | null;
  /** Discard remembered positions and lay everything out again. */
  landscape?: boolean;
  resetLayout?: boolean;
}

export interface MembersRequest {
  kind: 'members';
  seq: number;
  /** View node ids of the bundle's endpoints. */
  source: string;
  target: string;
  offset: number;
  limit: number;
}

export interface ServiceDetailRequest {
  kind: 'serviceDetail';
  seq: number;
  service: string;
}

export interface SharedResourcesRequest {
  kind: 'sharedResources';
  seq: number;
  /** Restrict to resources used by this application. */
  service: string | null;
  limit: number;
}

export interface PairEdgesRequest {
  kind: 'pairEdges';
  seq: number;
  /** Two application ids, or an application id and `region:shared`. */
  a: string;
  b: string;
  limit: number;
}

export type WorkerRequest = GraphRequest | DeltaRequest | ViewRequest | MembersRequest | ServiceDetailRequest | SharedResourcesRequest | PairEdgesRequest;

// ---- Underlying connections ------------------------------------------------------------------------

export interface UnderlyingEdge {
  source: string;
  sourceName: string;
  sourceType: string;
  target: string;
  targetName: string;
  targetType: string;
  label: string;
  provenance: string;
  file: string | null;
  line: number | null;
  /** Short evidence detail such as `router.push('/login')` or `INSERT users`. */
  detail: string | null;
  method: string | null;
  url: string | null;
  /** True when the two endpoints belong to different applications. */
  crossService: boolean;
}

export interface LabelCount { label: string; count: number }

export interface MembersResponse {
  kind: 'members';
  seq: number;
  source: string;
  target: string;
  total: number;
  labels: LabelCount[];
  provenances: LabelCount[];
  crossService: number;
  items: UnderlyingEdge[];
}

export interface LinkSummary {
  /** Application id, or `region:shared` / `region:packages`. */
  other: string;
  total: number;
  labels: LabelCount[];
  crossService: boolean;
}

export interface ResourceUse {
  id: string;
  name: string;
  type: string;
  total: number;
  labels: LabelCount[];
}

export interface ServiceDetailResponse {
  kind: 'serviceDetail';
  seq: number;
  service: string;
  out: LinkSummary[];
  in: LinkSummary[];
  shared: ResourceUse[];
}

export interface SharedResource {
  id: string;
  name: string;
  type: string;
  category: string;
  users: Array<{ service: string; total: number }>;
}

export interface SharedResourcesResponse {
  kind: 'sharedResources';
  seq: number;
  resources: SharedResource[];
  total: number;
}

export interface PairEdgesResponse {
  kind: 'pairEdges';
  seq: number;
  a: string;
  b: string;
  total: number;
  labels: LabelCount[];
  items: UnderlyingEdge[];
}

export interface WorkerError {
  kind: 'error';
  seq: number;
  message: string;
}

// ---- View result --------------------------------------------------------------------------------------

export interface ViewStats {
  rawNodes: number;
  rawEdges: number;
  /** Raw nodes shown directly (not folded into an aggregate or a hub). */
  directNodes: number;
  /** Raw edges not drawn: an endpoint is hidden (level of detail, filter, isolation). */
  hiddenEdges: number;
  /** Raw edges whose endpoints share one representative (inside an aggregate, hub or self loop). */
  internalEdges: number;
  /** Raw edges represented by a drawn bundle. */
  drawnEdges: number;
  /** Number of drawn bundles (graphology edges). */
  bundles: number;
  layoutMs: number;
  viewMs: number;
}

export const NODE_FLAG_HUB = 1;
export const NODE_FLAG_ANCHOR = 2;
export const NODE_FLAG_SELECTED = 4;
export const NODE_FLAG_NON_PRODUCTION = 8;
export const NODE_FLAG_SHARED = 16;

/** Node kinds in a view. */
export const VIEW_KIND_RAW = 0;
export const VIEW_KIND_SECTION = 1;
export const VIEW_KIND_BLOCK = 2;
export const VIEW_KIND_REGION = 3;

export const EDGE_FLAG_CROSS_SERVICE = 1;
export const EDGE_FLAG_SHARED = 2;
export const EDGE_FLAG_PACKAGES = 4;
/** The bundle carries a readable count label (several edges, or an aggregate endpoint). */
export const EDGE_FLAG_AGGREGATE = 8;
export const EDGE_FLAG_STRUCTURAL = 16;
export const EDGE_FLAG_SYNTHETIC = 32;

/**
 * Class of a node for the "impact surface" colouring mode: what a change to it can reach.
 * 0 service-internal, 1 touches a shared resource, 2 takes part in cross-service communication,
 * 3 both, 4 test/fixture/mock, 5 script/build/CI/migration/config, 6 structure or documentation.
 */
export type ImpactClass = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface ViewNodes {
  count: number;
  ids: string[];
  names: string[];
  kind: Uint8Array;
  /** Raw slot of the node in the worker's graph, or -1 for aggregates. */
  slot: Int32Array;
  /** Index into `types`. */
  type: Uint8Array;
  /** Index into `groups`. */
  group: Uint8Array;
  /** Index into `ViewResult.regions`, or -1. */
  region: Int16Array;
  /** Index into `ViewResult.sections`, or -1. */
  section: Int32Array;
  flags: Uint8Array;
  degree: Uint16Array;
  impactHops: Uint8Array;
  /** 0 production, 1 test, 2 other non-production. */
  impactCategory: Uint8Array;
  impactClass: Uint8Array;
  /** Members folded into the node (1 for raw nodes). */
  members: Uint32Array;
  /** Impacted members folded into the node. */
  impacted: Uint32Array;
  positions: Float32Array;
}

export interface ViewEdges {
  count: number;
  source: Uint32Array;
  target: Uint32Array;
  /** Underlying edges in the bundle. */
  total: Uint32Array;
  /** Dominant label (index into `labels`). */
  primary: Uint16Array;
  /** Per-bundle label breakdown in CSR form. */
  labelPtr: Uint32Array;
  labelIndex: Uint16Array;
  labelCount: Uint32Array;
  flags: Uint8Array;
  /** Underlying edges that lie on an impact path. */
  impact: Uint32Array;
}

export interface RegionLevel {
  /** Iso value relative to the content footprint (positive = outside). */
  t: number;
  /** Cumulative opacity the level adds, in 0..1 (before theme scaling). */
  alpha: number;
  /** Flat [x0,y0,x1,y1,…] loops, relative to the region centre. */
  loops: Float32Array[];
}

export interface RegionView {
  index: number;
  id: string;
  kind: RegionKind;
  name: string;
  role: string;
  tech: string | null;
  root: string;
  legacy: boolean;
  primary: boolean;
  /** Centre in graph coordinates. */
  x: number;
  y: number;
  /** Radius of the content footprint. */
  radius: number;
  /** Territory extent including the glow falloff, in graph coordinates. */
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  nodeCount: number;
  fileCount: number;
  /** Nodes of this region shown directly in this view. */
  visibleNodes: number;
  collapsed: boolean;
  hidden: boolean;
  isolated: boolean;
  /** Stable index among applications (insertion order), or -1. */
  serviceIndex: number;
  /** Service hue in [0,1), or -1 for shared resources / packages / structure. */
  hue: number;
  impacted: number;
  selected: boolean;
  /** View index of the region's hub node, or -1. */
  anchor: number;
  levels: RegionLevel[];
}

export interface SectionView {
  index: number;
  key: string;
  label: string;
  /** Index into `regions`. */
  region: number;
  x: number;
  y: number;
  radius: number;
  count: number;
  /** View index of the subsystem node, or -1. */
  anchor: number;
  /** View index of this section's aggregate node in this view, or -1. */
  aggregate: number;
  expanded: boolean;
}

export interface ViewResult {
  kind: 'view';
  seq: number;
  lod: LodLevel;
  stats: ViewStats;
  nodes: ViewNodes;
  edges: ViewEdges;
  regions: RegionView[];
  sections: SectionView[];
  labels: string[];
  groups: string[];
  types: string[];
  /** Every aggregate id that exists at this level of detail (used to prune stale expansions). */
  aggregateIds: string[];
  /** Content extent (graph coordinates) including territories. */
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  /** Applications of the graph, in a stable order (for the navigator). */
  services: ServiceInfo[];
  /** True when the positions of already placed nodes were left untouched by this request. */
  layoutStable: boolean;
}

export interface ServiceInfo {
  id: string;
  name: string;
  root: string;
  kind: string;
  appType: string;
  framework: string | null;
  runtime: string | null;
  language: string | null;
  primary: boolean;
  legacy: boolean;
  nodeCount: number;
  fileCount: number;
  /** Stable index used for the hue; assigned on first sight and never reused for another service. */
  index: number;
  hue: number;
}

export type WorkerResponse = ViewResult | MembersResponse | ServiceDetailResponse | SharedResourcesResponse | PairEdgesResponse | WorkerError;
