export interface EvidenceItem {
  detector?: string;
  provenance?: string;
  file?: string;
  line?: number;
  column?: number;
  method?: string;
  confidence?: string;
  detail?: string;
}

/** Execution context of a file (CONTRACT §3). Missing means "unknown — treat as production". */
export interface NodeContext {
  category: string;
  runtime?: string;
}

export interface WeavexNode {
  id: string;
  name: string;
  type: string;
  kind?: string;
  role?: string;
  file?: string;
  line?: number;
  endLine?: number;
  className?: string;
  method?: string;
  path?: string;
  summary?: string;
  summaryDigest?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface WeavexEdge {
  source: string;
  target: string;
  label: string;
  provenance: string;
  detector?: string;
  file?: string;
  line?: number;
  confidence?: string;
  metadata?: Record<string, unknown>;
  evidence?: EvidenceItem[];
}

export interface GraphStats {
  nodeCount: number;
  edgeCount: number;
  fileCount: number;
  unresolvedCount: number;
  nodesByType: Record<string, number>;
  edgesByLabel: Record<string, number>;
  edgesByProvenance: Record<string, number>;
}

export interface GraphResponse {
  revision: string;
  version?: number;
  mode?: 'full' | 'delta';
  schemaVersion: number;
  pipelineVersion: number | null;
  phase: string;
  nodes: WeavexNode[];
  edges: WeavexEdge[];
  stats: GraphStats | null;
  unresolvedCount: number;
  unresolved: Array<Record<string, unknown>>;
  diagnostics: Array<Record<string, unknown> | string>;
  detectors: Record<string, unknown> | null;
  analysis?: {
    mode?: string;
    semanticSkipped?: boolean;
    engines?: Record<string, string>;
    fallbackReasons?: string[];
  } | null;
  fileCount: number;
}

export interface GraphDeltaPayload {
  version: number;
  baseVersion: number;
  revision: string;
  phase: string;
  updatedAt: string;
  stats: GraphStats | null;
  unresolvedCount: number;
  addedNodes: WeavexNode[];
  updatedNodes: WeavexNode[];
  removedNodeIds: string[];
  addedEdges: WeavexEdge[];
  removedEdges: Array<{ source: string; target: string; label: string }>;
}

export interface RevisionMeta {
  revision: string;
  createdAt?: string;
  updatedAt?: string;
  nodeCount?: number | null;
  edgeCount?: number | null;
  fileCount?: number | null;
  unresolvedCount?: number | null;
  schemaVersion?: number;
}

export interface ImpactResult {
  id: string;
  name: string;
  type: string;
  file: string | null;
  line: number | null;
  hops: number;
  direct?: boolean;
  confidence?: 'definite' | 'possible';
  isTest: boolean;
  path: string[];
  relations: Array<{ from: string; to: string; label: string; provenance: string; evidence?: EvidenceItem | null }>;
  // Added by the Phase 9 server change (CONTRACT §5). Older servers omit them:
  // missing `context` means production and missing `application` means unknown owner.
  context?: NodeContext | null;
  application?: string | null;
  crossService?: boolean;
}

export interface NodeDetailResponse {
  node: WeavexNode;
  nodeMeta: { group: string; lod: number; label: string };
  dependencies: Array<{ edge: WeavexEdge; node: WeavexNode; edgeMeta: { group: string; impactDirection: string; description: string } }>;
  dependents: Array<{ edge: WeavexEdge; node: WeavexNode; edgeMeta: { group: string; impactDirection: string; description: string } }>;
}

export interface DiffResponse {
  from: string;
  to: string;
  summary: {
    addedNodes: number;
    removedNodes: number;
    changedNodes: number;
    renamedNodes?: number;
    addedEdges: number;
    removedEdges: number;
    truncated?: boolean;
  };
  addedNodes: WeavexNode[];
  removedNodes: WeavexNode[];
  changedNodes: Array<{ id: string; node: WeavexNode; changes: string[] }>;
  renamedNodes?: Array<{ fromId: string; toId: string; fromName: string; toName: string; file?: string; confidence?: string }>;
  addedEdges: WeavexEdge[];
  removedEdges: WeavexEdge[];
}

export interface AssistantResponse {
  configured: boolean;
  mode: string;
  answer: string;
  nodes?: Array<{ id: string; name: string; type: string; file?: string | null; line?: number | null }>;
  highlightIds?: string[];
  highlightPath?: string[];
  focusNodeId?: string | null;
  toolCalls?: Array<{ name: string; args: Record<string, unknown>; resultCount?: number | null; error?: string }>;
}

export interface EnrichmentStatus {
  configured: boolean;
  enabled: boolean;
  mode: 'metadata' | 'source';
  status: 'idle' | 'running' | 'completed' | 'failed';
  completed: number;
  failed: number;
  cached: number;
  total: number;
  pending: number;
  message?: string;
}

export type ThemeMode = 'dark' | 'light';
export type LodLevel = 'overview' | 'architecture' | 'modules' | 'symbols' | 'all';

/** What node fill colour encodes. Zone glow always encodes the service regardless of this mode. */
export type ColorMode = 'type' | 'service' | 'subsystem' | 'impact';

/** Blast-radius scope: `production` excludes test, fixture, mock, script, build, CI, migration and config code. */
export type ImpactScope = 'production' | 'all';
