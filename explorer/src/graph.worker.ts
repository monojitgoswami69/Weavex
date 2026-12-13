/**
 * Authoritative service-aware Web Worker:
 * - Maintains incremental GraphIndex across full loads and SSE deltas.
 * - Executes 5 semantic LOD levels + service isolation/collapse/hiding without losing edges.
 * - Computes deterministic hierarchical weighted layouts (Applications → Subsystems → Modules → Symbols).
 * - Computes organic service territory contours (unionField + contourLoops) once per view.
 * - Answers on-demand queries (`members`, `serviceDetail`, `sharedResources`, `pairEdges`).
 */
import type {
  DeltaRequest,
  GraphRequest,
  LabelCount,
  MembersRequest,
  MembersResponse,
  PairEdgesRequest,
  PairEdgesResponse,
  RegionKind,
  RegionLevel,
  RegionView,
  WeavexEdgeLite,
  WeavexNodeLite,
  SectionView,
  ServiceDetailRequest,
  ServiceDetailResponse,
  ServiceInfo,
  SharedResourcesRequest,
  SharedResourcesResponse,
  UnderlyingEdge,
  ViewEdges,
  ViewNodes,
  ViewRequest,
  ViewResult,
  WorkerRequest,
} from './protocol';
import {
  EDGE_FLAG_AGGREGATE,
  EDGE_FLAG_CROSS_SERVICE,
  EDGE_FLAG_PACKAGES,
  EDGE_FLAG_SHARED,
  EDGE_FLAG_STRUCTURAL,
  EDGE_FLAG_SYNTHETIC,
  NODE_FLAG_ANCHOR,
  NODE_FLAG_HUB,
  NODE_FLAG_NON_PRODUCTION,
  NODE_FLAG_SELECTED,
  NODE_FLAG_SHARED,
  VIEW_KIND_BLOCK,
  VIEW_KIND_RAW,
  VIEW_KIND_REGION,
  VIEW_KIND_SECTION,
} from './protocol';
import {
  GraphIndex,
  PACKAGES_REGION,
  SHARED_REGION,
  STRUCTURE_REGION,
  makeSubsystemResolver,
  regionOfNode,
  resourceCategory,
} from './services';
import {
  addLink,
  boundingRadius,
  contourLoops,
  emptyLinks,
  hash01,
  neighbourIdeal,
  packDisks,
  relationshipOrder,
  spiralPositions,
  unionField,
  type Disk,
  type Links,
} from './layout';
import { LOD_MAX_TIER, assignServiceHues, contextGroupOf, groupForNode, lodForNode } from './palette';
import type { WeavexEdge, WeavexNode } from './types';

// --- Worker State -------------------------------------------------------------------------------

const index = new GraphIndex();
let rawSlotList: WeavexNode[] = [];
let slotOfId = new Map<string, number>();
let edgeList: WeavexEdgeLite[] = [];

const serviceOrder = new Map<string, number>();
let serviceHues = new Map<string, number>();
let nextServiceIndex = 0;

// Persistent coordinate caches (keyed by region/section/node id) so live updates & LOD changes stay continuous
const placedNodes = new Map<string, { x: number; y: number }>();
const regionCenters = new Map<string, Disk>();
const sectionOffsets = new Map<string, Disk>(); // section key -> offset relative to region center

// Last built view mapping so `members` queries can resolve view node id -> member raw slots in O(1)
let lastViewMembers = new Map<string, Set<number>>(); // viewNodeId -> Set<rawSlot>
let lastViewEdgeRaw = new Map<string, WeavexEdgeLite[]>(); // `${srcViewId}\0${tgtViewId}` -> underlying edges
let lastRegionIndex = new Map<string, number>();

function syncSlotsAndApps(): void {
  rawSlotList = [...index.byId.values()];
  slotOfId = new Map();
  for (let i = 0; i < rawSlotList.length; i++) slotOfId.set(rawSlotList[i].id, i);
  edgeList = [...index.edges.values()];

  const appIds = index.apps.map((a) => a.id);
  for (const id of appIds) {
    if (!serviceOrder.has(id)) serviceOrder.set(id, nextServiceIndex++);
  }
  serviceHues = assignServiceHues(appIds, serviceHues);
}

// --- View / Layout Helpers ----------------------------------------------------------------------

const OVERVIEW_TYPES = new Set([
  'application', 'service', 'database', 'cache', 'storage_bucket',
  'queue', 'topic', 'external_api', 'ai_model', 'worker', 'container', 'deployment',
]);

const ARCHITECTURAL_SUBSYSTEM_ANCHORS = new Set([
  'application', 'service', 'database', 'cache', 'storage_bucket',
  'queue', 'topic', 'external_api', 'ai_model', 'worker', 'container', 'deployment',
]);

function edgeWeightForLayout(label: string): number {
  const l = label.toLowerCase();
  if (l === 'calls_service') return 8;
  if (l === 'requests' || l === 'fetches' || l === 'submits_to' || l === 'invokes_action') return 4;
  if (l === 'reads_from' || l === 'writes_to' || l === 'deletes_from' || l === 'queries' || l === 'caches') return 3;
  if (l === 'publishes' || l === 'subscribes_to' || l === 'enqueues' || l === 'consumes') return 3;
  if (l === 'imports_from' || l === 'depends_on') return 2;
  return 1;
}

function isStructuralEdgeLabel(label: string): boolean {
  const l = label.toLowerCase();
  return l === 'contains' || l === 'belongs_to';
}

function isNonProdCategory(cat: string): number {
  const g = contextGroupOf(cat);
  if (g === 'test') return 1;
  if (g === 'support') return 2;
  return 0;
}

function buildView(req: ViewRequest): ViewResult {
  const t0 = performance.now();
  if (req.resetLayout) {
    placedNodes.clear();
    regionCenters.clear();
    sectionOffsets.clear();
  }

  const apps = index.apps;
  const appMap = new Map(apps.map((a) => [a.id, a]));
  const hiddenSet = new Set(req.hidden);
  const collapsedSet = new Set(req.collapsed);
  const expandedSet = new Set(req.expanded);
  const forceSet = new Set(req.force);
  const isolatedId = req.isolated && appMap.has(req.isolated) ? req.isolated : null;

  // Resolve region + context + runtime owners for every raw slot
  const N = rawSlotList.length;
  const slotRegion = new Array<string>(N);
  const slotCtxCat = new Uint8Array(N); // 0 prod, 1 test, 2 other
  const slotShared = new Uint8Array(N);
  const slotSubKey = new Array<string>(N);
  const slotSubLabel = new Array<string>(N);
  const regionStats = new Map<string, { nodeCount: number; fileCount: number }>();

  const subsystemNodes = rawSlotList.filter((n) => n.type === 'subsystem');
  const subResolver = makeSubsystemResolver(apps, subsystemNodes);

  // Determine shared infra usage counts across services
  const externalUsageBySlot = new Array<Set<string>>(N);
  for (let i = 0; i < N; i++) externalUsageBySlot[i] = new Set();

  for (let i = 0; i < N; i++) {
    const n = rawSlotList[i];
    const owner = index.ownerOfNode(n);
    const rtOwners = index.runtimeOwnersOfNode(n);
    const reg = regionOfNode(n, owner);
    slotRegion[i] = reg;
    const cat = isNonProdCategory(index.contextOf(n).category);
    slotCtxCat[i] = cat;
    if (rtOwners.length > 1) slotShared[i] = 1;

    let rs = regionStats.get(reg);
    if (!rs) regionStats.set(reg, rs = { nodeCount: 0, fileCount: 0 });
    rs.nodeCount++;
    if (n.type === 'file') rs.fileCount++;

    if (reg === PACKAGES_REGION) {
      slotSubKey[i] = `${reg}|packages`;
      slotSubLabel[i] = 'External Packages';
    } else if (reg === STRUCTURE_REGION) {
      slotSubKey[i] = `${reg}|structure`;
      slotSubLabel[i] = 'Workspace Structure';
    } else if (reg === SHARED_REGION) {
      const catInfo = resourceCategory(n.type);
      slotSubKey[i] = `${reg}|${catInfo.key}`;
      slotSubLabel[i] = catInfo.label;
    } else {
      const sub = subResolver(n.file ?? (typeof n.metadata?.path === 'string' ? n.metadata.path : undefined), owner);
      slotSubKey[i] = sub?.key ?? `${reg}|root`;
      slotSubLabel[i] = sub?.label ?? 'core';
    }
  }

  // Track which services touch each shared/package slot for impactClass + layout proximity
  const crossServiceTouch = new Uint8Array(N);
  for (const e of edgeList) {
    const si = slotOfId.get(e.source);
    const ti = slotOfId.get(e.target);
    if (si === undefined || ti === undefined || si === ti) continue;
    const sr = slotRegion[si];
    const tr = slotRegion[ti];
    if (sr !== tr) {
      if (appMap.has(sr) && appMap.has(tr)) {
        crossServiceTouch[si] = 1;
        crossServiceTouch[ti] = 1;
      }
      if (appMap.has(sr) && (tr === SHARED_REGION || tr === PACKAGES_REGION)) externalUsageBySlot[ti].add(sr);
      if (appMap.has(tr) && (sr === SHARED_REGION || sr === PACKAGES_REGION)) externalUsageBySlot[si].add(tr);
    }
  }
  for (let i = 0; i < N; i++) {
    if (externalUsageBySlot[i].size > 1) slotShared[i] = 1;
  }

  // Regions connected to isolated service (for compact boundary context)
  const isolatedConnectedRegions = new Set<string>();
  const isolatedConnectedSlots = new Set<number>();
  if (isolatedId) {
    isolatedConnectedRegions.add(isolatedId);
    for (const e of edgeList) {
      const si = slotOfId.get(e.source);
      const ti = slotOfId.get(e.target);
      if (si === undefined || ti === undefined) continue;
      if (slotRegion[si] === isolatedId && slotRegion[ti] !== isolatedId) {
        isolatedConnectedRegions.add(slotRegion[ti]);
        isolatedConnectedSlots.add(ti);
      } else if (slotRegion[ti] === isolatedId && slotRegion[si] !== isolatedId) {
        isolatedConnectedRegions.add(slotRegion[si]);
        isolatedConnectedSlots.add(si);
      }
    }
  }

  // Determine representative view node for each raw slot at current LOD
  interface ViewNodeBuild {
    id: string;
    name: string;
    kind: number;
    rawSlot: number; // -1 for aggregate/hub
    type: string;
    group: string;
    regionId: string;
    sectionKey: string;
    sectionLabel: string;
    isAnchor: boolean;
    isHub: boolean;
    nonProd: boolean;
    shared: boolean;
    members: Set<number>;
    memberRegions: Set<string>;
  }

  const viewMap = new Map<string, ViewNodeBuild>();
  const repBySlot = new Array<string | null>(N).fill(null);
  const aggregateIds: string[] = [];

  const ensureViewNode = (init: Omit<ViewNodeBuild, 'members' | 'memberRegions'>): ViewNodeBuild => {
    let vn = viewMap.get(init.id);
    if (!vn) {
      vn = { ...init, members: new Set(), memberRegions: new Set() };
      viewMap.set(init.id, vn);
    }
    return vn;
  };

  const maxTier = LOD_MAX_TIER[req.lod];

  for (let i = 0; i < N; i++) {
    const n = rawSlotList[i];
    const reg = slotRegion[i];
    if (hiddenSet.has(reg)) continue;

    if (isolatedId && reg !== isolatedId) {
      // Outside isolated service: include compact boundary representatives only for connected regions/resources
      if (!isolatedConnectedRegions.has(reg)) continue;
      if (appMap.has(reg)) {
        const app = appMap.get(reg)!;
        const hubId = app.hubNodeId ?? `hub:${reg}`;
        const vn = ensureViewNode({
          id: hubId,
          name: app.name,
          kind: VIEW_KIND_REGION,
          rawSlot: app.hubNodeId === n.id ? i : -1,
          type: 'application',
          group: 'structure',
          regionId: reg,
          sectionKey: `${reg}|hub`,
          sectionLabel: app.name,
          isAnchor: true,
          isHub: true,
          nonProd: false,
          shared: false,
        });
        vn.members.add(i);
        vn.memberRegions.add(reg);
        repBySlot[i] = hubId;
      } else if (isolatedConnectedSlots.has(i) || OVERVIEW_TYPES.has(n.type)) {
        if (!isolatedConnectedSlots.has(i)) continue;
        const vn = ensureViewNode({
          id: n.id,
          name: n.name || n.id,
          kind: VIEW_KIND_RAW,
          rawSlot: i,
          type: n.type,
          group: groupForNode(n),
          regionId: reg,
          sectionKey: slotSubKey[i],
          sectionLabel: slotSubLabel[i],
          isAnchor: OVERVIEW_TYPES.has(n.type),
          isHub: false,
          nonProd: slotCtxCat[i] !== 0,
          shared: slotShared[i] === 1 || externalUsageBySlot[i].size > 1,
        });
        vn.members.add(i);
        vn.memberRegions.add(reg);
        repBySlot[i] = n.id;
      }
      continue;
    }

    const forced = forceSet.has(n.id) || req.selected === n.id;

    // Collapsed region (other than selected forced node) folds to region hub
    if (!forced && collapsedSet.has(reg)) {
      const app = appMap.get(reg);
      const hubId = app?.hubNodeId ?? `hub:${reg}`;
      const vn = ensureViewNode({
        id: hubId,
        name: app?.name ?? (reg === SHARED_REGION ? 'Shared Resources' : reg === PACKAGES_REGION ? 'External Packages' : 'Structure'),
        kind: VIEW_KIND_REGION,
        rawSlot: app?.hubNodeId ? (slotOfId.get(app.hubNodeId) ?? -1) : -1,
        type: app ? 'application' : 'subsystem',
        group: 'structure',
        regionId: reg,
        sectionKey: `${reg}|hub`,
        sectionLabel: app?.name ?? 'Core',
        isAnchor: true,
        isHub: true,
        nonProd: false,
        shared: false,
      });
      vn.members.add(i);
      vn.memberRegions.add(reg);
      repBySlot[i] = hubId;
      continue;
    }

    if (req.lod === 'overview') {
      // Level 1: Keep Applications/Services/Workers, Data stores, Queues, External APIs, AI models.
      // Fold service-internal code into the service hub; fold shared packages/structure cleanly.
      const keepDirectly = forced || OVERVIEW_TYPES.has(n.type);
      if (keepDirectly) {
        const vn = ensureViewNode({
          id: n.id,
          name: n.name || n.id,
          kind: VIEW_KIND_RAW,
          rawSlot: i,
          type: n.type,
          group: groupForNode(n),
          regionId: reg,
          sectionKey: slotSubKey[i],
          sectionLabel: slotSubLabel[i],
          isAnchor: n.type === 'application' || n.type === 'service',
          isHub: false,
          nonProd: slotCtxCat[i] !== 0,
          shared: slotShared[i] === 1 || externalUsageBySlot[i].size > 1,
        });
        vn.members.add(i);
        vn.memberRegions.add(reg);
        repBySlot[i] = n.id;
      } else if (appMap.has(reg)) {
        const app = appMap.get(reg)!;
        const hubId = app.hubNodeId ?? `hub:${reg}`;
        const vn = ensureViewNode({
          id: hubId,
          name: app.name,
          kind: VIEW_KIND_REGION,
          rawSlot: app.hubNodeId ? (slotOfId.get(app.hubNodeId) ?? -1) : -1,
          type: 'application',
          group: 'structure',
          regionId: reg,
          sectionKey: `${reg}|root`,
          sectionLabel: app.name,
          isAnchor: true,
          isHub: true,
          nonProd: false,
          shared: false,
        });
        vn.members.add(i);
        vn.memberRegions.add(reg);
        repBySlot[i] = hubId;
      } else {
        const catInfo = resourceCategory(n.type);
        const aggId = reg === PACKAGES_REGION
          ? 'agg:packages'
          : reg === STRUCTURE_REGION
            ? 'agg:structure'
            : `agg:shared:${catInfo.key}`;
        if (!expandedSet.has(aggId)) {
          if (!aggregateIds.includes(aggId)) aggregateIds.push(aggId);
          const vn = ensureViewNode({
            id: aggId,
            name: reg === PACKAGES_REGION ? 'External Packages' : reg === STRUCTURE_REGION ? 'Workspace Structure' : catInfo.label,
            kind: VIEW_KIND_BLOCK,
            rawSlot: -1,
            type: 'subsystem',
            group: groupForNode(n),
            regionId: reg,
            sectionKey: slotSubKey[i],
            sectionLabel: slotSubLabel[i],
            isAnchor: false,
            isHub: true,
            nonProd: slotCtxCat[i] !== 0,
            shared: true,
          });
          vn.members.add(i);
          vn.memberRegions.add(reg);
          repBySlot[i] = aggId;
        } else {
          const vn = ensureViewNode({
            id: n.id,
            name: n.name || n.id,
            kind: VIEW_KIND_RAW,
            rawSlot: i,
            type: n.type,
            group: groupForNode(n),
            regionId: reg,
            sectionKey: slotSubKey[i],
            sectionLabel: slotSubLabel[i],
            isAnchor: false,
            isHub: false,
            nonProd: slotCtxCat[i] !== 0,
            shared: true,
          });
          vn.members.add(i);
          vn.memberRegions.add(reg);
          repBySlot[i] = n.id;
        }
      }
      continue;
    }

    if (req.lod === 'architecture') {
      // Level 2: Application hubs + Subsystem aggregates (expandable) + shared stores/APIs/models
      const isAnchor = forced || ARCHITECTURAL_SUBSYSTEM_ANCHORS.has(n.type);
      if (isAnchor) {
        const vn = ensureViewNode({
          id: n.id,
          name: n.name || n.id,
          kind: VIEW_KIND_RAW,
          rawSlot: i,
          type: n.type,
          group: groupForNode(n),
          regionId: reg,
          sectionKey: slotSubKey[i],
          sectionLabel: slotSubLabel[i],
          isAnchor: n.type === 'application' || n.type === 'service',
          isHub: false,
          nonProd: slotCtxCat[i] !== 0,
          shared: slotShared[i] === 1 || externalUsageBySlot[i].size > 1,
        });
        vn.members.add(i);
        vn.memberRegions.add(reg);
        repBySlot[i] = n.id;
      } else {
        const subId = `sec:${slotSubKey[i]}`;
        if (!expandedSet.has(subId)) {
          if (!aggregateIds.includes(subId)) aggregateIds.push(subId);
          const vn = ensureViewNode({
            id: subId,
            name: slotSubLabel[i],
            kind: VIEW_KIND_SECTION,
            rawSlot: -1,
            type: 'subsystem',
            group: groupForNode(n),
            regionId: reg,
            sectionKey: slotSubKey[i],
            sectionLabel: slotSubLabel[i],
            isAnchor: false,
            isHub: true,
            nonProd: slotCtxCat[i] !== 0,
            shared: reg === SHARED_REGION,
          });
          vn.members.add(i);
          vn.memberRegions.add(reg);
          repBySlot[i] = subId;
        } else {
          // Expanded subsystem reveals module-tier or all nodes
          if (lodForNode(n) <= 2 || forced) {
            const vn = ensureViewNode({
              id: n.id,
              name: n.name || n.id,
              kind: VIEW_KIND_RAW,
              rawSlot: i,
              type: n.type,
              group: groupForNode(n),
              regionId: reg,
              sectionKey: slotSubKey[i],
              sectionLabel: slotSubLabel[i],
              isAnchor: false,
              isHub: false,
              nonProd: slotCtxCat[i] !== 0,
              shared: slotShared[i] === 1,
            });
            vn.members.add(i);
            vn.memberRegions.add(reg);
            repBySlot[i] = n.id;
          }
        }
      }
      continue;
    }

    // Levels 3 (modules), 4 (symbols), 5 (all): preserve EVERY concrete node up to tier!
    // Never sample or randomly drop nodes; Level 5 (`all`) preserves 100% of raw nodes.
    if (req.lod === 'all' || forced || lodForNode(n) <= maxTier) {
      const vn = ensureViewNode({
        id: n.id,
        name: n.name || n.id,
        kind: VIEW_KIND_RAW,
        rawSlot: i,
        type: n.type,
        group: groupForNode(n),
        regionId: reg,
        sectionKey: slotSubKey[i],
        sectionLabel: slotSubLabel[i],
        isAnchor: n.type === 'application' || n.type === 'service',
        isHub: false,
        nonProd: slotCtxCat[i] !== 0,
        shared: slotShared[i] === 1 || externalUsageBySlot[i].size > 1,
      });
      vn.members.add(i);
      vn.memberRegions.add(reg);
      repBySlot[i] = n.id;
    }
  }

  // Ensure display names on aggregate hubs include member counts cleanly
  const viewNodesList = [...viewMap.values()];
  const V = viewNodesList.length;
  const viewIndexOfId = new Map<string, number>();
  for (let i = 0; i < V; i++) viewIndexOfId.set(viewNodesList[i].id, i);

  lastViewMembers = new Map();
  for (const vn of viewNodesList) {
    lastViewMembers.set(vn.id, vn.members);
    if (vn.kind === VIEW_KIND_SECTION || vn.kind === VIEW_KIND_BLOCK) {
      vn.name = `${vn.sectionLabel} · ${vn.members.size}`;
    }
  }

  // Impact input overlay
  const impactByRawId = new Map<string, { hops: number; category: number }>();
  const impactPairSet = new Set<string>();
  if (req.impact) {
    for (const [id, hops, category] of req.impact.hits) {
      impactByRawId.set(id, { hops, category });
    }
    const pairs = req.impact.pairs;
    for (let k = 0; k + 1 < pairs.length; k += 2) {
      impactPairSet.add(`${pairs[k]}\0${pairs[k + 1]}`);
      impactPairSet.add(`${pairs[k + 1]}\0${pairs[k]}`);
    }
  }

  // Bundle underlying edges into unique (sourceViewIdx, targetViewIdx) pairs
  interface EdgeBundle {
    sourceIdx: number;
    targetIdx: number;
    sourceId: string;
    targetId: string;
    labels: Map<string, number>;
    total: number;
    impactCount: number;
    flags: number;
    rawEdges: WeavexEdgeLite[];
  }
  const bundles = new Map<string, EdgeBundle>();
  let hiddenEdges = 0;
  let internalEdges = 0;
  let drawnRawEdges = 0;
  const denseView = V > 1200 && req.lod !== 'all';

  for (const e of edgeList) {
    const si = slotOfId.get(e.source);
    const ti = slotOfId.get(e.target);
    if (si === undefined || ti === undefined) continue;
    const svId = repBySlot[si];
    const tvId = repBySlot[ti];
    if (!svId || !tvId) {
      hiddenEdges++;
      continue;
    }
    if (svId === tvId) {
      internalEdges++;
      continue;
    }
    if (denseView && isStructuralEdgeLabel(e.label)) {
      hiddenEdges++;
      continue;
    }
    const sIdx = viewIndexOfId.get(svId)!;
    const tIdx = viewIndexOfId.get(tvId)!;
    const key = `${sIdx}\0${tIdx}`;
    let b = bundles.get(key);
    if (!b) {
      b = {
        sourceIdx: sIdx,
        targetIdx: tIdx,
        sourceId: svId,
        targetId: tvId,
        labels: new Map(),
        total: 0,
        impactCount: 0,
        flags: 0,
        rawEdges: [],
      };
      bundles.set(key, b);
    }
    b.total++;
    drawnRawEdges++;
    b.labels.set(e.label, (b.labels.get(e.label) ?? 0) + 1);
    b.rawEdges.push(e);
    if (impactPairSet.has(`${e.source}\0${e.target}`)) b.impactCount++;
    const sr = slotRegion[si];
    const tr = slotRegion[ti];
    if (sr !== tr && appMap.has(sr) && appMap.has(tr)) b.flags |= EDGE_FLAG_CROSS_SERVICE;
    if (sr === SHARED_REGION || tr === SHARED_REGION) b.flags |= EDGE_FLAG_SHARED;
    if (sr === PACKAGES_REGION || tr === PACKAGES_REGION) b.flags |= EDGE_FLAG_PACKAGES;
    if (isStructuralEdgeLabel(e.label)) b.flags |= EDGE_FLAG_STRUCTURAL;
    if (e.label === 'calls_service' || e.label === 'imports_from') b.flags |= EDGE_FLAG_SYNTHETIC;
  }

  lastViewEdgeRaw = new Map();
  const bundleList = [...bundles.values()];
  for (const b of bundleList) {
    lastViewEdgeRaw.set(`${b.sourceId}\0${b.targetId}`, b.rawEdges);
  }

  // --- Hierarchical Deterministic Weighted Layout ----------------------------------------------
  const layoutT0 = performance.now();
  let layoutStable = true;

  // Identify active regions in deterministic order
  const activeRegionIds = new Set<string>();
  for (const vn of viewNodesList) activeRegionIds.add(vn.regionId);
  const regionList = [...activeRegionIds].sort((a, b) => {
    const aApp = appMap.has(a) ? 0 : a === SHARED_REGION ? 1 : a === PACKAGES_REGION ? 2 : 3;
    const bApp = appMap.has(b) ? 0 : b === SHARED_REGION ? 1 : b === PACKAGES_REGION ? 2 : 3;
    if (aApp !== bApp) return aApp - bApp;
    return (regionStats.get(b)?.nodeCount ?? 0) - (regionStats.get(a)?.nodeCount ?? 0) || a.localeCompare(b);
  });
  const regionIdxMap = new Map<string, number>();
  regionList.forEach((id, idx) => regionIdxMap.set(id, idx));
  lastRegionIndex = regionIdxMap;
  const R = regionList.length;

  // Group view nodes by region -> section
  const sectionsByRegion = Array.from({ length: R }, () => new Map<string, { label: string; indices: number[] }>());
  for (let i = 0; i < V; i++) {
    const vn = viewNodesList[i];
    const rIdx = regionIdxMap.get(vn.regionId)!;
    const map = sectionsByRegion[rIdx];
    let sec = map.get(vn.sectionKey);
    if (!sec) {
      sec = { label: vn.sectionLabel, indices: [] };
      map.set(vn.sectionKey, sec);
    }
    sec.indices.push(i);
  }

  // Degree per view node
  const viewDeg = new Uint32Array(V);
  for (const b of bundleList) {
    viewDeg[b.sourceIdx] += b.total;
    viewDeg[b.targetIdx] += b.total;
  }

  // Layout inside each region: local section offsets + local node offsets
  const localPos = new Float32Array(V * 2);
  const regionRadii = new Float32Array(R);
  const regionPriority = new Float64Array(R);
  const regionSectionDisks: Array<Array<{ key: string; label: string; disk: Disk; indices: number[] }>> = [];
  const regionLinks: Links = emptyLinks(R);

  for (const b of bundleList) {
    const ra = regionIdxMap.get(viewNodesList[b.sourceIdx].regionId)!;
    const rb = regionIdxMap.get(viewNodesList[b.targetIdx].regionId)!;
    if (ra !== rb) {
      const w = b.rawEdges.reduce((acc, e) => acc + edgeWeightForLayout(e.label), 0);
      addLink(regionLinks, ra, rb, w);
    }
  }

  for (let rIdx = 0; rIdx < R; rIdx++) {
    const regId = regionList[rIdx];
    const secEntries = [...sectionsByRegion[rIdx].entries()].sort((a, b) =>
      b[1].indices.length - a[1].indices.length || a[0].localeCompare(b[0])
    );
    const S = secEntries.length;
    regionPriority[rIdx] = (appMap.has(regId) ? 1e6 : 0) + (regionStats.get(regId)?.nodeCount ?? 0);

    if (S === 0) {
      regionRadii[rIdx] = 56;
      regionSectionDisks.push([]);
      continue;
    }

    const secMap = new Map<string, number>();
    secEntries.forEach(([k], idx) => secMap.set(k, idx));
    const secLinks = emptyLinks(S);
    for (const b of bundleList) {
      const va = viewNodesList[b.sourceIdx];
      const vb = viewNodesList[b.targetIdx];
      if (va.regionId !== regId || vb.regionId !== regId) continue;
      const sa = secMap.get(va.sectionKey)!;
      const sb = secMap.get(vb.sectionKey)!;
      if (sa !== sb) addLink(secLinks, sa, sb, b.total);
    }

    const secRadii = new Float32Array(S);
    const secPri = new Float64Array(S);
    const existingSecDisks: Array<Disk | undefined> = new Array(S);
    const secNodeLocalOffsets: Array<Map<number, { x: number; y: number }>> = new Array(S);

    for (let sIdx = 0; sIdx < S; sIdx++) {
      const [secKey, secData] = secEntries[sIdx];
      const idxs = secData.indices;
      secPri[sIdx] = idxs.length;

      // Internal link weights inside this section
      const M = idxs.length;
      const localSlotMap = new Map<number, number>();
      idxs.forEach((vIdx, k) => localSlotMap.set(vIdx, k));
      const leafLinks = M <= 2500 ? emptyLinks(M) : null;
      const leafPri = new Float64Array(M);
      for (let k = 0; k < M; k++) {
        const vn = viewNodesList[idxs[k]];
        leafPri[k] = (vn.isAnchor ? 1e5 : 0) + viewDeg[idxs[k]] + Math.log1p(vn.members.size);
      }
      if (leafLinks) {
        for (const b of bundleList) {
          const ka = localSlotMap.get(b.sourceIdx);
          const kb = localSlotMap.get(b.targetIdx);
          if (ka !== undefined && kb !== undefined) addLink(leafLinks, ka, kb, b.total);
        }
      }

      const order = relationshipOrder(M, leafLinks, leafPri);
      const orderedViewIndices = Array.from(order, (k) => idxs[k]);
      const spacing = M > 1500 ? 11 : M > 250 ? 14 : V <= 900 ? 30 : 18;
      const spiral = spiralPositions(orderedViewIndices, spacing, (vIdx) => hash01(viewNodesList[vIdx].id));
      secNodeLocalOffsets[sIdx] = spiral;

      const r = M === 1 ? 26 : Math.max(30, spacing * Math.sqrt(M) + 20);
      secRadii[sIdx] = r;
      const cached = sectionOffsets.get(secKey);
      if (cached) existingSecDisks[sIdx] = { x: cached.x, y: cached.y, r };
    }

    const hasAllCachedSec = !req.resetLayout && existingSecDisks.every((d) => d !== undefined);
    const secDisks = packDisks(
      S,
      secRadii,
      secLinks,
      secPri,
      hasAllCachedSec ? existingSecDisks : (existingSecDisks.some(Boolean) ? existingSecDisks : null),
      {
        gap: S > 40 ? 16 : 26,
        relaxIterations: S <= 60 ? 22 : 6,
        attraction: 0.14,
        idealFor: (si, posOf) => neighbourIdeal(secLinks, si, posOf, S),
      },
    );

    const regSections: Array<{ key: string; label: string; disk: Disk; indices: number[] }> = [];
    for (let sIdx = 0; sIdx < S; sIdx++) {
      const [secKey, secData] = secEntries[sIdx];
      const d = secDisks[sIdx];
      sectionOffsets.set(secKey, d);
      regSections.push({ key: secKey, label: secData.label, disk: d, indices: secData.indices });
      const offsets = secNodeLocalOffsets[sIdx];
      for (const vIdx of secData.indices) {
        const pt = offsets.get(vIdx) ?? { x: 0, y: 0 };
        localPos[vIdx * 2] = d.x + pt.x;
        localPos[vIdx * 2 + 1] = d.y + pt.y;
      }
    }
    regionSectionDisks.push(regSections);
    regionRadii[rIdx] = Math.max(64, boundingRadius(secDisks) + 28);
  }

  // Global packing of application / shared / structure territories
  const existingRegDisks: Array<Disk | undefined> = new Array(R);
  for (let rIdx = 0; rIdx < R; rIdx++) {
    const cached = regionCenters.get(regionList[rIdx]);
    if (cached) existingRegDisks[rIdx] = { x: cached.x, y: cached.y, r: regionRadii[rIdx] };
  }
  const regDisks = R > 0
    ? packDisks(
        R,
        regionRadii,
        regionLinks,
        regionPriority,
        existingRegDisks.some(Boolean) && !req.resetLayout ? existingRegDisks : null,
        {
          gap: Math.max(70, Math.min(180, Math.sqrt(Math.max(100, V)) * 2.4)),
          relaxIterations: 48,
          attraction: 0.18,
          idealFor: (ri, posOf) => neighbourIdeal(regionLinks, ri, posOf, R),
        },
      )
    : [];

  // Orient the long axis of the first service layout to the canvas.
  // Never rotate a live graph when files change or the viewport resizes.
  if (R > 1 && !existingRegDisks.some(Boolean)) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const d of regDisks) {
      minX = Math.min(minX, d.x - d.r);
      minY = Math.min(minY, d.y - d.r);
      maxX = Math.max(maxX, d.x + d.r);
      maxY = Math.max(maxY, d.y + d.r);
    }
    if ((maxX - minX > maxY - minY) !== req.landscape) {
      for (const d of regDisks) [d.x, d.y] = [d.y, d.x];
    }
  }

  for (let rIdx = 0; rIdx < R; rIdx++) {
    regionCenters.set(regionList[rIdx], regDisks[rIdx]);
  }

  // Populate final world coordinates (preserving already-placed raw positions across incremental updates!)
  const positions = new Float32Array(V * 2);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < V; i++) {
    const vn = viewNodesList[i];
    const rIdx = regionIdxMap.get(vn.regionId)!;
    const rc = regDisks[rIdx] ?? { x: 0, y: 0, r: 60 };
    const cached = !req.resetLayout && placedNodes.get(vn.id);
    let x: number;
    let y: number;
    if (cached) {
      x = cached.x;
      y = cached.y;
    } else {
      x = rc.x + localPos[i * 2];
      y = rc.y + localPos[i * 2 + 1];
      placedNodes.set(vn.id, { x, y });
      layoutStable = false;
    }
    positions[i * 2] = x;
    positions[i * 2 + 1] = y;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }

  // Build organic contour territory washes (`RegionView[]` + `SectionView[]`)
  const sectionsOut: SectionView[] = [];
  const regionsOut: RegionView[] = [];

  for (let rIdx = 0; rIdx < R; rIdx++) {
    const regId = regionList[rIdx];
    const rc = regDisks[rIdx] ?? { x: 0, y: 0, r: 80 };
    const app = appMap.get(regId);
    const stats = regionStats.get(regId) ?? { nodeCount: 0, fileCount: 0 };
    const regSections = regionSectionDisks[rIdx] ?? [];

    let visibleInRegion = 0;
    let impactedInRegion = 0;
    let anchorIdx = -1;
    const memberDisks: Disk[] = [];

    for (const sec of regSections) {
      let sx = 0;
      let sy = 0;
      let sCount = 0;
      let sAnchor = -1;
      let sAgg = -1;
      for (const vIdx of sec.indices) {
        visibleInRegion++;
        const vn = viewNodesList[vIdx];
        const vx = positions[vIdx * 2];
        const vy = positions[vIdx * 2 + 1];
        sx += vx;
        sy += vy;
        sCount++;
        if (vn.kind === VIEW_KIND_SECTION) sAgg = vIdx;
        if (vn.isAnchor) {
          sAnchor = vIdx;
          if (anchorIdx < 0 || vn.type === 'application') anchorIdx = vIdx;
        }
        if (req.impact) {
          for (const rs of vn.members) {
            if (impactByRawId.has(rawSlotList[rs].id)) { impactedInRegion++; break; }
          }
        }
      }
      const cx = sCount ? sx / sCount : rc.x + sec.disk.x;
      const cy = sCount ? sy / sCount : rc.y + sec.disk.y;
      memberDisks.push({ x: cx - rc.x, y: cy - rc.y, r: Math.max(24, sec.disk.r) });
      sectionsOut.push({
        index: sectionsOut.length,
        key: sec.key,
        label: sec.label,
        region: rIdx,
        x: cx,
        y: cy,
        radius: sec.disk.r,
        count: sCount,
        anchor: sAnchor,
        aggregate: sAgg,
        expanded: expandedSet.has(`sec:${sec.key}`),
      });
    }

    // Smooth organic union field contours relative to region center
    const field = memberDisks.length > 0
      ? unionField(memberDisks, 14, 72, 42)
      : { nx: 0, ny: 0, cell: 14, x0: 0, y0: 0, values: new Float32Array(0) };
    const levels: RegionLevel[] = memberDisks.length > 0
      ? [
          { t: 44, alpha: 0.25, loops: contourLoops(field, 44, 24, true) },
          { t: 18, alpha: 0.45, loops: contourLoops(field, 18, 24, true) },
          { t: 0, alpha: 0.72, loops: contourLoops(field, 0, 24, true) },
        ].filter((l) => l.loops.length > 0)
      : [];

    const pad = rc.r + 56;
    const rMinX = Number.isFinite(field.x0) && field.nx > 0 ? rc.x + field.x0 : rc.x - pad;
    const rMinY = Number.isFinite(field.y0) && field.ny > 0 ? rc.y + field.y0 : rc.y - pad;
    const rMaxX = field.nx > 0 ? rc.x + field.x0 + field.nx * field.cell : rc.x + pad;
    const rMaxY = field.ny > 0 ? rc.y + field.y0 + field.ny * field.cell : rc.y + pad;

    // Fit the visible nodes, not the invisible padding of the glow field.
    // Keep space above service groups for their captions.
    if (app && visibleInRegion) minY = Math.min(minY, rMinY);

    const kind: RegionKind = app
      ? 'service'
      : regId === PACKAGES_REGION
        ? 'packages'
        : regId === STRUCTURE_REGION
          ? 'structure'
          : 'shared';

    regionsOut.push({
      index: rIdx,
      id: regId,
      kind,
      name: app?.name ?? (kind === 'shared' ? 'Shared Resources' : kind === 'packages' ? 'External Packages' : 'Workspace'),
      role: app?.kind ?? kind,
      tech: app?.framework ?? app?.language ?? null,
      root: app?.root ?? '',
      legacy: app?.legacy ?? false,
      primary: app?.primary ?? false,
      x: rc.x,
      y: rc.y,
      radius: rc.r,
      minX: rMinX,
      minY: rMinY,
      maxX: rMaxX,
      maxY: rMaxY,
      nodeCount: stats.nodeCount,
      fileCount: stats.fileCount,
      visibleNodes: visibleInRegion,
      collapsed: collapsedSet.has(regId),
      hidden: hiddenSet.has(regId),
      isolated: isolatedId === regId,
      serviceIndex: serviceOrder.get(regId) ?? -1,
      hue: serviceHues.get(regId) ?? -1,
      impacted: impactedInRegion,
      selected: req.selected === regId || (app?.hubNodeId ? req.selected === app.hubNodeId : false),
      anchor: anchorIdx,
      levels,
    });
  }

  // --- Serialize Columnar TypedArrays (`ViewNodes` + `ViewEdges`) -----------------------------
  const sectionIdxByKey = new Map<string, number>();
  sectionsOut.forEach((s) => sectionIdxByKey.set(s.key, s.index));

  const typeDict: string[] = [];
  const typeToIdx = new Map<string, number>();
  const typeIdx = (t: string) => {
    let idx = typeToIdx.get(t);
    if (idx === undefined) {
      idx = typeDict.length;
      typeDict.push(t);
      typeToIdx.set(t, idx);
    }
    return idx;
  };

  const groupDict: string[] = [];
  const groupToIdx = new Map<string, number>();
  const groupIdx = (g: string) => {
    let idx = groupToIdx.get(g);
    if (idx === undefined) {
      idx = groupDict.length;
      groupDict.push(g);
      groupToIdx.set(g, idx);
    }
    return idx;
  };

  const labelDict: string[] = [];
  const labelToIdx = new Map<string, number>();
  const labelIdx = (l: string) => {
    let idx = labelToIdx.get(l);
    if (idx === undefined) {
      idx = labelDict.length;
      labelDict.push(l);
      labelToIdx.set(l, idx);
    }
    return idx;
  };

  const vIds = new Array<string>(V);
  const vNames = new Array<string>(V);
  const vKind = new Uint8Array(V);
  const vSlot = new Int32Array(V);
  const vType = new Uint8Array(V);
  const vGroup = new Uint8Array(V);
  const vRegion = new Int16Array(V);
  const vSection = new Int32Array(V);
  const vFlags = new Uint8Array(V);
  const vDegree = new Uint16Array(V);
  const vImpactHops = new Uint8Array(V);
  const vImpactCat = new Uint8Array(V);
  const vImpactClass = new Uint8Array(V);
  const vMembers = new Uint32Array(V);
  const vImpacted = new Uint32Array(V);

  for (let i = 0; i < V; i++) {
    const vn = viewNodesList[i];
    vIds[i] = vn.id;
    vNames[i] = vn.name;
    vKind[i] = vn.kind;
    vSlot[i] = vn.rawSlot;
    vType[i] = typeIdx(vn.type);
    vGroup[i] = groupIdx(vn.group);
    vRegion[i] = regionIdxMap.get(vn.regionId) ?? -1;
    vSection[i] = sectionIdxByKey.get(vn.sectionKey) ?? -1;

    let flags = 0;
    if (vn.isHub) flags |= NODE_FLAG_HUB;
    if (vn.isAnchor) flags |= NODE_FLAG_ANCHOR;
    if (vn.id === req.selected) flags |= NODE_FLAG_SELECTED;
    if (vn.nonProd) flags |= NODE_FLAG_NON_PRODUCTION;
    if (vn.shared) flags |= NODE_FLAG_SHARED;
    vFlags[i] = flags;
    vDegree[i] = Math.min(65535, viewDeg[i]);
    vMembers[i] = vn.members.size;

    // Impact Surface Classification (0..6 from protocol.ts)
    if (vn.regionId === STRUCTURE_REGION || vn.group === 'docs') vImpactClass[i] = 6;
    else if (vn.nonProd) {
      let anyTest = false;
      for (const rs of vn.members) if (slotCtxCat[rs] === 1) { anyTest = true; break; }
      vImpactClass[i] = anyTest ? 4 : 5;
    } else {
      let touchesShared = vn.shared;
      let touchesCross = false;
      for (const rs of vn.members) {
        if (slotShared[rs] || externalUsageBySlot[rs].size > 0) touchesShared = true;
        if (crossServiceTouch[rs]) touchesCross = true;
      }
      vImpactClass[i] = touchesShared && touchesCross ? 3 : touchesCross ? 2 : touchesShared ? 1 : 0;
    }

    // Active blast-radius hit info
    let minHops = 255;
    let bestCat = 0;
    let impactedCount = 0;
    if (req.impact) {
      if (vn.id === req.impact.selected) {
        minHops = 0;
      } else {
        for (const rs of vn.members) {
          const hit = impactByRawId.get(rawSlotList[rs].id);
          if (hit) {
            impactedCount++;
            if (hit.hops < minHops) {
              minHops = Math.min(254, hit.hops);
              bestCat = hit.category;
            }
          }
        }
      }
    }
    vImpactHops[i] = minHops;
    vImpactCat[i] = bestCat;
    vImpacted[i] = impactedCount;
  }

  const E = bundleList.length;
  const eSource = new Uint32Array(E);
  const eTarget = new Uint32Array(E);
  const eTotal = new Uint32Array(E);
  const ePrimary = new Uint16Array(E);
  const eLabelPtr = new Uint32Array(E + 1);
  const eFlags = new Uint8Array(E);
  const eImpact = new Uint32Array(E);

  let totalLabelPairs = 0;
  for (const b of bundleList) totalLabelPairs += b.labels.size;
  const eLabelIndex = new Uint16Array(totalLabelPairs);
  const eLabelCount = new Uint32Array(totalLabelPairs);

  let csrOffset = 0;
  for (let i = 0; i < E; i++) {
    const b = bundleList[i];
    eSource[i] = b.sourceIdx;
    eTarget[i] = b.targetIdx;
    eTotal[i] = b.total;
    eLabelPtr[i] = csrOffset;
    const sortedLabels = [...b.labels.entries()].sort((a, c) => c[1] - a[1]);
    ePrimary[i] = labelIdx(sortedLabels[0][0]);
    for (const [lbl, cnt] of sortedLabels) {
      eLabelIndex[csrOffset] = labelIdx(lbl);
      eLabelCount[csrOffset] = cnt;
      csrOffset++;
    }
    let flags = b.flags;
    if (b.total > 1 || viewNodesList[b.sourceIdx].isHub || viewNodesList[b.targetIdx].isHub) {
      flags |= EDGE_FLAG_AGGREGATE;
    }
    eFlags[i] = flags;
    eImpact[i] = b.impactCount;
  }
  eLabelPtr[E] = csrOffset;

  const nodesPayload: ViewNodes = {
    count: V,
    ids: vIds,
    names: vNames,
    kind: vKind,
    slot: vSlot,
    type: vType,
    group: vGroup,
    region: vRegion,
    section: vSection,
    flags: vFlags,
    degree: vDegree,
    impactHops: vImpactHops,
    impactCategory: vImpactCat,
    impactClass: vImpactClass,
    members: vMembers,
    impacted: vImpacted,
    positions,
  };

  const edgesPayload: ViewEdges = {
    count: E,
    source: eSource,
    target: eTarget,
    total: eTotal,
    primary: ePrimary,
    labelPtr: eLabelPtr,
    labelIndex: eLabelIndex,
    labelCount: eLabelCount,
    flags: eFlags,
    impact: eImpact,
  };

  const services: ServiceInfo[] = apps.map((a) => {
    const stats = regionStats.get(a.id) ?? { nodeCount: 0, fileCount: 0 };
    return {
      id: a.id,
      name: a.name,
      root: a.root,
      kind: a.kind,
      appType: a.appType,
      framework: a.framework,
      runtime: a.runtime,
      language: a.language,
      primary: a.primary,
      legacy: a.legacy,
      nodeCount: stats.nodeCount,
      fileCount: stats.fileCount,
      index: serviceOrder.get(a.id) ?? 0,
      hue: serviceHues.get(a.id) ?? 0,
    };
  });

  if (!Number.isFinite(minX)) {
    minX = -200; minY = -200; maxX = 200; maxY = 200;
  }

  return {
    kind: 'view',
    seq: req.seq,
    lod: req.lod,
    stats: {
      rawNodes: N,
      rawEdges: edgeList.length,
      directNodes: viewNodesList.filter((vn) => vn.kind === VIEW_KIND_RAW).length,
      hiddenEdges,
      internalEdges,
      drawnEdges: drawnRawEdges,
      bundles: E,
      layoutMs: Math.round(performance.now() - layoutT0),
      viewMs: Math.round(performance.now() - t0),
    },
    nodes: nodesPayload,
    edges: edgesPayload,
    regions: regionsOut,
    sections: sectionsOut,
    labels: labelDict,
    groups: groupDict,
    types: typeDict,
    aggregateIds,
    bounds: { minX, minY, maxX, maxY },
    services,
    layoutStable,
  };
}

// --- On-Demand Query Handlers ------------------------------------------------------------------

function toUnderlyingEdge(e: WeavexEdgeLite): UnderlyingEdge {
  const s = index.byId.get(e.source);
  const t = index.byId.get(e.target);
  const sOwner = s ? index.ownerOfNode(s) : null;
  const tOwner = t ? index.ownerOfNode(t) : null;
  const ev = e.evidence?.[0];
  const rawFile = ev?.file ?? e.file ?? null;
  // Never advertise a directory string ending in '/' as a clickable file:line link
  const file = rawFile && !rawFile.endsWith('/') ? rawFile : null;
  return {
    source: e.source,
    sourceName: s?.name ?? e.source,
    sourceType: s?.type ?? 'unknown',
    target: e.target,
    targetName: t?.name ?? e.target,
    targetType: t?.type ?? 'unknown',
    label: e.label,
    provenance: ev?.provenance ?? e.provenance ?? 'INFERRED',
    file,
    line: (ev?.line ?? e.line ?? null) as number | null,
    detail: ev?.detail ?? (typeof e.metadata?.detail === 'string' ? e.metadata.detail : null),
    method: typeof e.metadata?.method === 'string' ? e.metadata.method : null,
    url: typeof e.metadata?.url === 'string' ? e.metadata.url : null,
    crossService: Boolean(sOwner && tOwner && sOwner !== tOwner),
  };
}

function summarizeLabels(edges: WeavexEdgeLite[]): { labels: LabelCount[]; provenances: LabelCount[] } {
  const lc = new Map<string, number>();
  const pc = new Map<string, number>();
  for (const e of edges) {
    lc.set(e.label, (lc.get(e.label) ?? 0) + 1);
    const p = e.provenance || 'INFERRED';
    pc.set(p, (pc.get(p) ?? 0) + 1);
  }
  return {
    labels: [...lc.entries()].sort((a, b) => b[1] - a[1]).map(([label, count]) => ({ label, count })),
    provenances: [...pc.entries()].sort((a, b) => b[1] - a[1]).map(([label, count]) => ({ label, count })),
  };
}

function handleMembers(req: MembersRequest): MembersResponse {
  const list = lastViewEdgeRaw.get(`${req.source}\0${req.target}`) ?? [];
  const { labels, provenances } = summarizeLabels(list);
  const items = list.slice(req.offset, req.offset + req.limit).map(toUnderlyingEdge);
  const crossService = list.filter((e) => {
    const s = index.byId.get(e.source);
    const t = index.byId.get(e.target);
    const so = s ? index.ownerOfNode(s) : null;
    const to = t ? index.ownerOfNode(t) : null;
    return Boolean(so && to && so !== to);
  }).length;
  return {
    kind: 'members',
    seq: req.seq,
    source: req.source,
    target: req.target,
    total: list.length,
    labels,
    provenances,
    crossService,
    items,
  };
}

function handleServiceDetail(req: ServiceDetailRequest): ServiceDetailResponse {
  const outMap = new Map<string, { labels: Map<string, number>; total: number; crossService: boolean }>();
  const inMap = new Map<string, { labels: Map<string, number>; total: number; crossService: boolean }>();
  const sharedMap = new Map<string, { node: WeavexNode; labels: Map<string, number>; total: number }>();

  const bump = (m: Map<string, { labels: Map<string, number>; total: number; crossService: boolean }>, other: string, label: string, cross: boolean) => {
    let rec = m.get(other);
    if (!rec) m.set(other, rec = { labels: new Map(), total: 0, crossService: cross });
    rec.total++;
    rec.labels.set(label, (rec.labels.get(label) ?? 0) + 1);
  };

  for (const e of edgeList) {
    const s = index.byId.get(e.source);
    const t = index.byId.get(e.target);
    if (!s || !t) continue;
    const sr = regionOfNode(s, index.ownerOfNode(s));
    const tr = regionOfNode(t, index.ownerOfNode(t));
    if (sr === tr) continue;
    if (sr === req.service) {
      bump(outMap, tr, e.label, index.apps.some((a) => a.id === tr));
      if (tr === SHARED_REGION) {
        let rec = sharedMap.get(t.id);
        if (!rec) sharedMap.set(t.id, rec = { node: t, labels: new Map(), total: 0 });
        rec.total++;
        rec.labels.set(e.label, (rec.labels.get(e.label) ?? 0) + 1);
      }
    } else if (tr === req.service) {
      bump(inMap, sr, e.label, index.apps.some((a) => a.id === sr));
      if (sr === SHARED_REGION) {
        let rec = sharedMap.get(s.id);
        if (!rec) sharedMap.set(s.id, rec = { node: s, labels: new Map(), total: 0 });
        rec.total++;
        rec.labels.set(e.label, (rec.labels.get(e.label) ?? 0) + 1);
      }
    }
  }

  const toSummary = (m: typeof outMap) => [...m.entries()]
    .sort((a, b) => b[1].total - a[1].total)
    .map(([other, r]) => ({
      other,
      total: r.total,
      crossService: r.crossService,
      labels: [...r.labels.entries()].sort((a, b) => b[1] - a[1]).map(([label, count]) => ({ label, count })),
    }));

  const shared = [...sharedMap.values()]
    .sort((a, b) => b.total - a.total)
    .slice(0, 30)
    .map((r) => ({
      id: r.node.id,
      name: r.node.name,
      type: r.node.type,
      total: r.total,
      labels: [...r.labels.entries()].sort((a, b) => b[1] - a[1]).map(([label, count]) => ({ label, count })),
    }));

  return {
    kind: 'serviceDetail',
    seq: req.seq,
    service: req.service,
    out: toSummary(outMap),
    in: toSummary(inMap),
    shared,
  };
}

function handleSharedResources(req: SharedResourcesRequest): SharedResourcesResponse {
  const usage = new Map<string, { node: WeavexNode; users: Map<string, number> }>();
  const appSet = new Set(index.apps.map((a) => a.id));

  for (const e of edgeList) {
    const s = index.byId.get(e.source);
    const t = index.byId.get(e.target);
    if (!s || !t) continue;
    const sr = regionOfNode(s, index.ownerOfNode(s));
    const tr = regionOfNode(t, index.ownerOfNode(t));
    if (appSet.has(sr) && tr === SHARED_REGION) {
      let rec = usage.get(t.id);
      if (!rec) usage.set(t.id, rec = { node: t, users: new Map() });
      rec.users.set(sr, (rec.users.get(sr) ?? 0) + 1);
    } else if (appSet.has(tr) && sr === SHARED_REGION) {
      let rec = usage.get(s.id);
      if (!rec) usage.set(s.id, rec = { node: s, users: new Map() });
      rec.users.set(tr, (rec.users.get(tr) ?? 0) + 1);
    }
  }

  let list = [...usage.values()].map((rec) => ({
    id: rec.node.id,
    name: rec.node.name,
    type: rec.node.type,
    category: resourceCategory(rec.node.type).label,
    users: [...rec.users.entries()].sort((a, b) => b[1] - a[1]).map(([service, total]) => ({ service, total })),
  }));
  if (req.service) {
    list = list.filter((r) => r.users.some((u) => u.service === req.service));
  }
  list.sort((a, b) => b.users.length - a.users.length || a.name.localeCompare(b.name));
  return {
    kind: 'sharedResources',
    seq: req.seq,
    total: list.length,
    resources: list.slice(0, req.limit),
  };
}

function handlePairEdges(req: PairEdgesRequest): PairEdgesResponse {
  const matched: WeavexEdgeLite[] = [];
  for (const e of edgeList) {
    const s = index.byId.get(e.source);
    const t = index.byId.get(e.target);
    if (!s || !t) continue;
    const sr = regionOfNode(s, index.ownerOfNode(s));
    const tr = regionOfNode(t, index.ownerOfNode(t));
    if ((sr === req.a && tr === req.b) || (sr === req.b && tr === req.a)) {
      matched.push(e);
    }
  }
  const { labels } = summarizeLabels(matched);
  return {
    kind: 'pairEdges',
    seq: req.seq,
    a: req.a,
    b: req.b,
    total: matched.length,
    labels,
    items: matched.slice(0, req.limit).map(toUnderlyingEdge),
  };
}

// --- Message Loop -------------------------------------------------------------------------------

self.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  try {
    if (msg.kind === 'graph') {
      if (!msg.preserveLayout) {
        placedNodes.clear();
        regionCenters.clear();
        sectionOffsets.clear();
        serviceOrder.clear();
        serviceHues = new Map();
        nextServiceIndex = 0;
      }
      index.reset(msg.nodes as WeavexNode[], msg.edges as WeavexEdge[]);
      syncSlotsAndApps();
      return;
    }

    if (msg.kind === 'delta') {
      index.applyDelta({
        version: 0,
        baseVersion: 0,
        revision: 'WORKTREE',
        phase: 'complete',
        updatedAt: '',
        stats: null,
        unresolvedCount: 0,
        addedNodes: msg.addedNodes as WeavexNode[],
        updatedNodes: msg.updatedNodes as WeavexNode[],
        removedNodeIds: msg.removedNodeIds,
        addedEdges: msg.addedEdges as WeavexEdge[],
        removedEdges: msg.removedEdges,
      });
      for (const removed of msg.removedNodeIds) placedNodes.delete(removed);
      syncSlotsAndApps();
      return;
    }

    if (msg.kind === 'view') {
      const view = buildView(msg);
      const transfers: Transferable[] = [
        view.nodes.positions.buffer,
        view.nodes.kind.buffer,
        view.nodes.slot.buffer,
        view.nodes.type.buffer,
        view.nodes.group.buffer,
        view.nodes.region.buffer,
        view.nodes.section.buffer,
        view.nodes.flags.buffer,
        view.nodes.degree.buffer,
        view.nodes.impactHops.buffer,
        view.nodes.impactCategory.buffer,
        view.nodes.impactClass.buffer,
        view.nodes.members.buffer,
        view.nodes.impacted.buffer,
        view.edges.source.buffer,
        view.edges.target.buffer,
        view.edges.total.buffer,
        view.edges.primary.buffer,
        view.edges.labelPtr.buffer,
        view.edges.labelIndex.buffer,
        view.edges.labelCount.buffer,
        view.edges.flags.buffer,
        view.edges.impact.buffer,
      ];
      for (const r of view.regions) {
        for (const lvl of r.levels) {
          for (const loop of lvl.loops) transfers.push(loop.buffer);
        }
      }
      self.postMessage(view, { transfer: transfers });
      return;
    }

    if (msg.kind === 'members') {
      self.postMessage(handleMembers(msg));
      return;
    }

    if (msg.kind === 'serviceDetail') {
      self.postMessage(handleServiceDetail(msg));
      return;
    }

    if (msg.kind === 'sharedResources') {
      self.postMessage(handleSharedResources(msg));
      return;
    }

    if (msg.kind === 'pairEdges') {
      self.postMessage(handlePairEdges(msg));
      return;
    }
  } catch (err) {
    self.postMessage({
      kind: 'error',
      seq: 'seq' in msg ? msg.seq : 0,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
