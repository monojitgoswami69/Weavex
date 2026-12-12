import { createHash } from 'node:crypto';
import { sanitizeGraph, sanitizeString, sanitizeValue } from './sanitize.mjs';

const MAX_REQUESTS = 24;
const CONCURRENCY = 3;
const REQUEST_TIMEOUT_MS = 8_000;
const TOTAL_TIMEOUT_MS = 30_000;
const MAX_DEP_FACTS = 24;

// Architectural dependency edges that influence what a symbol does and therefore
// should invalidate its cached AI summary when the target changes.
const RELEVANT_DEPENDENCY_EDGES = new Set([
  'calls',
  'requests',
  'fetches',
  'submits_to',
  'handles',
  'reads_from',
  'writes_to',
  'deletes_from',
  'queries',
  'maps_to',
  'uses_type',
  'accepts_type',
  'returns_type',
  'renders',
  'uses_hook',
  'uses_store',
  'invokes_action',
  'publishes',
  'subscribes_to',
  'enqueues',
  'consumes',
  'intercepts',
  'protects',
  'injects',
]);

const cleanJson = (value) => JSON.stringify(value);
const digest = (value) => createHash('sha256').update(cleanJson(value)).digest('hex');

/** Strict allowlist of safe node metadata sent to optional AI endpoints or used for digesting. */
function baseFacts(node, graph) {
  if (!node) return {};
  return {
    id: node.id,
    name: node.name,
    type: node.type,
    kind: node.kind ?? null,
    file: node.file ?? null,
    fileHash: node.file ? graph.files?.[node.file] ?? null : null,
    line: node.line ?? null,
    endLine: node.endLine ?? null,
    className: node.className ?? null,
    method: node.method ?? null,
    path: node.path ?? null,
  };
}

function buildRelevantEdgeMap(graph, nodes) {
  const outgoing = new Map();
  for (const edge of graph.edges ?? []) {
    const label = String(edge.label ?? '').toLowerCase();
    if (!RELEVANT_DEPENDENCY_EDGES.has(label)) continue;
    if (!nodes.has(edge.source) || !nodes.has(edge.target)) continue;
    let list = outgoing.get(edge.source);
    if (!list) outgoing.set(edge.source, list = []);
    list.push({ target: edge.target, label });
  }
  return outgoing;
}

/**
 * Keep summaries from a previous graph only when the symbol, its file hash,
 * and its current architectural dependencies still match the summary's input digest.
 */
export function retainSummaries(graph, previous) {
  if (!Array.isArray(graph?.nodes) || !Array.isArray(graph?.edges)) return graph;
  sanitizeGraph(graph);
  // Only previous summaries and identities participate in reuse. Avoid
  // cloning the entire graph (including parser caches) for every edit.
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const oldNodes = new Map();
  for (const node of previous?.nodes ?? []) {
    if (typeof node.summary === 'string') oldNodes.set(sanitizeString(node.id), node);
  }
  for (const node of graph.nodes) {
    if (node.type === 'file') continue;
    const old = oldNodes.get(node.id);
    if (typeof node.summary !== 'string' && typeof old?.summary === 'string') node.summary = sanitizeString(old.summary);
    if (typeof node.summaryDigest !== 'string' && typeof old?.summaryDigest === 'string') node.summaryDigest = old.summaryDigest;
  }
  const outgoing = buildRelevantEdgeMap(graph, nodes);
  const { components, componentOf, order } = dependencyComponents(nodes, outgoing);
  for (const componentIndex of order) {
    const members = components[componentIndex];
    const internal = new Set(members);
    const internalFacts = members.map((id) => baseFacts(nodes.get(id), graph)).sort((a, b) => a.id.localeCompare(b.id));
    const external = dependencyFacts(members, internal, graph, nodes, componentOf, outgoing);
    const cyclic = members.length > 1 || hasSelfEdge(members[0], outgoing);
    for (const id of members) {
      const node = nodes.get(id);
      const expected = summaryInputDigest(node, graph, cyclic ? internalFacts : [], external);
      if (node.summaryDigest !== expected || typeof node.summary !== 'string' || !node.summary.trim()) {
        delete node.summary;
        delete node.summaryDigest;
      }
    }
  }
  return graph;
}

/**
 * Optionally enrich graph nodes with short descriptions. The payload contains
 * strictly allowlisted graph metadata only; it never includes source text or credentials.
 */
export async function enrich(graph, previous) {
  if (!Array.isArray(graph?.nodes) || !Array.isArray(graph?.edges)) return graph;
  retainSummaries(graph, previous);
  const endpoint = process.env.WEAVEX_AI_URL;
  const model = process.env.WEAVEX_AI_MODEL;
  if (!endpoint || !model) return graph;
  let parsedUrl;
  try { parsedUrl = new URL(endpoint); } catch { return graph; }
  if (!['http:', 'https:'].includes(parsedUrl.protocol) || !parsedUrl.pathname.includes('/chat/completions')) return graph;

  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const outgoing = buildRelevantEdgeMap(graph, nodes);
  const { components, componentOf, order } = dependencyComponents(nodes, outgoing);
  const controller = new AbortController();
  const totalTimer = setTimeout(() => controller.abort(new Error('Enrichment time budget exceeded')), TOTAL_TIMEOUT_MS);
  let remaining = MAX_REQUESTS;
  try {
    for (const componentIndex of order) {
      if (controller.signal.aborted || remaining <= 0) break;
      const members = components[componentIndex];
      const internal = new Set(members);
      const internalFacts = members.map((id) => baseFacts(nodes.get(id), graph)).sort((a, b) => a.id.localeCompare(b.id));
      const external = dependencyFacts(members, internal, graph, nodes, componentOf, outgoing);
      const cyclic = members.length > 1 || hasSelfEdge(members[0], outgoing);
      const pending = [];
      for (const id of members) {
        const node = nodes.get(id);
        if (node.type === 'file') continue;
        if (typeof node.summary === 'string' && node.summary.trim() && node.summaryDigest === summaryInputDigest(node, graph, cyclic ? internalFacts : [], external)) continue;
        pending.push(node);
      }
      if (!pending.length) continue;
      const allowed = pending.slice(0, remaining);
      remaining -= allowed.length;
      for (let offset = 0; offset < allowed.length; offset += CONCURRENCY) {
        if (controller.signal.aborted) break;
        const batch = allowed.slice(offset, offset + CONCURRENCY);
        const results = await Promise.all(batch.map(async (node) => {
          const inputDigest = summaryInputDigest(node, graph, cyclic ? internalFacts : [], external);
          try {
            const summary = await requestSummary(node, graph, internalFacts, external, model, endpoint, controller.signal);
            return { node, inputDigest, summary };
          } catch (error) {
            return { node, error };
          }
        }));
        for (const result of results) {
          if (result.summary) {
            result.node.summary = sanitizeString(result.summary);
            result.node.summaryDigest = result.inputDigest;
          } else if (result.error && result.error.name !== 'AbortError' && !controller.signal.aborted) {
            graph.diagnostics ??= [];
            graph.diagnostics.push({ kind: 'enrichment', node: result.node.id, message: 'AI summary request failed' });
          }
        }
      }
    }
  } finally {
    clearTimeout(totalTimer);
  }
  return graph;
}

async function requestSummary(node, graph, internalFacts, externalFacts, model, endpoint, totalSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Enrichment request timed out')), REQUEST_TIMEOUT_MS);
  const abort = () => controller.abort(totalSignal.reason);
  if (totalSignal.aborted) abort();
  else totalSignal.addEventListener('abort', abort, { once: true });
  const metadata = baseFacts(node, graph);
  const payload = {
    model,
    temperature: 0.2,
    max_tokens: 120,
    messages: [
      { role: 'system', content: 'Write one concise factual description of a code symbol from the supplied graph metadata. State behavior only when supported by the metadata or dependency summaries. Do not invent implementation details.' },
      { role: 'user', content: cleanJson(sanitizeValue({ symbol: metadata, dependencies: externalFacts, cycleMembers: internalFacts })) },
    ],
  };
  try {
    const headers = { 'content-type': 'application/json' };
    const key = process.env.WEAVEX_AI_KEY;
    if (key) headers.authorization = `Bearer ${key}`;
    const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal });
    if (!response.ok) throw new Error(`AI endpoint returned ${response.status}`);
    const body = await response.json();
    const text = body?.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text.trim()) throw new Error('AI endpoint returned no summary');
    return text.trim().slice(0, 600);
  } finally {
    clearTimeout(timer);
    totalSignal.removeEventListener('abort', abort);
  }
}

function dependencyFacts(members, internal, graph, nodes, componentOf, outgoing) {
  const found = new Map();
  for (const id of members) {
    for (const { target: targetId, label } of outgoing.get(id) ?? []) {
      if (internal.has(targetId)) continue;
      const target = nodes.get(targetId);
      if (!target) continue;
      const existing = found.get(target.id);
      if (existing) {
        if (!existing.relations.includes(label)) existing.relations.push(label);
        continue;
      }
      found.set(target.id, {
        ...baseFacts(target, graph),
        relations: [label],
        summary: target.summary ?? null,
        component: componentOf.get(target.id),
      });
    }
  }
  return [...found.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, MAX_DEP_FACTS);
}

function summaryInputDigest(node, graph, internalFacts, externalFacts) {
  return digest({ symbol: baseFacts(node, graph), cycleMembers: internalFacts, dependencies: externalFacts });
}

function hasSelfEdge(id, outgoing) {
  return (outgoing.get(id) ?? []).some((item) => item.target === id);
}

// Tarjan SCCs make cyclic dependency graphs finite. The returned component order
// visits dependencies before dependents so cached or freshly generated summaries
// are available when downstream consumers are processed.
function dependencyComponents(nodes, outgoing) {
  const adjacency = new Map([...nodes.keys()].map((id) => [id, []]));
  for (const [source, list] of outgoing.entries()) {
    if (!adjacency.has(source)) continue;
    const targets = [...new Set(list.map(item => item.target))].sort();
    adjacency.set(source, targets);
  }
  let nextIndex = 0;
  const index = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const components = [];
  const visit = (id) => {
    index.set(id, nextIndex); low.set(id, nextIndex++); stack.push(id); onStack.add(id);
    for (const target of adjacency.get(id) ?? []) {
      if (!index.has(target)) { visit(target); low.set(id, Math.min(low.get(id), low.get(target))); }
      else if (onStack.has(target)) low.set(id, Math.min(low.get(id), index.get(target)));
    }
    if (low.get(id) === index.get(id)) {
      const component = [];
      let member;
      do { member = stack.pop(); onStack.delete(member); component.push(member); } while (member !== id);
      components.push(component.sort());
    }
  };
  for (const id of [...nodes.keys()].sort()) if (!index.has(id)) visit(id);
  const componentOf = new Map();
  components.forEach((component, i) => component.forEach((id) => componentOf.set(id, i)));
  const visited = new Set();
  const order = [];
  const visitComponent = (componentIndex) => {
    if (visited.has(componentIndex)) return;
    visited.add(componentIndex);
    for (const id of components[componentIndex]) for (const target of adjacency.get(id) ?? []) {
      const dep = componentOf.get(target);
      if (dep !== componentIndex) visitComponent(dep);
    }
    order.push(componentIndex);
  };
  for (let i = 0; i < components.length; i++) visitComponent(i);
  return { components, componentOf, order };
}
