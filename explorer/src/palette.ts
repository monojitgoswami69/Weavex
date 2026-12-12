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
  history:   { dark: '#c4b5fd', light: '#6d28d9', glow: 'rgba(196, 181, 253, 0.08)', label: 'History' },
};

/**
 * Node shape per semantic group. Shape is the colour-independent channel for node
 * semantics, so it must stay readable when nodes are coloured by service, subsystem or impact.
 */
export type NodeShape = 'circle' | 'square' | 'diamond' | 'hexagon' | 'triangle' | 'pentagon' | 'ring' | 'wedge' | 'octagon';

export const GROUP_SHAPE: Record<string, NodeShape> = {
  structure: 'square',
  language: 'circle',
  frontend: 'diamond',
  backend: 'hexagon',
  data: 'octagon',
  async: 'triangle',
  infra: 'pentagon',
  testing: 'ring',
  docs: 'wedge',
  history: 'circle',
};

export const SHAPE_ORDER: NodeShape[] = ['circle', 'square', 'diamond', 'hexagon', 'triangle', 'pentagon', 'ring', 'wedge', 'octagon'];
export const SHAPE_INDEX: Record<string, number> = Object.fromEntries(SHAPE_ORDER.map((s, i) => [s, i]));

const TYPE_GROUP: Record<string, string> = {
  repository: 'structure', workspace: 'structure', service: 'structure', subsystem: 'structure',
  application: 'structure',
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
  websocket_event: 'backend', graphql_operation: 'backend', ai_model: 'backend',
  database: 'data', table: 'data', collection: 'data', model: 'data',
  column: 'data', migration: 'data', cache: 'data', cache_key: 'data', index: 'data', storage_bucket: 'data',
  queue: 'async', job: 'async', worker: 'async', scheduled_task: 'async',
  event: 'async', event_listener: 'async', topic: 'async',
  env_var: 'infra', configuration: 'infra', feature_flag: 'infra',
  container: 'infra', deployment: 'infra', ci_pipeline: 'infra', build_target: 'infra',
  test_suite: 'testing', test_case: 'testing', fixture: 'testing', mock: 'testing',
  contributor: 'history', commit: 'history', change_set: 'history',
  document: 'docs', architectural_decision: 'docs',
};

const TYPE_LOD: Record<string, number> = {
  repository: 0, workspace: 0, service: 0, application: 0, external_package: 0,
  database: 0, cache: 0, storage_bucket: 0, external_api: 0, container: 0, deployment: 0,
  subsystem: 1, internal_package: 1, directory: 1, entry_point: 1, page: 1, route: 1, endpoint: 1, proxy: 1,
  table: 1, collection: 1, queue: 1, worker: 1, scheduled_task: 1, topic: 1, ci_pipeline: 1,
  file: 2, component: 2, layout: 2, provider: 2, store: 2, server_action: 2, api_client: 2,
  router: 2, controller: 2, middleware: 2, rewrite_rule: 2, guard: 2, webhook: 2,
  websocket_event: 2, graphql_operation: 2, ai_model: 2, model: 2, migration: 2, job: 2, event: 2,
  event_listener: 2, configuration: 2, feature_flag: 2, build_target: 2,
  test_suite: 2, document: 2, architectural_decision: 2,
  contributor: 2, commit: 2, change_set: 2,
  function: 3, class: 3, method: 3, interface: 3, enum: 3, validation_schema: 3,
  hook: 3, dependency_provider: 3, test_case: 3, fixture: 3, mock: 3, cache_key: 3,
  env_var: 4, type_alias: 4, exported_constant: 4, decorator: 4, column: 4, index: 4,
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
  return groupForType(node.kind || node.role || node.type);
}

export function groupForType(type: string | undefined): string {
  return TYPE_GROUP[String(type ?? '').toLowerCase()] ?? 'structure';
}

export function shapeForType(type: string | undefined): NodeShape {
  return GROUP_SHAPE[groupForType(type)] ?? 'circle';
}

export function lodForNode(node: WeavexNode): number {
  const own = TYPE_LOD[node.type?.toLowerCase()] ?? 3;
  const alias = node.kind ? TYPE_LOD[node.kind] : node.role ? TYPE_LOD[node.role] : undefined;
  if (alias != null) return Math.min(alias, own);
  return own;
}

export function colorForNode(node: WeavexNode, theme: ThemeMode): string {
  const g = groupForNode(node);
  return GROUP_COLORS[g]?.[theme] ?? (theme === 'dark' ? '#60a5fa' : '#2563eb');
}

export function colorForGroup(group: string, theme: ThemeMode): string {
  return GROUP_COLORS[group]?.[theme] ?? (theme === 'dark' ? '#60a5fa' : '#2563eb');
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
  else if (t === 'application') base = 7.5;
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

  if (l === 'fetches' || l === 'submits_to' || l === 'requests' || l === 'invokes_action' || l === 'calls_service' || l === 'imports_from') {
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
  if (l === 'tests' || l === 'mocks' || l === 'patches' || l === 'substitutes' || l === 'uses_fixture') {
    return theme === 'dark' ? (dense ? '#263616' : '#405d22') : (dense ? '#d4e8b4' : '#65a30d');
  }
  if (l === 'invokes_llm' || l === 'generates_embedding') {
    return theme === 'dark' ? (dense ? '#3b2a63' : '#6d4fc4') : (dense ? '#ddd0fb' : '#7c3aed');
  }
  if (l === 'contains' || l === 'belongs_to') {
    return theme === 'dark' ? '#131a26' : '#e2e8f0';
  }
  return theme === 'dark' ? (dense ? '#1c2638' : '#2c3b55') : (dense ? '#cbd5e1' : '#94a3b8');
}

// ---------------------------------------------------------------------------
// Colour maths
// ---------------------------------------------------------------------------

export function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const v = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
  const n = parseInt(v.slice(0, 6), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgba(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`;
}

/** Stable deterministic hash in [0, 1). Never derived from display names. */
export function hash01(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 100000) / 100000;
}

/** Second independent hash channel (different seed) used for tie-breaks. */
export function hash01b(str: string): number {
  let h = 0x811c9dc5 ^ 0x5bd1e995;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 2246822519);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 15), 3266489917);
  h ^= h >>> 16;
  return ((h >>> 0) % 100000) / 100000;
}

/** OKLCH → sRGB (0..255 per channel, unclamped report of gamut). */
export function oklchToLinearRgb(L: number, C: number, hDeg: number): [number, number, number] {
  const h = (hDeg * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}

const gamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

/** Perceptually uniform colour: equal lightness across hues so no single service dominates. */
export function oklchHex(L: number, C: number, hDeg: number): string {
  let c = Math.max(0, C);
  let lin = oklchToLinearRgb(L, c, hDeg);
  // Reduce chroma until the colour is inside the sRGB gamut (hues such as yellow have little headroom).
  for (let i = 0; i < 24 && (Math.min(...lin) < 0 || Math.max(...lin) > 1); i++) {
    c *= 0.82;
    lin = oklchToLinearRgb(L, c, hDeg);
  }
  const [r, g, b] = lin.map(v => Math.round(Math.max(0, Math.min(1, gamma(v))) * 255));
  return '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------
// Service palette: derived only from stable service IDs
// ---------------------------------------------------------------------------

/** Hue of the first service on the circle (teal-blue). Design constant, not tied to any name. */
const HUE_ORIGIN = 0.575;

/**
 * Assign hues to service IDs by farthest-point insertion on the colour circle.
 *  - deterministic: the same ID set always yields the same hues (independent of load order);
 *  - maximally distinct for the number of services present;
 *  - stable under growth: IDs are processed in sorted order, and a caller that already has an
 *    assignment can pass it as `keep` so live updates never recolour an existing service.
 */
export function assignServiceHues(ids: string[], keep?: Map<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  const taken: number[] = [];
  if (keep) {
    for (const [id, hue] of keep) {
      if (ids.includes(id)) { out.set(id, hue); taken.push(((hue % 1) + 1) % 1); }
    }
  }
  const sorted = [...new Set(ids)].sort();
  if (taken.length === 0 && sorted.length > 0) {
    out.set(sorted[0], HUE_ORIGIN);
    taken.push(HUE_ORIGIN);
    sorted.shift();
  }
  for (const id of sorted) {
    if (out.has(id)) continue;
    taken.sort((a, b) => a - b);
    // Find the largest circular gap(s); the candidate sits at its midpoint.
    let bestSize = -1;
    const gaps: number[] = [];
    for (let i = 0; i < taken.length; i++) {
      const a = taken[i];
      const b = i + 1 < taken.length ? taken[i + 1] : taken[0] + 1;
      const size = b - a;
      if (size > bestSize + 1e-9) { bestSize = size; gaps.length = 0; gaps.push((a + b) / 2); }
      else if (Math.abs(size - bestSize) <= 1e-9) gaps.push((a + b) / 2);
    }
    const hue = gaps.length === 1 ? gaps[0] : gaps[Math.floor(hash01b(id) * gaps.length) % gaps.length];
    const norm = ((hue % 1) + 1) % 1;
    out.set(id, norm);
    taken.push(norm);
  }
  return out;
}

export interface ServiceColors {
  /** Fully saturated accent for swatches, node fills/rings and text on the opposite theme background. */
  accent: string;
  /** Translucent region glow colour. */
  glow: string;
  /** Glow alpha multipliers per theme. */
  glowAlpha: number;
}

/** Service colours for a hue in [0,1). Lightness is tuned per theme so both read as "faint and soft". */
export function serviceColors(hue01: number, theme: ThemeMode): ServiceColors {
  const h = ((hue01 % 1) + 1) % 1 * 360;
  if (theme === 'dark') {
    const accent = oklchHex(0.76, 0.115, h);
    return { accent, glow: accent, glowAlpha: 1 };
  }
  const accent = oklchHex(0.58, 0.15, h);
  return { accent, glow: accent, glowAlpha: 1 };
}

// ---------------------------------------------------------------------------
// Execution context (CONTRACT §3)
// ---------------------------------------------------------------------------

export type ContextGroup = 'production' | 'test' | 'support';

export const CONTEXT_META: Record<string, { label: string; group: ContextGroup }> = {
  production: { label: 'Production', group: 'production' },
  test: { label: 'Test', group: 'test' },
  fixture: { label: 'Fixture', group: 'test' },
  mock: { label: 'Mock', group: 'test' },
  script: { label: 'Script', group: 'support' },
  build: { label: 'Build', group: 'support' },
  migration: { label: 'Migration', group: 'support' },
  ci: { label: 'CI', group: 'support' },
  config: { label: 'Config', group: 'support' },
  docs: { label: 'Docs', group: 'support' },
};

export function contextCategory(raw: string | null | undefined): string {
  const c = String(raw ?? '').toLowerCase();
  return CONTEXT_META[c] ? c : 'production';
}

export function contextGroupOf(category: string): ContextGroup {
  return CONTEXT_META[contextCategory(category)].group;
}

/** Colours for non-production impact: cool and desaturated so production impact (warm) dominates. */
export function impactStyle(kind: 'selected' | 'direct' | 'near' | 'far' | 'test' | 'support', theme: ThemeMode): { color: string; ring: string } {
  const dark = theme === 'dark';
  switch (kind) {
    case 'selected': return { color: '#ef4444', ring: dark ? '#fecaca' : '#7f1d1d' };
    case 'direct': return { color: '#f97316', ring: dark ? '#ffedd5' : '#7c2d12' };
    case 'near': return { color: '#f59e0b', ring: dark ? '#fef3c7' : '#78350f' };
    case 'far': return { color: '#eab308', ring: dark ? '#fef9c3' : '#713f12' };
    case 'test': return { color: dark ? '#8b7cf6' : '#6d5bd0', ring: dark ? '#ede9fe' : '#3b2a7a' };
    case 'support': return { color: dark ? '#7c93b8' : '#5b6f93', ring: dark ? '#e2e8f0' : '#334155' };
  }
}
