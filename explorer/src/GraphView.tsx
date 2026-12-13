import { useEffect, useMemo, useRef } from 'react';
import type {
  ChangeReport,
  ColorMode,
  DiffResponse,
  ImpactResult,
  LodLevel,
  WeavexEdge,
  WeavexNode,
  ThemeMode,
} from './types';
import {
  GROUP_COLORS,
  SHAPE_INDEX,
  contextGroupOf,
  edgeColor,
  impactStyle,
  oklchHex,
  serviceColors,
} from './palette';
import {
  EDGE_FLAG_AGGREGATE,
  EDGE_FLAG_STRUCTURAL,
  NODE_FLAG_ANCHOR,
  NODE_FLAG_HUB,
  NODE_FLAG_NON_PRODUCTION,
  NODE_FLAG_SELECTED,
  NODE_FLAG_SHARED,
  type ImpactHit,
  type MembersResponse,
  type PairEdgesResponse,
  type RegionView,
  type ServiceDetailResponse,
  type ServiceInfo,
  type SharedResourcesResponse,
  type ViewResult,
  type WorkerResponse,
} from './protocol';
import { PACKAGES_REGION, SHARED_REGION, STRUCTURE_REGION } from './services';

export interface GraphStatsPayload {
  visibleNodes: number;
  visibleEdges: number;
  representedNodes: number;
  representedEdges: number;
  rawNodes: number;
  rawEdges: number;
  layoutMs: number;
  viewMs: number;
  seq: number;
}

export interface ExplorerWorkerApi {
  fit: () => void;
  zoomIn: () => void;
  zoomOut: () => void;
  focusNode: (id: string) => void;
  fitPath: (ids: string[]) => void;
  focusRegion: (regionId: string) => void;
  resetPositions: () => void;
  requestMembers: (source: string, target: string, limit?: number) => Promise<MembersResponse>;
  requestServiceDetail: (service: string) => Promise<ServiceDetailResponse>;
  requestSharedResources: (service: string | null, limit?: number) => Promise<SharedResourcesResponse>;
  requestPairEdges: (a: string, b: string, limit?: number) => Promise<PairEdgesResponse>;
}

interface GraphViewProps {
  nodes: WeavexNode[];
  edges: WeavexEdge[];
  deltaSignal: number; // increments when GraphDeltaPayload updated nodes/edges incrementally
  lastDelta: {
    addedNodes: WeavexNode[];
    updatedNodes: WeavexNode[];
    removedNodeIds: string[];
    addedEdges: WeavexEdge[];
    removedEdges: Array<{ source: string; target: string; label: string }>;
  } | null;
  theme: ThemeMode;
  lod: LodLevel;
  colorMode: ColorMode;
  enabledGroups: Set<string>;
  enabledEdgeLabels: Set<string> | null;
  selectedId: string | null;
  selectedEdge: { source: string; target: string } | null;
  focusMode: boolean;
  isolatedService: string | null;
  collapsedServices: string[];
  hiddenServices: string[];
  impactResults: ImpactResult[] | null;
  diff: DiffResponse | null;
  changeReport?: ChangeReport | null;
  highlightIds: string[];
  highlightPath: string[];
  expandedClusters: string[];
  onSelectNode: (id: string | null) => void;
  onSelectEdge: (edge: { source: string; target: string; count: number; labels: string[] } | null) => void;
  onExpandCluster: (clusterId: string) => void;
  onServicesUpdate?: (services: ServiceInfo[], regions: RegionView[]) => void;
  onViewStats?: (stats: GraphStatsPayload) => void;
  onReady?: (api: ExplorerWorkerApi) => void;
}

// --- Color Utilities ----------------------------------------------------------------------------

function hexToRgb01(hex: string): [number, number, number] {
  const h = hex.startsWith('#') ? hex.slice(1) : hex;
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = parseInt(full.slice(0, 6), 16);
  if (Number.isNaN(n)) return [0.38, 0.65, 0.98];
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function rgbArrayFromHex(hex: string): [number, number, number] {
  const [r, g, b] = hexToRgb01(hex);
  return [r, g, b];
}

const SHARED_NODE_COLOR: Record<ThemeMode, string> = {
  dark: '#2dd4bf',
  light: '#0d9488',
};

const IMPACT_SURFACE_COLORS: Record<ThemeMode, Record<number, string>> = {
  dark: {
    0: '#38bdf8', // service-internal
    1: '#34d399', // touches shared resource
    2: '#f472b6', // cross-service caller/callee
    3: '#fb923c', // both shared + cross-service
    4: '#a78bfa', // test / fixture / mock
    5: '#94a3b8', // script / build / config
    6: '#64748b', // structure / docs
  },
  light: {
    0: '#0284c7',
    1: '#059669',
    2: '#db2777',
    3: '#ea580c',
    4: '#7c3aed',
    5: '#64748b',
    6: '#94a3b8',
  },
};

function subsystemColor(sectionIdx: number, theme: ThemeMode): string {
  const hue = ((sectionIdx * 137.508) % 360 + 360) % 360;
  return theme === 'dark' ? oklchHex(0.75, 0.13, hue) : oklchHex(0.55, 0.16, hue);
}

// --- WebGL2 Shaders -----------------------------------------------------------------------------

const EDGE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_quad; // (x in [0,1] along segment, y in [-1,1] normal)
layout(location = 1) in vec2 a_p0;
layout(location = 2) in vec2 a_p1;
layout(location = 3) in vec4 a_color;
layout(location = 4) in float a_widthPx;

uniform vec2 u_resolution;
uniform vec2 u_cam;
uniform float u_scale;

out vec4 v_color;
out float v_edgeDist;

void main() {
  vec2 s0 = (a_p0 - u_cam) * u_scale + u_resolution * 0.5;
  vec2 s1 = (a_p1 - u_cam) * u_scale + u_resolution * 0.5;
  vec2 delta = s1 - s0;
  float len = length(delta);
  vec2 dir = len > 0.001 ? delta / len : vec2(1.0, 0.0);
  vec2 norm = vec2(-dir.y, dir.x);
  float halfW = max(0.75, a_widthPx) * 0.5 + 0.75; // +0.75px AA feather
  vec2 screenPos = s0 + dir * (a_quad.x * len) + norm * (a_quad.y * halfW);
  vec2 ndc = (screenPos / u_resolution) * 2.0 - 1.0;
  gl_Position = vec4(ndc.x, -ndc.y, 0.0, 1.0);
  v_color = a_color;
  v_edgeDist = a_quad.y;
}`;

const EDGE_FS = `#version 300 es
precision mediump float;
in vec4 v_color;
in float v_edgeDist;
out vec4 outColor;
void main() {
  float alpha = 1.0 - smoothstep(0.55, 1.0, abs(v_edgeDist));
  outColor = vec4(v_color.rgb, v_color.a * alpha);
}`;

// Keep pointer picking and the vertex shader on the same screen-space scale.
function radiusScale(scale: number) {
  return Math.pow(Math.max(0.25, Math.min(4, scale)), 0.38);
}

const NODE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_corner; // [-1..1]
layout(location = 1) in vec2 a_pos;
layout(location = 2) in vec2 a_size; // base radius and highlight multiplier
uniform vec3 u_radius; // zoom factor, minimum and maximum CSS pixels
layout(location = 3) in vec4 a_color;
layout(location = 4) in float a_shape;
layout(location = 5) in float a_ring; // 0 none, 1 hub/shared, 2 highlighted, 3 selected

uniform vec2 u_resolution;
uniform vec2 u_cam;
uniform float u_scale;

out vec2 v_uv;
out vec4 v_color;
out float v_shape;
out float v_ring;
out float v_pxRadius;

void main() {
  vec2 screenCenter = (a_pos - u_cam) * u_scale + u_resolution * 0.5;
  float radius = clamp(a_size.x * u_radius.x, u_radius.y, u_radius.z) * a_size.y;
  float pad = a_ring > 0.5 ? max(4.0, radius * 0.4 + 2.0) : 2.0;
  float extent = radius + pad;
  vec2 screenPos = screenCenter + a_corner * extent;
  vec2 ndc = (screenPos / u_resolution) * 2.0 - 1.0;
  gl_Position = vec4(ndc.x, -ndc.y, 0.0, 1.0);
  v_uv = a_corner * (extent / max(1.0, radius));
  v_color = a_color;
  v_shape = a_shape;
  v_ring = a_ring;
  v_pxRadius = radius;
}`;

const NODE_FS = `#version 300 es
precision mediump float;
in vec2 v_uv;
in vec4 v_color;
in float v_shape;
in float v_ring;
in float v_pxRadius;
out vec4 outColor;

// SDF shapes in normalized space (radius ~ 1.0)
float sdPolygon(vec2 p, float sides, float r) {
  float a = atan(p.x, p.y) + 3.14159265;
  float seg = 6.2831853 / sides;
  float d = cos(floor(0.5 + a / seg) * seg - a) * length(p);
  return d - r;
}

float sdNode(vec2 p, int shape) {
  if (shape == 1) { // square
    vec2 d = abs(p) - vec2(0.84);
    return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
  }
  if (shape == 2) { // diamond
    return (abs(p.x) + abs(p.y)) * 0.7071 - 0.76;
  }
  if (shape == 3) { // hexagon
    return sdPolygon(p, 6.0, 0.88);
  }
  if (shape == 4) { // triangle
    return sdPolygon(vec2(p.x, p.y + 0.12), 3.0, 0.65);
  }
  if (shape == 5) { // pentagon
    return sdPolygon(p, 5.0, 0.88);
  }
  if (shape == 6) { // ring
    return abs(length(p) - 0.74) - 0.24;
  }
  if (shape == 7) { // wedge / rounded pill
    vec2 d = abs(p) - vec2(0.95, 0.56);
    return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
  }
  if (shape == 8) { // octagon
    return sdPolygon(p, 8.0, 0.90);
  }
  return length(p) - 0.92; // circle
}

void main() {
  int shp = int(v_shape + 0.5);
  float d = sdNode(v_uv, shp);
  float aa = max(0.06, 1.5 / max(2.0, v_pxRadius));
  float fillAlpha = 1.0 - smoothstep(-aa, aa, d);

  if (v_ring > 0.5) {
    float ringDist = abs(length(v_uv) - 1.24) - (v_ring > 2.5 ? 0.16 : 0.10);
    float ringAlpha = (1.0 - smoothstep(-aa, aa, ringDist)) * (v_ring > 2.5 ? 0.95 : 0.68);
    vec3 ringCol = v_ring > 2.5 ? vec3(1.0, 0.98, 0.92) : mix(v_color.rgb, vec3(1.0), 0.45);
    vec3 col = mix(ringCol, v_color.rgb, fillAlpha);
    float outA = max(fillAlpha * v_color.a, ringAlpha);
    if (outA < 0.01) discard;
    outColor = vec4(col, outA);
    return;
  }

  float a = fillAlpha * v_color.a;
  if (a < 0.01) discard;
  outColor = vec4(v_color.rgb, a);
}`;

function compileProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram | null {
  const compile = (type: number, src: string) => {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      console.error('Shader error:', gl.getShaderInfoLog(sh));
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  };
  const vs = compile(gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) return null;
  const prog = gl.createProgram()!;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    console.error('Program link error:', gl.getProgramInfoLog(prog));
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

// --- Component ----------------------------------------------------------------------------------

export default function GraphView(props: GraphViewProps) {
  const {
    nodes,
    edges,
    deltaSignal,
    lastDelta,
    theme,
    lod,
    colorMode,
    enabledGroups,
    enabledEdgeLabels,
    selectedId,
    selectedEdge,
    focusMode,
    isolatedService,
    collapsedServices,
    hiddenServices,
    impactResults,
    diff,
    highlightIds,
    highlightPath,
    expandedClusters,
    onSelectNode,
    onSelectEdge,
    onExpandCluster,
    onServicesUpdate,
    onViewStats,
    onReady,
  } = props;

  const stageRef = useRef<HTMLDivElement>(null);
  const zoneCanvasRef = useRef<HTMLCanvasElement>(null);
  const glCanvasRef = useRef<HTMLCanvasElement>(null);
  const labelCanvasRef = useRef<HTMLCanvasElement>(null);

  const workerRef = useRef<Worker | null>(null);
  const viewRef = useRef<ViewResult | null>(null);
  const viewSeqRef = useRef(0);
  const completedSeqRef = useRef(0);
  const uploadedSeqRef = useRef(0);
  const renderedSeqRef = useRef(0);
  const querySeqRef = useRef(1);
  const pendingQueriesRef = useRef(new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>());

  // Persistent node drag position overrides in world coordinates
  const dragOverridesRef = useRef(new Map<string, { x: number; y: number }>());

  // Camera state (never triggers React renders on pan/zoom!)
  const camRef = useRef({ x: 0, y: 0, scale: 1, initialized: false });
  const hoveredIdxRef = useRef<number>(-1);
  const hoveredEdgeIdxRef = useRef<number>(-1);

  // Derived O(1) lookup structures for styling
  const impactMap = useMemo(() => {
    const m = new Map<string, ImpactResult>();
    if (impactResults) for (const r of impactResults) m.set(r.id, r);
    return m;
  }, [impactResults]);

  const diffSets = useMemo(() => {
    if (!diff) return null;
    return {
      added: new Set(diff.addedNodes.map((n) => n.id)),
      changed: new Set(diff.changedNodes.map((c) => c.id)),
    };
  }, [diff]);

  const radarSets = useMemo(() => {
    const rep = props.changeReport;
    if (!rep) return null;
    const added = new Set(rep.graphDiff?.addedNodeIds ?? []);
    const modified = new Set(rep.graphDiff?.modifiedNodeIds ?? []);
    const breaking = new Set<string>();
    const affected = new Set<string>();
    for (const f of rep.findings ?? []) {
      const isHigh = f.severity === 'CRITICAL' || f.severity === 'HIGH';
      for (const nid of f.nodeIds ?? []) {
        if (isHigh) breaking.add(nid);
        else if (f.severity === 'MEDIUM') affected.add(nid);
      }
      for (const c of f.affectedConsumers ?? []) {
        if (!c?.nodeId) continue;
        if (isHigh || (c.staleFields && c.staleFields.length > 0)) breaking.add(c.nodeId);
        else affected.add(c.nodeId);
      }
    }
    for (const cd of rep.contractDiffs ?? []) {
      if (!cd.breaking) continue;
      if (cd.endpointId) breaking.add(cd.endpointId);
      for (const c of cd.consumers ?? []) {
        if (c.consumerId && !c.safe) breaking.add(c.consumerId);
      }
    }
    for (const an of rep.affectedNodes ?? []) {
      if (!breaking.has(an.id)) affected.add(an.id);
    }
    const removedNodes = rep.graphDiff?.removedNodes ?? [];
    if (!added.size && !modified.size && !breaking.size && !affected.size && !removedNodes.length) {
      return null;
    }
    return { added, modified, breaking, affected, removedNodes };
  }, [props.changeReport]);

  const lastKnownPosRef = useRef<Map<string, { x: number; y: number }>>(new Map());

  const highlightSet = useMemo(() => new Set(highlightIds), [highlightIds]);

  const pathEdgeSet = useMemo(() => {
    const s = new Set<string>();
    for (let i = 0; i < highlightPath.length - 1; i++) {
      s.add(`${highlightPath[i]}\0${highlightPath[i + 1]}`);
      s.add(`${highlightPath[i + 1]}\0${highlightPath[i]}`);
    }
    return s;
  }, [highlightPath]);

  const stateRef = useRef({
    theme,
    lod,
    colorMode,
    enabledGroups,
    enabledEdgeLabels,
    selectedId,
    selectedEdge,
    focusMode,
    impactMap,
    diffSets,
    radarSets,
    highlightSet,
    pathEdgeSet,
    hasImpact: Boolean(impactResults),
  });
  stateRef.current = {
    theme,
    lod,
    colorMode,
    enabledGroups,
    enabledEdgeLabels,
    selectedId,
    selectedEdge,
    focusMode,
    impactMap,
    diffSets,
    radarSets,
    highlightSet,
    pathEdgeSet,
    hasImpact: Boolean(impactResults),
  };

  // Callbacks stored in refs to avoid reinitializing WebGL context
  const callbacksRef = useRef({ onSelectNode, onSelectEdge, onExpandCluster, onServicesUpdate, onViewStats });
  callbacksRef.current = { onSelectNode, onSelectEdge, onExpandCluster, onServicesUpdate, onViewStats };

  // GPU + picking state refs
  const glStateRef = useRef<{
    gl: WebGL2RenderingContext;
    software: boolean;
    nodeProg: WebGLProgram;
    edgeProg: WebGLProgram;
    nodeVao: WebGLVertexArrayObject;
    edgeVao: WebGLVertexArrayObject;
    nodePosBuf: WebGLBuffer;
    nodeRadiusBuf: WebGLBuffer;
    nodeColorBuf: WebGLBuffer;
    nodeShapeBuf: WebGLBuffer;
    nodeRingBuf: WebGLBuffer;
    edgeP0Buf: WebGLBuffer;
    edgeP1Buf: WebGLBuffer;
    edgeColorBuf: WebGLBuffer;
    edgeWidthBuf: WebGLBuffer;
  } | null>(null);

  // CPU arrays mirroring current rendered buffer
  const renderDataRef = useRef<{
    nodeCount: number;
    edgeCount: number;
    nodeSizes: Float32Array;
    minPxRadius: number;
    maxPxRadius: number;
    maxPickRadius: number;
    nodeVisible: Uint8Array;
    neighborMask: Uint8Array;
    pickGrid: Map<number, number[]>;
    pickCell: number;
    nodeIndexById: Map<string, number>;
    nodePositions: Float32Array;
    strokeColors: string[] | null;
    edgeColors: Float32Array;
    edgeWidths: Float32Array;
    edgeVisible: Uint8Array;
  } | null>(null);

  const rafPendingRef = useRef<number | null>(null);
  const paintNeededRef = useRef(true);

  const publishBenchmarkTelemetry = (frameMs = 0) => {
    const view = viewRef.current;
    const rd = renderDataRef.current;
    (window as any).__weavexBenchmark = {
      requestedGeneration: viewSeqRef.current,
      completedGeneration: completedSeqRef.current,
      uploadedGeneration: uploadedSeqRef.current,
      renderedGeneration: renderedSeqRef.current,
      activeLod: stateRef.current.lod,
      colorMode: stateRef.current.colorMode,
      sourceNodeCount: view?.stats.rawNodes ?? 0,
      sourceEdgeCount: view?.stats.rawEdges ?? 0,
      representedNodeCount: view ? view.nodes.count : 0,
      representedEdgeCount: view?.stats.drawnEdges ?? 0,
      renderedNodeCount: rd?.nodeCount ?? 0,
      renderedEdgeCount: rd?.edgeCount ?? 0,
      regionCount: view?.regions.length ?? 0,
      workerViewMs: view?.stats.viewMs ?? 0,
      workerLayoutMs: view?.stats.layoutMs ?? 0,
      lastFrameMs: frameMs,
      camera: { x: camRef.current.x, y: camRef.current.y, scale: camRef.current.scale },
    };
  };

  // --- Attribute Baking (only runs when view, selection, hover, filter, theme, or colorMode changes) ---
  const rebuildGpuAttributes = () => {
    const view = viewRef.current;
    const glState = glStateRef.current;
    if (!view || !glState) return;

    const st = stateRef.current;
    const { gl } = glState;
    const V = view.nodes.count;
    const E = view.edges.count;

    // Preserve dragged coordinates seamlessly
    const pos = view.nodes.positions;
    const nodeIndexById = new Map<string, number>();
    for (let i = 0; i < V; i++) {
      const id = view.nodes.ids[i];
      nodeIndexById.set(id, i);
      const ov = dragOverridesRef.current.get(id);
      if (ov) {
        pos[i * 2] = ov.x;
        pos[i * 2 + 1] = ov.y;
      }
      if (Number.isFinite(pos[i * 2]) && Number.isFinite(pos[i * 2 + 1])) {
        lastKnownPosRef.current.set(id, { x: pos[i * 2], y: pos[i * 2 + 1] });
      }
    }

    const activeId = st.selectedId ?? (hoveredIdxRef.current >= 0 && hoveredIdxRef.current < V ? view.nodes.ids[hoveredIdxRef.current] : null);
    const activeIdx = activeId ? (nodeIndexById.get(activeId) ?? -1) : -1;
    const neighborMask = new Uint8Array(V);
    if (activeIdx >= 0) {
      neighborMask[activeIdx] = 2;
      for (let i = 0; i < E; i++) {
        const s = view.edges.source[i];
        const t = view.edges.target[i];
        if (s === activeIdx) neighborMask[t] = 1;
        else if (t === activeIdx) neighborMask[s] = 1;
      }
    }

    const nodeVisible = new Uint8Array(V);
    const nodeSizes = new Float32Array(V * 2);
    let maxPickRadius = 0;
    const nodeColors = new Float32Array(V * 4);
    const nodeShapes = new Float32Array(V);
    const nodeRings = new Float32Array(V);

    const minPxRadius = st.lod === 'all' ? 3.0 : V > 2000 ? 3.4 : 4.2;
    const maxPxRadius = st.lod === 'overview' ? 24 : 18;

    for (let i = 0; i < V; i++) {
      const id = view.nodes.ids[i];
      const grp = view.groups[view.nodes.group[i]] ?? 'structure';
      const typeName = view.types[view.nodes.type[i]] ?? 'file';
      const regIdx = view.nodes.region[i];
      const reg = regIdx >= 0 ? view.regions[regIdx] : null;
      const flags = view.nodes.flags[i];
      const isHub = (flags & NODE_FLAG_HUB) !== 0;
      const isAnchor = (flags & NODE_FLAG_ANCHOR) !== 0;
      const isShared = (flags & NODE_FLAG_SHARED) !== 0;
      const members = view.nodes.members[i];
      const deg = view.nodes.degree[i];

      let hidden = !st.enabledGroups.has(grp);
      if (st.focusMode && activeIdx >= 0 && neighborMask[i] === 0) hidden = true;
      nodeVisible[i] = hidden ? 0 : 1;

      // Crisp zoom-responsive screen radius (ensuring no node becomes invisible while preventing giant blobs)
      let baseW = 4.0;
      if (isHub) baseW = 7.5 + Math.min(9, Math.sqrt(Math.max(1, members)) * 0.45);
      else if (typeName === 'application' || typeName === 'service') baseW = 9.5;
      else if (typeName === 'database' || typeName === 'cache' || typeName === 'queue' || typeName === 'external_api' || typeName === 'ai_model') baseW = 7.0;
      else if (typeName === 'route' || typeName === 'endpoint' || typeName === 'table' || typeName === 'collection' || typeName === 'page') baseW = 5.0;
      else if (typeName === 'file' || typeName === 'component' || typeName === 'controller' || typeName === 'router') baseW = 4.4;
      else baseW = 3.2;
      baseW += Math.min(3.5, Math.sqrt(deg) * 0.35);

      nodeSizes[i * 2] = baseW * (V <= 900 ? 1.18 : 1);
      nodeSizes[i * 2 + 1] = 1;

      nodeShapes[i] = isHub ? SHAPE_INDEX.hexagon : (SHAPE_INDEX[typeName === 'application' || typeName === 'service' ? 'hexagon' : (GROUP_COLORS[grp] ? (grp === 'frontend' ? 'diamond' : grp === 'backend' ? 'hexagon' : grp === 'data' ? 'octagon' : grp === 'async' ? 'triangle' : grp === 'infra' ? 'pentagon' : grp === 'testing' ? 'ring' : grp === 'structure' ? 'square' : 'circle') : 'circle')] ?? 0);

      // Node fill color from active ColorMode + active overlays
      let hex = GROUP_COLORS[grp]?.[st.theme] ?? '#60a5fa';
      if (st.colorMode === 'service') {
        if (isShared || reg?.id === SHARED_REGION) {
          hex = SHARED_NODE_COLOR[st.theme];
        } else if (reg && reg.hue >= 0) {
          hex = serviceColors(reg.hue, st.theme).accent;
        }
      } else if (st.colorMode === 'subsystem') {
        hex = subsystemColor(view.nodes.section[i] >= 0 ? view.nodes.section[i] : regIdx, st.theme);
      } else if (st.colorMode === 'impact') {
        hex = IMPACT_SURFACE_COLORS[st.theme][view.nodes.impactClass[i]] ?? hex;
      }

      let alpha = 0.96;
      let ring = isShared || isHub || isAnchor ? 1 : 0;

      if (st.diffSets) {
        if (st.diffSets.added.has(id)) {
          hex = '#10b981'; ring = 2; nodeSizes[i * 2 + 1] *= 1.28;
        } else if (st.diffSets.changed.has(id)) {
          hex = '#f59e0b'; ring = 2; nodeSizes[i * 2 + 1] *= 1.18;
        } else {
          hex = st.theme === 'dark' ? '#1e293b' : '#cbd5e1'; alpha = 0.35; ring = 0;
        }
      } else if (st.highlightSet.size > 0) {
        if (st.highlightSet.has(id)) {
          hex = st.radarSets?.breaking.has(id) ? '#ef4444' : '#38bdf8';
          ring = 3;
          nodeSizes[i * 2 + 1] *= 1.32;
        } else if (st.radarSets?.breaking.has(id)) {
          hex = '#ef4444'; ring = 2; alpha = 0.6;
        } else {
          alpha = 0.25;
        }
      } else if (st.hasImpact && st.selectedId) {
        const hops = view.nodes.impactHops[i];
        if (id === st.selectedId) {
          hex = impactStyle('selected', st.theme).color; ring = 3; nodeSizes[i * 2 + 1] *= 1.45;
        } else if (hops < 255) {
          const cat = view.nodes.impactCategory[i];
          const tier = cat === 1 ? 'test' : cat === 2 ? 'support' : hops <= 1 ? 'direct' : hops <= 2 ? 'near' : 'far';
          hex = impactStyle(tier, st.theme).color;
          ring = 2;
          nodeSizes[i * 2 + 1] *= 1.22;
        } else {
          hex = st.theme === 'dark' ? '#1e293b' : '#cbd5e1';
          alpha = 0.22;
          ring = 0;
        }
      } else if (activeIdx >= 0) {
        if (i === activeIdx) {
          ring = 3; nodeSizes[i * 2 + 1] *= 1.35;
        } else if (neighborMask[i] > 0) {
          ring = 2; nodeSizes[i * 2 + 1] *= 1.12;
        } else {
          alpha = 0.22;
          ring = 0;
        }
      } else if (st.radarSets) {
        if (st.radarSets.breaking.has(id)) {
          hex = '#ef4444'; ring = 3; nodeSizes[i * 2 + 1] *= 1.32;
        } else if (st.radarSets.added.has(id)) {
          hex = '#10b981'; ring = 2; nodeSizes[i * 2 + 1] *= 1.24;
        } else if (st.radarSets.modified.has(id)) {
          hex = '#f59e0b'; ring = 2; nodeSizes[i * 2 + 1] *= 1.22;
        } else if (st.radarSets.affected.has(id)) {
          hex = '#fb923c'; ring = 2; nodeSizes[i * 2 + 1] *= 1.16;
        }
      }

      if ((flags & NODE_FLAG_NON_PRODUCTION) !== 0 && !st.hasImpact && activeIdx < 0) {
        alpha *= 0.72;
      }

      const [r, g, b] = rgbArrayFromHex(hex);
      nodeColors[i * 4] = r;
      nodeColors[i * 4 + 1] = g;
      nodeColors[i * 4 + 2] = b;
      nodeColors[i * 4 + 3] = hidden ? 0 : alpha;
      nodeRings[i] = hidden ? 0 : ring;
      if (!hidden) maxPickRadius = Math.max(maxPickRadius, maxPxRadius * nodeSizes[i * 2 + 1]);
    }

    // Build edge attributes
    const edgeP0 = new Float32Array(E * 2);
    const edgeP1 = new Float32Array(E * 2);
    const edgeColors = new Float32Array(E * 4);
    const strokeColors = glState.software && E > 1000 ? new Array<string>(E) : null;
    const edgeWidths = new Float32Array(E);
    const edgeVisible = new Uint8Array(E);

    const hoveredEdge = hoveredEdgeIdxRef.current;
    const selEdge = st.selectedEdge;

    for (let i = 0; i < E; i++) {
      const s = view.edges.source[i];
      const t = view.edges.target[i];
      edgeP0[i * 2] = pos[s * 2];
      edgeP0[i * 2 + 1] = pos[s * 2 + 1];
      edgeP1[i * 2] = pos[t * 2];
      edgeP1[i * 2 + 1] = pos[t * 2 + 1];

      let visible = nodeVisible[s] === 1 && nodeVisible[t] === 1;
      if (visible && st.enabledEdgeLabels) {
        const ptr0 = view.edges.labelPtr[i];
        const ptr1 = view.edges.labelPtr[i + 1];
        let anyMatch = false;
        for (let k = ptr0; k < ptr1; k++) {
          if (st.enabledEdgeLabels.has(view.labels[view.edges.labelIndex[k]])) {
            anyMatch = true;
            break;
          }
        }
        if (!anyMatch) visible = false;
      }

      edgeVisible[i] = visible ? 1 : 0;
      const primaryLbl = view.labels[view.edges.primary[i]] ?? 'calls';
      const cnt = view.edges.total[i];
      const eFlags = view.edges.flags[i];
      const isAgg = (eFlags & EDGE_FLAG_AGGREGATE) !== 0;
      const isStruct = (eFlags & EDGE_FLAG_STRUCTURAL) !== 0;

      let hex = edgeColor(primaryLbl, st.theme, E);
      let width = isAgg ? Math.min(3.2, 1.1 + Math.log2(cnt + 1) * 0.42) : (isStruct ? 0.85 : 1.15);
      let alpha = E > 4000 ? (isStruct ? 0.28 : 0.48) : (isAgg ? 0.68 : isStruct ? 0.31 : 0.54);

      const sId = view.nodes.ids[s];
      const tId = view.nodes.ids[t];
      const isSelEdge = (selEdge && selEdge.source === sId && selEdge.target === tId) || i === hoveredEdge;

      if (isSelEdge) {
        hex = '#38bdf8'; width = Math.max(2.6, width * 1.6); alpha = 0.96;
      } else if (st.pathEdgeSet.size > 0 && st.pathEdgeSet.has(`${sId}\0${tId}`)) {
        hex = '#38bdf8'; width = 2.6; alpha = 0.96;
      } else if (st.hasImpact && st.selectedId) {
        if (view.edges.impact[i] > 0 || view.nodes.impactHops[s] < 255 && view.nodes.impactHops[t] < 255) {
          hex = '#f97316'; width = Math.max(1.8, width); alpha = 0.88;
        } else {
          alpha = E > 2500 ? 0.0 : 0.08;
        }
      } else if (activeIdx >= 0) {
        if (s === activeIdx || t === activeIdx) {
          hex = st.theme === 'dark' ? '#38bdf8' : '#0284c7';
          width = Math.max(1.8, width * 1.25);
          alpha = 0.92;
        } else {
          alpha = st.focusMode ? 0.0 : 0.12;
        }
      }

      if (!visible || alpha <= 0.005) {
        edgeVisible[i] = 0;
        alpha = 0;
      }

      const [r, g, b] = rgbArrayFromHex(hex);
      if (strokeColors) strokeColors[i] = hex;
      edgeColors[i * 4] = r;
      edgeColors[i * 4 + 1] = g;
      edgeColors[i * 4 + 2] = b;
      edgeColors[i * 4 + 3] = alpha;
      edgeWidths[i] = width;
    }

    // Spatial uniform grid for O(1) hover & click picking
    const pickCell = Math.max(24, (view.bounds.maxX - view.bounds.minX) / 80);
    const pickGrid = new Map<number, number[]>();
    for (let i = 0; i < V; i++) {
      if (!nodeVisible[i]) continue;
      const cx = Math.floor(pos[i * 2] / pickCell);
      const cy = Math.floor(pos[i * 2 + 1] / pickCell);
      const key = (cx + 32768) * 65536 + (cy + 32768);
      let list = pickGrid.get(key);
      if (!list) pickGrid.set(key, list = []);
      list.push(i);
    }

    // Upload buffers directly to WebGL2 (contiguous TypedArrays)
    const upload = (buf: WebGLBuffer, data: Float32Array) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
    };
    upload(glState.nodePosBuf, pos);
    upload(glState.nodeRadiusBuf, nodeSizes);
    upload(glState.nodeColorBuf, nodeColors);
    upload(glState.nodeShapeBuf, nodeShapes);
    upload(glState.nodeRingBuf, nodeRings);

    upload(glState.edgeP0Buf, edgeP0);
    upload(glState.edgeP1Buf, edgeP1);
    upload(glState.edgeColorBuf, edgeColors);
    upload(glState.edgeWidthBuf, edgeWidths);

    renderDataRef.current = {
      nodeCount: V,
      edgeCount: E,
      nodeSizes, minPxRadius, maxPxRadius, maxPickRadius,
      nodeVisible,
      neighborMask,
      pickGrid,
      pickCell,
      nodeIndexById,
      nodePositions: pos,
      strokeColors, edgeColors,
      edgeWidths,
      edgeVisible,
    };

    uploadedSeqRef.current = completedSeqRef.current;
    paintNeededRef.current = true;
    schedulePaint();
  };

  // --- Frame Painting (Zones -> WebGL2 Edges & Nodes -> Collision-Free Labels) ---
  const paintFrame = () => {
    rafPendingRef.current = null;
    const t0 = performance.now();
    const glState = glStateRef.current;
    const view = viewRef.current;
    const rd = renderDataRef.current;
    const stage = stageRef.current;
    if (!glState || !view || !rd || !stage) return;

    const rect = stage.getBoundingClientRect();
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cam = camRef.current;
    const st = stateRef.current;

    // 1. Paint soft, borderless organic service territory contours (Layer 1)
    let edgesPainted = false;
    const zoneCanvas = zoneCanvasRef.current;
    if (zoneCanvas) {
      if (zoneCanvas.width !== Math.floor(w * dpr) || zoneCanvas.height !== Math.floor(h * dpr)) {
        zoneCanvas.width = Math.floor(w * dpr);
        zoneCanvas.height = Math.floor(h * dpr);
      }
      const zctx = zoneCanvas.getContext('2d');
      if (zctx) {
        zctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        zctx.clearRect(0, 0, w, h);

        if (!st.focusMode) {
          zctx.save();
          zctx.translate(w * 0.5, h * 0.5);
          zctx.scale(cam.scale, cam.scale);
          zctx.translate(-cam.x, -cam.y);

          const isDark = st.theme === 'dark';
          for (const reg of view.regions) {
            if (reg.hidden || reg.visibleNodes === 0 || reg.kind === 'packages' || reg.kind === 'structure') continue;
            // Viewport cull at region level
            const sx0 = (reg.minX - cam.x) * cam.scale + w * 0.5;
            const sx1 = (reg.maxX - cam.x) * cam.scale + w * 0.5;
            const sy0 = (reg.minY - cam.y) * cam.scale + h * 0.5;
            const sy1 = (reg.maxY - cam.y) * cam.scale + h * 0.5;
            if (sx1 < 0 || sx0 > w || sy1 < 0 || sy0 > h) continue;

            const hueHex = reg.hue >= 0 ? serviceColors(reg.hue, st.theme).accent : (isDark ? '#64748b' : '#94a3b8');
            const [r, g, b] = hexToRgb01(hueHex).map((x) => Math.round(x * 255));
            const baseOpacity = reg.selected || reg.isolated ? (isDark ? 0.12 : 0.14) : (isDark ? 0.055 : 0.065);

            // DevAtlas-style soft washes make sparse overview hubs read as a service.
            // At finer levels retain the worker's actual subsystem contours.
            if (reg.kind === 'service' || st.lod === 'overview' || st.lod === 'architecture') {
              const tint = [r, g, b].join(',');
              zctx.save();
              zctx.translate((reg.minX + reg.maxX) / 2, (reg.minY + reg.maxY) / 2);
              zctx.scale(Math.max(1, (reg.maxX - reg.minX) / 2), Math.max(1, (reg.maxY - reg.minY) / 2));
              const glow = zctx.createRadialGradient(0, 0, 0.12, 0, 0, 1);
              glow.addColorStop(0, `rgba(${tint},${baseOpacity * 3})`);
              glow.addColorStop(0.52, `rgba(${tint},${baseOpacity * 1.6})`);
              glow.addColorStop(1, `rgba(${tint},0)`);
              zctx.fillStyle = glow;
              zctx.fillRect(-1, -1, 2, 2);
              zctx.restore();
              continue;
            }
            for (const lvl of reg.levels) {
              zctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${(baseOpacity * lvl.alpha).toFixed(4)})`;
              for (const loop of lvl.loops) {
                if (loop.length < 6) continue;
                zctx.beginPath();
                zctx.moveTo(reg.x + loop[0], reg.y + loop[1]);
                for (let k = 2; k < loop.length; k += 2) {
                  zctx.lineTo(reg.x + loop[k], reg.y + loop[k + 1]);
                }
                zctx.closePath();
                zctx.fill();
              }
            }
          }
          zctx.restore();
        }

        // Software WebGL is slow at rasterizing thousands of thin triangles.
        // Use DevAtlas-style culled Canvas strokes beneath the same GPU nodes.
        if (rd.strokeColors) {
          zctx.save();
          zctx.translate(w / 2, h / 2);
          zctx.scale(cam.scale, cam.scale);
          zctx.translate(-cam.x, -cam.y);
          const halfW = (w / 2 + 4) / cam.scale;
          const halfH = (h / 2 + 4) / cam.scale;
          for (let i = 0; i < rd.edgeCount; i++) {
            if (!rd.edgeVisible[i]) continue;
            const a = view.edges.source[i] * 2, b = view.edges.target[i] * 2;
            const x = rd.nodePositions[a], y = rd.nodePositions[a + 1];
            const tx = rd.nodePositions[b], ty = rd.nodePositions[b + 1];
            if (Math.max(x, tx) < cam.x - halfW || Math.min(x, tx) > cam.x + halfW ||
                Math.max(y, ty) < cam.y - halfH || Math.min(y, ty) > cam.y + halfH) continue;
            zctx.strokeStyle = rd.strokeColors[i];
            zctx.globalAlpha = rd.edgeColors[i * 4 + 3];
            zctx.lineWidth = rd.edgeWidths[i] / cam.scale;
            zctx.beginPath();
            zctx.moveTo(x, y);
            zctx.lineTo(tx, ty);
            zctx.stroke();
          }
          zctx.restore();
          edgesPainted = true;
        }
      }
    }

    // 2. Paint WebGL2 Edges & SDF Nodes cleanly in TWO instanced GPU draw calls (Layer 2 & 3)
    const { gl, nodeProg, edgeProg, nodeVao, edgeVao } = glState;
    const glCanvas = glCanvasRef.current!;
    const pxW = Math.floor(w * dpr);
    const pxH = Math.floor(h * dpr);
    if (glCanvas.width !== pxW || glCanvas.height !== pxH) {
      glCanvas.width = pxW;
      glCanvas.height = pxH;
    }
    gl.viewport(0, 0, pxW, pxH);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    if (!edgesPainted && rd.edgeCount > 0) {
      gl.useProgram(edgeProg);
      gl.uniform2f(gl.getUniformLocation(edgeProg, 'u_resolution'), w, h);
      gl.uniform2f(gl.getUniformLocation(edgeProg, 'u_cam'), cam.x, cam.y);
      gl.uniform1f(gl.getUniformLocation(edgeProg, 'u_scale'), cam.scale);
      gl.bindVertexArray(edgeVao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, rd.edgeCount);
    }

    if (rd.nodeCount > 0) {
      gl.useProgram(nodeProg);
      gl.uniform2f(gl.getUniformLocation(nodeProg, 'u_resolution'), w, h);
      gl.uniform2f(gl.getUniformLocation(nodeProg, 'u_cam'), cam.x, cam.y);
      gl.uniform1f(gl.getUniformLocation(nodeProg, 'u_scale'), cam.scale);
      gl.uniform3f(gl.getUniformLocation(nodeProg, 'u_radius'), radiusScale(cam.scale), rd.minPxRadius, rd.maxPxRadius);
      gl.bindVertexArray(nodeVao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, rd.nodeCount);
    }

    // 3. Collision-free Screen-Space Labels Canvas (Service headers + Key Node Labels)
    const labelCanvas = labelCanvasRef.current;
    if (labelCanvas) {
      if (labelCanvas.width !== pxW || labelCanvas.height !== pxH) {
        labelCanvas.width = pxW;
        labelCanvas.height = pxH;
      }
      const lctx = labelCanvas.getContext('2d');
      if (lctx) {
        lctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        lctx.clearRect(0, 0, w, h);

        // Simple 24x24 screen-space collision grid
        const cell = 24;
        const cols = Math.ceil(w / cell) + 2;
        const rows = Math.ceil(h / cell) + 2;
        const occ = new Uint8Array(cols * rows);
        const canPlace = (x0: number, y0: number, bw: number, bh: number): boolean => {
          if (x0 < 8 || y0 < 56 || x0 + bw > w - 8 || y0 + bh > h - 48) return false;
          const c0 = Math.max(0, Math.floor(x0 / cell));
          const c1 = Math.min(cols - 1, Math.floor((x0 + bw) / cell));
          const r0 = Math.max(0, Math.floor(y0 / cell));
          const r1 = Math.min(rows - 1, Math.floor((y0 + bh) / cell));
          for (let r = r0; r <= r1; r++) {
            for (let c = c0; c <= c1; c++) if (occ[r * cols + c]) return false;
          }
          for (let r = r0; r <= r1; r++) {
            for (let c = c0; c <= c1; c++) occ[r * cols + c] = 1;
          }
          return true;
        };

        const isDark = st.theme === 'dark';
        const pillBg = isDark ? 'rgba(13, 19, 31, 0.86)' : 'rgba(255, 255, 255, 0.90)';
        const textCol = isDark ? '#e2e8f0' : '#0f172a';
        const mutedCol = isDark ? '#94a3b8' : '#64748b';

        const drawPill = (sx: number, sy: number, text: string, accent: string | null, subtext?: string | null, force = false): void => {
          lctx.font = 'bold 12px ui-monospace, Menlo, monospace';
          const tw = lctx.measureText(text).width;
          let sw = 0;
          if (subtext) {
            lctx.font = '500 10px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
            sw = lctx.measureText(subtext).width;
          }
          const bw = Math.max(tw, sw) + (accent ? 22 : 14);
          const bh = subtext ? 34 : 20;
          const bx = sx - bw * 0.5;
          const by = sy - bh * 0.5;
          if (!force && !canPlace(bx, by, bw, bh)) return;
          if (force) canPlace(bx, by, bw, bh); // reserve slot anyway

          lctx.fillStyle = pillBg;
          lctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.22)' : 'rgba(15, 23, 42, 0.14)';
          lctx.lineWidth = 1;
          lctx.beginPath();
          lctx.roundRect(bx, by, bw, bh, 6);
          lctx.fill();
          lctx.stroke();

          const textX = accent ? bx + 16 : bx + 7;
          if (accent) {
            lctx.fillStyle = accent;
            lctx.beginPath();
            lctx.arc(bx + 9, subtext ? by + 11 : by + bh * 0.5, 3.2, 0, Math.PI * 2);
            lctx.fill();
          }
          lctx.font = 'bold 12px ui-monospace, Menlo, monospace';
          lctx.fillStyle = textCol;
          lctx.textAlign = 'left';
          lctx.textBaseline = 'middle';
          lctx.fillText(text, textX, subtext ? by + 11 : by + bh * 0.5);
          if (subtext) {
            lctx.font = '500 10px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
            lctx.fillStyle = mutedCol;
            lctx.fillText(subtext, textX, by + 25);
          }
        };

        // Priority 1: Active hovered / selected node label
        const hovered = hoveredIdxRef.current;
        if (hovered >= 0 && hovered < rd.nodeCount && rd.nodeVisible[hovered]) {
          const sx = (rd.nodePositions[hovered * 2] - cam.x) * cam.scale + w * 0.5;
          const sy = (rd.nodePositions[hovered * 2 + 1] - cam.y) * cam.scale + h * 0.5 - 16;
          drawPill(sx, sy, view.nodes.names[hovered], '#38bdf8', view.types[view.nodes.type[hovered]], true);
        }
        if (st.selectedId) {
          const sIdx = rd.nodeIndexById.get(st.selectedId);
          if (sIdx !== undefined && sIdx !== hovered && rd.nodeVisible[sIdx]) {
            const sx = (rd.nodePositions[sIdx * 2] - cam.x) * cam.scale + w * 0.5;
            const sy = (rd.nodePositions[sIdx * 2 + 1] - cam.y) * cam.scale + h * 0.5 - 18;
            drawPill(sx, sy, view.nodes.names[sIdx], '#ef4444', view.types[view.nodes.type[sIdx]], true);
          }
        }

        // Priority 1b: Ghost markers for recently removed nodes using last known coordinates
        if (st.radarSets && st.radarSets.removedNodes.length > 0 && !st.hasImpact && !st.focusMode) {
          let drawnGhosts = 0;
          for (const rn of st.radarSets.removedNodes) {
            if (drawnGhosts >= 10) break;
            if (rd.nodeIndexById.has(rn.id)) continue;
            const known = lastKnownPosRef.current.get(rn.id);
            if (!known) continue;
            const sx = (known.x - cam.x) * cam.scale + w * 0.5;
            const sy = (known.y - cam.y) * cam.scale + h * 0.5;
            if (sx < 16 || sx > w - 16 || sy < 56 || sy > h - 48) continue;
            drawnGhosts++;
            lctx.save();
            lctx.setLineDash([4, 3]);
            lctx.strokeStyle = 'rgba(239, 68, 68, 0.85)';
            lctx.fillStyle = 'rgba(239, 68, 68, 0.14)';
            lctx.lineWidth = 1.6;
            lctx.beginPath();
            lctx.arc(sx, sy, 8, 0, Math.PI * 2);
            lctx.fill();
            lctx.stroke();
            lctx.restore();
            drawPill(sx, sy - 16, `− ${rn.name}`, '#ef4444', `${rn.type} · removed`, false);
          }
        }

        // Priority 2: Service territory headers (prioritizing selected / isolated / larger apps)
        if (!st.focusMode) {
          const orderedRegions = [...view.regions]
            .filter((r) => !r.hidden && r.visibleNodes > 0 && r.kind === 'service')
            .sort((a, b) => (b.selected ? 1 : 0) - (a.selected ? 1 : 0) || (b.isolated ? 1 : 0) - (a.isolated ? 1 : 0) || b.nodeCount - a.nodeCount);
          for (const reg of orderedRegions) {
            const sx = (reg.x - cam.x) * cam.scale + w * 0.5;
            const sy = (reg.minY - cam.y) * cam.scale + h * 0.5 - 12;
            const clampY = Math.max(68, Math.min(h - 68, sy < 68 ? (reg.y - cam.y) * cam.scale + h * 0.5 - Math.min(60, reg.radius * cam.scale * 0.72) : sy));
            const accent = reg.hue >= 0 ? serviceColors(reg.hue, st.theme).accent : '#60a5fa';
            const sub = `${reg.tech ? `${reg.tech} · ` : ''}${reg.nodeCount} nodes`;
            drawPill(sx, clampY, reg.name.toUpperCase(), accent, sub, reg.selected || reg.isolated);
          }
        }

        // Priority 3: Important hubs, impacted nodes, and visible labels inside current viewport
        const labelCands: Array<{ idx: number; score: number }> = [];
        const maxLabels = st.lod === 'overview' ? 80 : st.lod === 'architecture' ? 110 : 75;
        for (let i = 0; i < rd.nodeCount; i++) {
          if (!rd.nodeVisible[i]) continue;
          const x = rd.nodePositions[i * 2];
          const y = rd.nodePositions[i * 2 + 1];
          const sx = (x - cam.x) * cam.scale + w * 0.5;
          const sy = (y - cam.y) * cam.scale + h * 0.5;
          if (sx < 16 || sx > w - 16 || sy < 56 || sy > h - 48) continue;
          const flags = view.nodes.flags[i];
          const isImpacted = st.hasImpact && view.nodes.impactHops[i] < 255;
          const isHi = st.highlightSet.has(view.nodes.ids[i]);
          if (st.hasImpact && !isImpacted && !isHi && view.nodes.ids[i] !== st.selectedId) continue;
          const hasFocusHighlight = Boolean(st.selectedId) || (hovered >= 0 && hovered < rd.nodeCount);
          if (!st.hasImpact && hasFocusHighlight && rd.neighborMask[i] === 0 && !isHi) continue;
          const isHub = (flags & NODE_FLAG_HUB) !== 0;
          const isAnchor = (flags & NODE_FLAG_ANCHOR) !== 0;
          if (st.lod === 'all' && !isImpacted && !isHi && !isAnchor && view.nodes.degree[i] < 3 && cam.scale < 1.2) {
            continue;
          }
          const score = (isHi ? 1e5 : 0) + (isImpacted ? 5e4 - view.nodes.impactHops[i] * 100 : 0) +
            (isHub ? 2000 : 0) + (isAnchor ? 1000 : 0) + view.nodes.degree[i];
          labelCands.push({ idx: i, score });
        }
        labelCands.sort((a, b) => b.score - a.score);

        let drawnLabels = 0;
        lctx.font = '600 11px ui-monospace, Menlo, monospace';
        lctx.textAlign = 'center';
        lctx.textBaseline = 'top';
        for (const cand of labelCands) {
          if (drawnLabels >= maxLabels) break;
          const idx = cand.idx;
          const text = view.nodes.names[idx];
          if (!text) continue;
          const sx = (rd.nodePositions[idx * 2] - cam.x) * cam.scale + w * 0.5;
          const sy = (rd.nodePositions[idx * 2 + 1] - cam.y) * cam.scale + h * 0.5 + 11;
          const caption = text.length > 28 ? text.slice(0, 26) + '…' : text;
          const tw = lctx.measureText(caption).width + 8;
          if (!canPlace(sx - tw * 0.5, sy, tw, 16)) continue;
          lctx.fillStyle = isDark ? 'rgba(11, 15, 23, 0.72)' : 'rgba(244, 246, 250, 0.78)';
          lctx.fillRect(sx - tw * 0.5, sy - 1, tw, 15);
          lctx.fillStyle = isDark ? '#cbd5e1' : '#1e293b';
          lctx.fillText(caption, sx, sy);
          drawnLabels++;
        }
      }
    }

    paintNeededRef.current = false;
    renderedSeqRef.current = uploadedSeqRef.current;
    publishBenchmarkTelemetry(Math.round((performance.now() - t0) * 100) / 100);
  };

  const schedulePaint = () => {
    paintNeededRef.current = true;
    if (rafPendingRef.current !== null) return;
    rafPendingRef.current = requestAnimationFrame(paintFrame);
  };

  const fitBounds = (b: { minX: number; minY: number; maxX: number; maxY: number }) => {
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    // Measure only when fitting. Closed drawers should not reserve graph space.
    const shell = stage.parentElement;
    const leftBound = Math.max(0, ...Array.from(shell?.querySelectorAll('.drawer-left, .radar-panel') ?? [],
      el => el.getBoundingClientRect().right - rect.left));
    const rightWidth = shell?.querySelector('.drawer-right')?.getBoundingClientRect().width ?? 0;
    const useInsets = rect.width - leftBound - rightWidth > 360;
    const leftPad = useInsets && leftBound ? leftBound + 18 : 36;
    const rightPad = useInsets && rightWidth ? rightWidth + 36 : 36;
    const topPad = rect.width < 720 ? 158 : 100;
    const bottomPad = 68;
    const bw = Math.max(40, b.maxX - b.minX);
    const bh = Math.max(40, b.maxY - b.minY);
    const usableW = Math.max(200, rect.width - leftPad - rightPad);
    const usableH = Math.max(200, rect.height - topPad - bottomPad);
    const scale = Math.max(0.05, Math.min(2.2, Math.min(usableW / bw, usableH / bh) * 0.88));
    // Shift camera slightly so graph center lands centered in the clear corridor between drawers
    const clearCenterX = leftPad + usableW * 0.5;
    const shiftWorldX = (rect.width * 0.5 - clearCenterX) / scale;
    const clearCenterY = topPad + usableH * 0.5;
    const shiftWorldY = (rect.height * 0.5 - clearCenterY) / scale;
    camRef.current = {
      x: (b.minX + b.maxX) * 0.5 + shiftWorldX,
      y: (b.minY + b.maxY) * 0.5 + shiftWorldY,
      scale,
      initialized: true,
    };
    rebuildGpuAttributes();
  };

  const pendingPath = useRef<string[] | null>(null);
  const fitPath = (ids: string[]) => {
    const rd = renderDataRef.current;
    if (!rd || ids.length < 2) return;
    const indices = ids.map(id => rd.nodeIndexById.get(id)).filter((i): i is number => i !== undefined);
    if (indices.length !== ids.length) {
      pendingPath.current = ids;
      return;
    }
    pendingPath.current = null;
    const xs = indices.map(i => rd.nodePositions[2 * i]);
    const ys = indices.map(i => rd.nodePositions[2 * i + 1]);
    fitBounds({
      minX: Math.min(...xs) - 70, maxX: Math.max(...xs) + 120,
      minY: Math.min(...ys) - 50, maxY: Math.max(...ys) + 50,
    });
  };

  // --- Dispatch Worker Requests -------------------------------------------------------------------

  const dispatchViewRequest = (resetLayout = false) => {
    const worker = workerRef.current;
    if (!worker || nodes.length === 0) return;
    const seq = ++viewSeqRef.current;
    if (resetLayout) dragOverridesRef.current.clear();

    const impactPayload = impactResults && selectedId
      ? {
          selected: selectedId,
          hits: impactResults.map((r) => [
            r.id,
            r.hops,
            r.isTest || r.context?.category === 'test' || r.context?.category === 'fixture' || r.context?.category === 'mock'
              ? 1
              : (r.context && r.context.category !== 'production' ? 2 : 0),
          ] as ImpactHit),
          pairs: impactResults.flatMap((r) => {
            const out: string[] = [];
            for (let k = 0; k + 1 < r.path.length; k++) out.push(r.path[k], r.path[k + 1]);
            return out;
          }),
        }
      : null;

    worker.postMessage({
      kind: 'view',
      seq,
      lod,
      collapsed: collapsedServices,
      hidden: hiddenServices,
      isolated: isolatedService,
      expanded: expandedClusters,
      force: selectedId ? [selectedId] : [],
      selected: selectedId,
      impact: impactPayload,
      landscape: (stageRef.current?.clientWidth ?? 0) > (stageRef.current?.clientHeight ?? 0),
      resetLayout,
    });
    publishBenchmarkTelemetry();
  };

  // Initialize WebGL2 + Web Worker ONCE
  useEffect(() => {
    const glCanvas = glCanvasRef.current;
    const stage = stageRef.current;
    if (!glCanvas || !stage) return;

    const gl = glCanvas.getContext('webgl2', { alpha: true, antialias: true, premultipliedAlpha: true });
    if (!gl) return;

    const nodeProg = compileProgram(gl, NODE_VS, NODE_FS);
    const edgeProg = compileProgram(gl, EDGE_VS, EDGE_FS);
    if (!nodeProg || !edgeProg) return;

    // Shared unit quad (-1..1 for nodes, 0..1 x -1..1 for edges)
    const nodeCorner = new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]);
    const edgeQuad = new Float32Array([0, -1, 1, -1, 0, 1, 0, 1, 1, -1, 1, 1]);

    const nodeVao = gl.createVertexArray()!;
    gl.bindVertexArray(nodeVao);
    const nqBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, nqBuf);
    gl.bufferData(gl.ARRAY_BUFFER, nodeCorner, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const makeInstBuf = (loc: number, comps: number) => {
      const b = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, comps, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(loc, 1);
      return b;
    };
    const nodePosBuf = makeInstBuf(1, 2);
    const nodeRadiusBuf = makeInstBuf(2, 2);
    const nodeColorBuf = makeInstBuf(3, 4);
    const nodeShapeBuf = makeInstBuf(4, 1);
    const nodeRingBuf = makeInstBuf(5, 1);

    const edgeVao = gl.createVertexArray()!;
    gl.bindVertexArray(edgeVao);
    const eqBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, eqBuf);
    gl.bufferData(gl.ARRAY_BUFFER, edgeQuad, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const edgeP0Buf = makeInstBuf(1, 2);
    const edgeP1Buf = makeInstBuf(2, 2);
    const edgeColorBuf = makeInstBuf(3, 4);
    const edgeWidthBuf = makeInstBuf(4, 1);

    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const software = !!info && /swiftshader|llvmpipe|software rasterizer/i.test(gl.getParameter(info.UNMASKED_RENDERER_WEBGL));
    glStateRef.current = {
      software,
      gl, nodeProg, edgeProg, nodeVao, edgeVao,
      nodePosBuf, nodeRadiusBuf, nodeColorBuf, nodeShapeBuf, nodeRingBuf,
      edgeP0Buf, edgeP1Buf, edgeColorBuf, edgeWidthBuf,
    };

    // Start authoritative Web Worker
    const worker = new Worker(new URL('./graph.worker.ts', import.meta.url), { type: 'module' });
    workerRef.current = worker;

    worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
      const msg = ev.data;
      if (msg.kind === 'error') {
        const p = pendingQueriesRef.current.get(msg.seq);
        if (p) { pendingQueriesRef.current.delete(msg.seq); p.reject(new Error(msg.message)); }
        return;
      }
      if (msg.kind !== 'view') {
        const p = pendingQueriesRef.current.get(msg.seq);
        if (p) { pendingQueriesRef.current.delete(msg.seq); p.resolve(msg); }
        return;
      }

      if (msg.seq < completedSeqRef.current) return;
      completedSeqRef.current = msg.seq;
      viewRef.current = msg;

      if (!camRef.current.initialized) {
        fitBounds(msg.bounds);
      } else {
        rebuildGpuAttributes();
      }

      if (pendingPath.current) fitPath(pendingPath.current);
      callbacksRef.current.onServicesUpdate?.(msg.services, msg.regions);
      callbacksRef.current.onViewStats?.({
        visibleNodes: msg.nodes.count,
        visibleEdges: msg.edges.count,
        representedNodes: msg.stats.rawNodes,
        representedEdges: msg.stats.drawnEdges,
        rawNodes: msg.stats.rawNodes,
        rawEdges: msg.stats.rawEdges,
        layoutMs: msg.stats.layoutMs,
        viewMs: msg.stats.viewMs,
        seq: msg.seq,
      });
    };

    // Expose Worker RPC + Camera API
    const sendQuery = <T,>(payload: Record<string, unknown>): Promise<T> =>
      new Promise((resolve, reject) => {
        const seq = ++querySeqRef.current;
        pendingQueriesRef.current.set(seq, { resolve, reject });
        worker.postMessage({ ...payload, seq });
      });

    onReady?.({
      fitPath,
      fit: () => { if (viewRef.current) fitBounds(viewRef.current.bounds); },
      zoomIn: () => {
        camRef.current.scale = Math.min(12, camRef.current.scale * 1.32);
        schedulePaint();
      },
      zoomOut: () => {
        camRef.current.scale = Math.max(0.03, camRef.current.scale / 1.32);
        schedulePaint();
      },
      focusNode: (id: string) => {
        pendingPath.current = null;
        const rd = renderDataRef.current;
        if (!rd) return;
        const idx = rd.nodeIndexById.get(id);
        if (idx === undefined) return;
        camRef.current.x = rd.nodePositions[idx * 2];
        camRef.current.y = rd.nodePositions[idx * 2 + 1];
        camRef.current.scale = Math.max(0.95, camRef.current.scale);
        rebuildGpuAttributes();
      },
      focusRegion: (regionId: string) => {
        const view = viewRef.current;
        if (!view || !stageRef.current) return;
        const reg = view.regions.find((r) => r.id === regionId);
        if (!reg) return;
        const rect = stageRef.current.getBoundingClientRect();
        const bw = Math.max(80, reg.maxX - reg.minX);
        const bh = Math.max(80, reg.maxY - reg.minY);
        const scale = Math.max(0.15, Math.min(2.6, Math.min((rect.width - 140) / bw, (rect.height - 140) / bh) * 0.85));
        camRef.current = { x: reg.x, y: reg.y, scale, initialized: true };
        rebuildGpuAttributes();
      },
      resetPositions: () => dispatchViewRequest(true),
      requestMembers: (source, target, limit = 150) =>
        sendQuery<MembersResponse>({ kind: 'members', source, target, offset: 0, limit }),
      requestServiceDetail: (service) =>
        sendQuery<ServiceDetailResponse>({ kind: 'serviceDetail', service }),
      requestSharedResources: (service, limit = 80) =>
        sendQuery<SharedResourcesResponse>({ kind: 'sharedResources', service, limit }),
      requestPairEdges: (a, b, limit = 120) =>
        sendQuery<PairEdgesResponse>({ kind: 'pairEdges', a, b, limit }),
    });

    // --- Pointer Interaction (Pan, Zoom, Spatial Node/Edge Picking, Node Dragging) ---
    const screenToWorld = (clientX: number, clientY: number) => {
      const rect = stage.getBoundingClientRect();
      const sx = clientX - rect.left;
      const sy = clientY - rect.top;
      const { x: cx, y: cy, scale } = camRef.current;
      return {
        x: (sx - rect.width * 0.5) / scale + cx,
        y: (sy - rect.height * 0.5) / scale + cy,
        sx,
        sy,
        rect,
      };
    };

    const pickNodeAt = (wx: number, wy: number): number => {
      const rd = renderDataRef.current;
      if (!rd) return -1;
      const cx = Math.floor(wx / rd.pickCell);
      const cy = Math.floor(wy / rd.pickCell);
      let bestIdx = -1;
      let bestDist = Infinity;
      const scale = camRef.current.scale;
      const factor = radiusScale(scale);
      const reach = Math.ceil((rd.maxPickRadius + 4) / (scale * rd.pickCell));
      for (let dx = -reach; dx <= reach; dx++) {
        for (let dy = -reach; dy <= reach; dy++) {
          const list = rd.pickGrid.get((cx + dx + 32768) * 65536 + (cy + dy + 32768));
          if (!list) continue;
          for (const i of list) {
            const px = rd.nodePositions[i * 2];
            const py = rd.nodePositions[i * 2 + 1];
            const dist = Math.hypot(wx - px, wy - py);
            const base = Math.max(rd.minPxRadius, Math.min(rd.maxPxRadius, rd.nodeSizes[i * 2] * factor));
            const r = (base * rd.nodeSizes[i * 2 + 1] + 4) / scale;
            if (dist <= r && dist < bestDist) {
              bestDist = dist;
              bestIdx = i;
            }
          }
        }
      }
      return bestIdx;
    };

    const pickEdgeAt = (wx: number, wy: number): number => {
      const view = viewRef.current;
      const rd = renderDataRef.current;
      if (!view || !rd || rd.edgeCount > 8000) return -1;
      const tolWorld = 7 / Math.max(0.05, camRef.current.scale);
      const tolSq = tolWorld * tolWorld;
      let best = -1;
      let bestD2 = tolSq;
      for (let i = 0; i < rd.edgeCount; i++) {
        if (!rd.edgeVisible[i]) continue;
        const s = view.edges.source[i];
        const t = view.edges.target[i];
        const ax = rd.nodePositions[s * 2];
        const ay = rd.nodePositions[s * 2 + 1];
        const bx = rd.nodePositions[t * 2];
        const by = rd.nodePositions[t * 2 + 1];
        const vx = bx - ax;
        const vy = by - ay;
        const lenSq = vx * vx + vy * vy;
        if (lenSq < 1e-6) continue;
        const proj = Math.max(0, Math.min(1, ((wx - ax) * vx + (wy - ay) * vy) / lenSq));
        const cx = ax + proj * vx;
        const cy = ay + proj * vy;
        const d2 = (wx - cx) * (wx - cx) + (wy - cy) * (wy - cy);
        if (d2 < bestD2) {
          bestD2 = d2;
          best = i;
        }
      }
      return best;
    };

    let mode: 'idle' | 'pan' | 'drag-node' = 'idle';
    let dragNodeIdx = -1;
    let startClientX = 0;
    let startClientY = 0;
    let lastClientX = 0;
    let lastClientY = 0;
    let moved = false;
    let hoverTimer: number | null = null;

    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const { x: wx, y: wy } = screenToWorld(e.clientX, e.clientY);
      const hitNode = pickNodeAt(wx, wy);
      startClientX = lastClientX = e.clientX;
      startClientY = lastClientY = e.clientY;
      moved = false;
      if (hitNode >= 0) {
        mode = 'drag-node';
        dragNodeIdx = hitNode;
        stage.style.cursor = 'grabbing';
      } else {
        mode = 'pan';
        stage.style.cursor = 'grabbing';
      }
    };

    const onMouseMove = (e: MouseEvent) => {
      if (mode === 'pan') {
        const dx = e.clientX - lastClientX;
        const dy = e.clientY - lastClientY;
        lastClientX = e.clientX;
        lastClientY = e.clientY;
        if (Math.hypot(e.clientX - startClientX, e.clientY - startClientY) > 3) moved = true;
        camRef.current.x -= dx / camRef.current.scale;
        camRef.current.y -= dy / camRef.current.scale;
        schedulePaint();
        return;
      }

      if (mode === 'drag-node' && dragNodeIdx >= 0) {
        if (Math.hypot(e.clientX - startClientX, e.clientY - startClientY) > 3) moved = true;
        const { x: wx, y: wy } = screenToWorld(e.clientX, e.clientY);
        const view = viewRef.current;
        const rd = renderDataRef.current;
        const glState = glStateRef.current;
        if (view && rd && glState) {
          const id = view.nodes.ids[dragNodeIdx];
          dragOverridesRef.current.set(id, { x: wx, y: wy });
          rd.nodePositions[dragNodeIdx * 2] = wx;
          rd.nodePositions[dragNodeIdx * 2 + 1] = wy;

          // Update VBOs in place in < 0.2ms so connected edges follow smoothly
          const { gl } = glState;
          gl.bindBuffer(gl.ARRAY_BUFFER, glState.nodePosBuf);
          gl.bufferSubData(gl.ARRAY_BUFFER, dragNodeIdx * 8, new Float32Array([wx, wy]));

          const ep0 = new Float32Array(rd.edgeCount * 2);
          const ep1 = new Float32Array(rd.edgeCount * 2);
          for (let i = 0; i < rd.edgeCount; i++) {
            const s = view.edges.source[i];
            const t = view.edges.target[i];
            ep0[i * 2] = rd.nodePositions[s * 2];
            ep0[i * 2 + 1] = rd.nodePositions[s * 2 + 1];
            ep1[i * 2] = rd.nodePositions[t * 2];
            ep1[i * 2 + 1] = rd.nodePositions[t * 2 + 1];
          }
          gl.bindBuffer(gl.ARRAY_BUFFER, glState.edgeP0Buf);
          gl.bufferData(gl.ARRAY_BUFFER, ep0, gl.DYNAMIC_DRAW);
          gl.bindBuffer(gl.ARRAY_BUFFER, glState.edgeP1Buf);
          gl.bufferData(gl.ARRAY_BUFFER, ep1, gl.DYNAMIC_DRAW);
          schedulePaint();
        }
        return;
      }

      // Throttled lightweight CPU grid hover picking (never triggers during pan/drag!)
      if (hoverTimer !== null) return;
      hoverTimer = window.setTimeout(() => {
        hoverTimer = null;
        if (mode !== 'idle') return;
        const { x: wx, y: wy } = screenToWorld(e.clientX, e.clientY);
        const hitNode = pickNodeAt(wx, wy);
        const hitEdge = hitNode >= 0 ? -1 : pickEdgeAt(wx, wy);
        if (hitNode !== hoveredIdxRef.current || hitEdge !== hoveredEdgeIdxRef.current) {
          hoveredIdxRef.current = hitNode;
          hoveredEdgeIdxRef.current = hitEdge;
          stage.style.cursor = hitNode >= 0 || hitEdge >= 0 ? 'pointer' : 'grab';
          rebuildGpuAttributes();
        }
      }, 24);
    };

    const onMouseUp = (e: MouseEvent) => {
      // Mouseup is global so drags can leave the canvas. Sidebar clicks never
      // started a canvas gesture and must leave the current selection alone.
      if (mode === 'idle') return;
      const wasMode = mode;
      const wasDragIdx = dragNodeIdx;
      mode = 'idle';
      dragNodeIdx = -1;
      stage.style.cursor = hoveredIdxRef.current >= 0 ? 'pointer' : 'grab';

      if (moved) {
        if (wasMode === 'drag-node') rebuildGpuAttributes();
        return;
      }

      if (wasMode === 'drag-node' && wasDragIdx >= 0 && viewRef.current) {
        const view = viewRef.current;
        const id = view.nodes.ids[wasDragIdx];
        const kind = view.nodes.kind[wasDragIdx];
        if (kind === 1 || kind === 2) { // SECTION / BLOCK aggregate -> expand
          callbacksRef.current.onExpandCluster(id);
          callbacksRef.current.onSelectNode(null);
        } else {
          callbacksRef.current.onSelectEdge(null);
          callbacksRef.current.onSelectNode(id);
        }
        return;
      }

      // Click on stage or edge
      const { x: wx, y: wy } = screenToWorld(e.clientX, e.clientY);
      const hitEdge = pickEdgeAt(wx, wy);
      if (hitEdge >= 0 && viewRef.current) {
        const v = viewRef.current;
        const src = v.nodes.ids[v.edges.source[hitEdge]];
        const tgt = v.nodes.ids[v.edges.target[hitEdge]];
        const cnt = v.edges.total[hitEdge];
        const ptr0 = v.edges.labelPtr[hitEdge];
        const ptr1 = v.edges.labelPtr[hitEdge + 1];
        const lbls: string[] = [];
        for (let k = ptr0; k < ptr1; k++) lbls.push(v.labels[v.edges.labelIndex[k]]);
        callbacksRef.current.onSelectNode(null);
        callbacksRef.current.onSelectEdge({ source: src, target: tgt, count: cnt, labels: lbls });
        return;
      }

      callbacksRef.current.onSelectEdge(null);
      callbacksRef.current.onSelectNode(null);
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { x: wx, y: wy, sx, sy, rect } = screenToWorld(e.clientX, e.clientY);
      const factor = Math.exp(-e.deltaY * 0.0018);
      const nextScale = Math.max(0.03, Math.min(12, camRef.current.scale * factor));
      camRef.current.scale = nextScale;
      camRef.current.x = wx - (sx - rect.width * 0.5) / nextScale;
      camRef.current.y = wy - (sy - rect.height * 0.5) / nextScale;
      schedulePaint();
    };

    stage.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    stage.addEventListener('wheel', onWheel, { passive: false });
    const onResize = () => schedulePaint();
    window.addEventListener('resize', onResize);

    return () => {
      if (rafPendingRef.current !== null) cancelAnimationFrame(rafPendingRef.current);
      if (hoverTimer !== null) clearTimeout(hoverTimer);
      stage.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      stage.removeEventListener('wheel', onWheel);
      window.removeEventListener('resize', onResize);
      worker.terminate();
      workerRef.current = null;
      glStateRef.current = null;
    };
  }, []);

  // Push full graph only when topology changes cleanly
  useEffect(() => {
    const worker = workerRef.current;
    if (!worker || nodes.length === 0) return;
    camRef.current.initialized = false;
    dragOverridesRef.current.clear();
    worker.postMessage({ kind: 'graph', nodes, edges });
    dispatchViewRequest(false);
  }, [nodes.length === 0 ? 0 : 1, props.lastDelta === null ? deltaSignal : -1]);

  // Fast incremental graph push when graph reference swaps WITHOUT delta (e.g. revision switch)
  const prevGraphSigRef = useRef('');
  useEffect(() => {
    const worker = workerRef.current;
    if (!worker || nodes.length === 0) return;
    const sig = `${nodes.length}:${edges.length}:${nodes[0]?.id ?? ''}:${nodes.at(-1)?.id ?? ''}`;
    if (lastDelta && deltaSignal > 0) {
      worker.postMessage({
        kind: 'delta',
        addedNodes: lastDelta.addedNodes,
        updatedNodes: lastDelta.updatedNodes,
        removedNodeIds: lastDelta.removedNodeIds,
        addedEdges: lastDelta.addedEdges,
        removedEdges: lastDelta.removedEdges,
      });
      dispatchViewRequest(false);
      prevGraphSigRef.current = sig;
      return;
    }
    if (sig !== prevGraphSigRef.current) {
      prevGraphSigRef.current = sig;
      camRef.current.initialized = false;
      dragOverridesRef.current.clear();
      worker.postMessage({ kind: 'graph', nodes, edges });
      dispatchViewRequest(false);
    }
  }, [nodes, edges, deltaSignal, lastDelta]);

  // Re-query worker view when structural view parameters change (preserving camera unless reset!)
  useEffect(() => {
    dispatchViewRequest(false);
  }, [lod, isolatedService, collapsedServices, hiddenServices, expandedClusters, impactResults]);

  // Fast visual attribute re-bake ONLY (zero worker round-trip!) when theme/color/filters/selection change
  useEffect(() => {
    rebuildGpuAttributes();
  }, [theme, colorMode, enabledGroups, enabledEdgeLabels, selectedId, selectedEdge, focusMode, diff, highlightIds, highlightPath, props.changeReport]);

  return (
    <div ref={stageRef} className="graph-stage" style={{ cursor: 'grab' }}>
      <canvas ref={zoneCanvasRef} className="halo-canvas" />
      <canvas ref={glCanvasRef} className="sigma-container sigma-nodes" />
      <canvas ref={labelCanvasRef} className="halo-canvas" style={{ zIndex: 2 }} />
    </div>
  );
}
