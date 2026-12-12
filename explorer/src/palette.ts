import type { LodLevel, WeavexNode, ThemeMode } from './types';

/** Cohesive, muted-for-density architectural palette (dark & light themes). */
export const GROUP_COLORS: Record<string, { dark: string; light: string; glow: string; label: string }> = {
  structure: { dark: '#5b9bd5', light: '#2563eb', glow: 'rgba(91, 155, 213, 0.11)', label: 'Structure' },
  language:  { dark: '#9f7aea', light: '#7c3aed', glow: 'rgba(159, 122, 234, 0.10)', label: 'Symbols' },
  frontend:  { dark: '#38bdf8', light: '#0284c7', glow: 'rgba(56, 189, 248, 0.12)', label: 'Frontend' },
  backend:   { dark: '#ec4899', light: '#db2777', glow: 'rgba(236, 72, 153, 0.12)', label: 'Backend & API' },
  data:      { dark: '#10b981', light: '#059669', glow: 'rgba(16, 185, 129, 0.12)', label: 'Data & Storage' },
  async:     { dark: '#f97316', light: '#ea580c', glow: 'rgba(249, 115, 22, 0.11)', label: 'Async & Events' },
  infra:     { dark: '#eab308', light: '#ca8a04', glow: 'rgba(234, 179, 8, 0.10)', label: 'Infra & Config' },
  testing:   { dark: '#84cc16', light: '#4d7c0f', glow: 'rgba(132, 204, 22, 0.09)', label: 'Tests' },
  docs:      { dark: '#94a3b8', light: '#475569', glow: 'rgba(148, 163, 184, 0.08)', label: 'Docs & ADRs' },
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
  return GROUP_COLORS[g]?.[theme] ?? (theme === 'dark' ? '#5b9bd5' : '#2563eb');
}

/** Crisp bounded node sizing: keeps hubs distinguishable without bloated overlapping discs. */
export function sizeForNode(node: WeavexNode, degree: number): number {
  const t = (node.kind ?? node.type)?.toLowerCase();
  let base = 2.8;
  if (node.metadata?.isAggregate) {
    const count = Number(node.metadata.memberCount ?? 1);
    return Math.min(13, 5.5 + Math.sqrt(count) * 0.45);
  }
  if (t === 'repository' || t === 'service' || t === 'workspace') base = 7.5;
  else if (t === 'internal_package' || t === 'database' || t === 'cache' || t === 'subsystem') base = 6.2;
  else if (t === 'external_package' || t === 'external_api' || t === 'container' || t === 'deployment') base = 4.8;
  else if (t === 'route' || t === 'endpoint' || t === 'page' || t === 'table' || t === 'collection' || t === 'queue' || t === 'worker') base = 4.6;
  else if (t === 'file' || t === 'controller' || t === 'router' || t === 'component' || t === 'model') base = 3.8;
  else if (t === 'column' || t === 'type_alias' || t === 'exported_constant') base = 2.2;
  return base + Math.min(3.5, Math.sqrt(Math.max(0, degree)) * 0.42);
}

/** Subdued default edge palette so dense graphs remain readable without starburst glare. */
export function edgeColor(label: string, theme: ThemeMode, edgeCountTotal = 0): string {
  const l = label.toLowerCase();
  const dense = edgeCountTotal > 3000;
  const alpha = dense ? (theme === 'dark' ? 0.14 : 0.16) : (theme === 'dark' ? 0.24 : 0.28);

  if (l === 'fetches' || l === 'submits_to' || l === 'requests' || l === 'invokes_action') {
    return `rgba(236, 72, 153, ${Math.min(0.42, alpha * 1.6)})`;
  }
  if (l === 'reads_from' || l === 'writes_to' || l === 'deletes_from' || l === 'queries' || l === 'maps_to') {
    return `rgba(16, 185, 129, ${Math.min(0.4, alpha * 1.5)})`;
  }
  if (l === 'renders' || l === 'uses_hook' || l === 'uses_store' || l === 'navigates_to') {
    return `rgba(56, 189, 248, ${Math.min(0.36, alpha * 1.4)})`;
  }
  if (l === 'publishes' || l === 'subscribes_to' || l === 'enqueues' || l === 'consumes') {
    return `rgba(249, 115, 22, ${Math.min(0.36, alpha * 1.4)})`;
  }
  if (l === 'intercepts' || l === 'protects' || l === 'handles' || l === 'routes' || l === 'mounts') {
    return `rgba(236, 72, 153, ${alpha})`;
  }
  if (l === 'uses_env' || l === 'configured_by') {
    return `rgba(234, 179, 8, ${alpha * 0.75})`;
  }
  if (l === 'tests' || l === 'mocks') {
    return `rgba(132, 204, 22, ${alpha * 0.55})`;
  }
  if (l === 'contains' || l === 'belongs_to') {
    return theme === 'dark' ? 'rgba(148, 163, 184, 0.05)' : 'rgba(100, 116, 139, 0.07)';
  }
  return theme === 'dark' ? `rgba(148, 163, 184, ${alpha})` : `rgba(71, 85, 105, ${alpha})`;
}
