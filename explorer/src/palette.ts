import type { LodLevel, WeavexNode, ThemeMode } from './types';

/** Cohesive, refined architectural palette (dark & light themes). */
export const GROUP_COLORS: Record<string, { dark: string; light: string; glow: string; label: string }> = {
  structure: { dark: '#60a5fa', light: '#2563eb', glow: 'rgba(96, 165, 250, 0.09)', label: 'Structure' },
  language:  { dark: '#a78bfa', light: '#7c3aed', glow: 'rgba(167, 139, 250, 0.09)', label: 'Symbols' },
  frontend:  { dark: '#38bdf8', light: '#0284c7', glow: 'rgba(56, 189, 248, 0.10)', label: 'Frontend' },
  backend:   { dark: '#f472b6', light: '#db2777', glow: 'rgba(244, 114, 182, 0.10)', label: 'Backend & API' },
  data:      { dark: '#34d399', light: '#059669', glow: 'rgba(52, 211, 153, 0.10)', label: 'Data & Storage' },
  async:     { dark: '#fb923c', light: '#ea580c', glow: 'rgba(251, 146, 60, 0.09)', label: 'Async & Events' },
  infra:     { dark: '#fbbf24', light: '#d97706', glow: 'rgba(251, 191, 36, 0.08)', label: 'Infra & Config' },
  testing:   { dark: '#84cc16', light: '#4d7c0f', glow: 'rgba(132, 204, 22, 0.08)', label: 'Tests' },
  docs:      { dark: '#94a3b8', light: '#475569', glow: 'rgba(148, 163, 184, 0.07)', label: 'Docs & ADRs' },
};

const TYPE_GROUP: Record<string, string> = {
  repository: 'structure', workspace: 'structure', service: 'structure', subsystem: 'structure',
  directory: 'structure', internal_package: 'structure', external_package: 'structure',
  entry_point: 'structure', file: 'structure',
  function: 'language', class: 'language', method: 'language', interface: 'language',
  type_alias: 'language', enum: 'language', exported_constant: 'language',
  decorator: 'language', validation_schema: 'language',
  component: 'frontend', page: 'frontend', layout: 'frontend', hook: 'frontend',
  provider: 'frontend', store: 'frontend', server_action: 'frontend', api_client: 'frontend',
  route: 'backend', endpoint: 'backend', router: 'backend', controller: 'backend',
  middleware: 'backend', proxy: 'backend', rewrite_rule: 'backend', guard: 'backend',
  dependency_provider: 'backend', external_api: 'backend', webhook: 'backend',
  websocket_event: 'backend', graphql_operation: 'backend',
  database: 'data', table: 'data', collection: 'data', model: 'data',
  column: 'data', migration: 'data', cache: 'data', storage_bucket: 'data',
  queue: 'async', job: 'async', worker: 'async', scheduled_task: 'async',
  event: 'async', event_listener: 'async', topic: 'async',
  env_var: 'infra', configuration: 'infra', feature_flag: 'infra',
  container: 'infra', deployment: 'infra', ci_pipeline: 'infra', build_target: 'infra',
  test_suite: 'testing', test_case: 'testing', fixture: 'testing', mock: 'testing',
  document: 'docs', architectural_decision: 'docs',
};

const TYPE_LOD: Record<string, number> = {
  repository: 0, workspace: 0, service: 0, internal_package: 0, external_package: 0,
  database: 0, cache: 0, storage_bucket: 0, external_api: 0, container: 0, deployment: 0,
  subsystem: 1, directory: 1, entry_point: 1, page: 1, route: 1, endpoint: 1, proxy: 1,
  table: 1, collection: 1, queue: 1, worker: 1, scheduled_task: 1, topic: 1, ci_pipeline: 1,
  file: 2, component: 2, layout: 2, provider: 2, store: 2, server_action: 2, api_client: 2,
  router: 2, controller: 2, middleware: 2, rewrite_rule: 2, guard: 2, webhook: 2,
  websocket_event: 2, graphql_operation: 2, model: 2, migration: 2, job: 2, event: 2,
  event_listener: 2, configuration: 2, feature_flag: 2, build_target: 2,
  test_suite: 2, document: 2, architectural_decision: 2,
  function: 3, class: 3, method: 3, interface: 3, enum: 3, validation_schema: 3,
  hook: 3, dependency_provider: 3, test_case: 3, fixture: 3, mock: 3,
  env_var: 4, type_alias: 4, exported_constant: 4, decorator: 4, column: 4,
};

export const LOD_MAX_TIER: Record<LodLevel, number> = {
  overview: 0,
  architecture: 1,
  modules: 2,
  symbols: 3,
  all: 4,
};

export function groupForNode(node: WeavexNode): string {
  if (node.metadata?.clusterGroup && typeof node.metadata.clusterGroup === 'string') {
    return node.metadata.clusterGroup;
  }
  if (node.kind && TYPE_GROUP[node.kind]) return TYPE_GROUP[node.kind];
  if (node.role && TYPE_GROUP[node.role]) return TYPE_GROUP[node.role];
  return TYPE_GROUP[node.type?.toLowerCase()] ?? 'structure';
}

export function lodForNode(node: WeavexNode): number {
  if (node.kind && TYPE_LOD[node.kind] != null) return Math.min(TYPE_LOD[node.kind], TYPE_LOD[node.type] ?? 3);
  return TYPE_LOD[node.type?.toLowerCase()] ?? 3;
}

export function colorForNode(node: WeavexNode, theme: ThemeMode): string {
  const g = groupForNode(node);
  return GROUP_COLORS[g]?.[theme] ?? (theme === 'dark' ? '#60a5fa' : '#2563eb');
}

/** Crisp bounded node sizing scaled inversely with visible graph density. */
export function sizeForNode(node: WeavexNode, degree: number, visibleNodeCount = 200): number {
  const denseScale = visibleNodeCount > 2000 ? 0.55 : visibleNodeCount > 500 ? 0.72 : 1;
  if (node.metadata?.isAggregate) {
    const count = Number(node.metadata.memberCount ?? 1);
    return Math.min(10, 4.5 + Math.sqrt(count) * 0.28);
  }
  const t = (node.kind ?? node.type)?.toLowerCase();
  let base = 2.4;
  if (t === 'repository' || t === 'service' || t === 'workspace') base = 6.2;
  else if (t === 'internal_package' || t === 'database' || t === 'cache' || t === 'subsystem') base = 5.0;
  else if (t === 'external_package' || t === 'external_api' || t === 'container' || t === 'deployment') base = 4.0;
  else if (t === 'route' || t === 'endpoint' || t === 'page' || t === 'table' || t === 'collection' || t === 'queue' || t === 'worker') base = 3.8;
  else if (t === 'file' || t === 'controller' || t === 'router' || t === 'component' || t === 'model') base = 3.1;
  else if (t === 'column' || t === 'type_alias' || t === 'exported_constant') base = 1.9;
  const raw = base + Math.min(2.6, Math.sqrt(Math.max(0, degree)) * 0.28);
  return Math.max(1.6, raw * denseScale);
}

/**
 * Opaque low-contrast hex colors prevent additive WebGL white-out when thousands
 * of edges cross on dark or light backgrounds!
 */
export function edgeColor(label: string, theme: ThemeMode, edgeCountTotal = 0): string {
  const l = label.toLowerCase();
  const dense = edgeCountTotal > 1200;

  if (l === 'fetches' || l === 'submits_to' || l === 'requests' || l === 'invokes_action') {
    return theme === 'dark' ? (dense ? '#6d284b' : '#9d3b6d') : (dense ? '#f3b7d3' : '#db2777');
  }
  if (l === 'reads_from' || l === 'writes_to' || l === 'deletes_from' || l === 'queries' || l === 'maps_to') {
    return theme === 'dark' ? (dense ? '#14533d' : '#1d7a5a') : (dense ? '#a7e3cb' : '#059669');
  }
  if (l === 'renders' || l === 'uses_hook' || l === 'uses_store' || l === 'navigates_to') {
    return theme === 'dark' ? (dense ? '#1a4966' : '#256c96') : (dense ? '#bae0f5' : '#0284c7');
  }
  if (l === 'publishes' || l === 'subscribes_to' || l === 'enqueues' || l === 'consumes') {
    return theme === 'dark' ? (dense ? '#613314' : '#9a4d1b') : (dense ? '#f6cba9' : '#ea580c');
  }
  if (l === 'intercepts' || l === 'protects' || l === 'handles' || l === 'routes' || l === 'mounts') {
    return theme === 'dark' ? (dense ? '#4c223c' : '#7a335e') : (dense ? '#f3c3da' : '#db2777');
  }
  if (l === 'uses_env' || l === 'configured_by') {
    return theme === 'dark' ? (dense ? '#3e3315' : '#6b5720') : (dense ? '#ede0a8' : '#ca8a04');
  }
  if (l === 'tests' || l === 'mocks') {
    return theme === 'dark' ? (dense ? '#263616' : '#405d22') : (dense ? '#d4e8b4' : '#65a30d');
  }
  if (l === 'contains' || l === 'belongs_to') {
    return theme === 'dark' ? '#131a26' : '#e2e8f0';
  }
  return theme === 'dark' ? (dense ? '#1c2638' : '#2c3b55') : (dense ? '#cbd5e1' : '#94a3b8');
}
