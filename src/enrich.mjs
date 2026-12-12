import { createHash } from 'node:crypto';

const MAX_REQUESTS = 24;
const CONCURRENCY = 3;
const REQUEST_TIMEOUT_MS = 8_000;
const TOTAL_TIMEOUT_MS = 30_000;
const cleanJson = (value) => JSON.stringify(value);
const digest = (value) => createHash('sha256').update(cleanJson(value)).digest('hex');

/**
 * Keep summaries from a previous graph only when the symbol, its file hash,
 * and its current call dependencies still match the summary's input digest.
 */
export function retainSummaries(graph, previous) {
  if (!Array.isArray(graph?.nodes) || !Array.isArray(graph?.edges)) return graph;
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const oldNodes = new Map((previous?.nodes ?? []).map((node) => [node.id, node]));
  for (const node of graph.nodes) {
    if (node.type === 'file') continue;
    const old = oldNodes.get(node.id);
    if (typeof node.summary !== 'string' && typeof old?.summary === 'string') node.summary = old.summary;
    if (typeof node.summaryDigest !== 'string' && typeof old?.summaryDigest === 'string') node.summaryDigest = old.summaryDigest;
  }
  const { components, componentOf, order } = callComponents(graph, nodes);
  for (const componentIndex of order) {
    const members = components[componentIndex];
    const internal = new Set(members);
    const internalFacts = members.map((id) => baseFacts(nodes.get(id), graph)).sort((a, b) => a.id.localeCompare(b.id));
    const external = dependencyFacts(members, internal, graph, nodes, componentOf);
    const cyclic = members.length > 1 || hasSelfEdge(members[0], graph);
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
 * graph facts only; it never includes source text or credentials.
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
  const { components, componentOf, order } = callComponents(graph, nodes);
  const controller = new AbortController();
  const totalTimer = setTimeout(() => controller.abort(new Error('Enrichment time budget exceeded')), TOTAL_TIMEOUT_MS);
  let remaining = MAX_REQUESTS;
  try {
    for (const componentIndex of order) {
      if (controller.signal.aborted || remaining <= 0) break;
      const members = components[componentIndex];
      const internal = new Set(members);
      const internalFacts = members.map((id) => baseFacts(nodes.get(id), graph)).sort((a, b) => a.id.localeCompare(b.id));
      const external = dependencyFacts(members, internal, graph, nodes, componentOf);
      const cyclic = members.length > 1 || hasSelfEdge(members[0], graph);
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
            result.node.summary = result.summary;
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
      { role: 'user', content: cleanJson({ symbol: metadata, dependencies: externalFacts, cycleMembers: internalFacts }) },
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

function baseFacts(node, graph) {
  if (!node) return {};
  return {
    id: node.id,
    name: node.name,
    type: node.type,
    file: node.file,
    fileHash: node.file ? graph.files?.[node.file] ?? null : null,
    line: node.line ?? null,
    endLine: node.endLine ?? null,
    className: node.className ?? null,
  };
}

function dependencyFacts(members, internal, graph, nodes, componentOf) {
  const found = new Map();
  for (const id of members) for (const edge of graph.edges) {
    if (edge.label !== 'calls' || edge.source !== id || internal.has(edge.target)) continue;
    const target = nodes.get(edge.target);
    if (!target) continue;
    found.set(target.id, {
      ...baseFacts(target, graph),
      summary: target.summary ?? null,
      component: componentOf.get(target.id),
    });
  }
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function summaryInputDigest(node, graph, internalFacts, externalFacts) {
  return digest({ symbol: baseFacts(node, graph), cycleMembers: internalFacts, dependencies: externalFacts });
}

function hasSelfEdge(id, graph) {
  return graph.edges.some((edge) => edge.label === 'calls' && edge.source === id && edge.target === id);
}

// Tarjan SCCs make cyclic calls finite. The returned component order visits
// callees before callers, so cached or freshly generated dependency summaries
// are available when their callers are processed.
function callComponents(graph, nodes) {
  const adjacency = new Map([...nodes.keys()].map((id) => [id, []]));
  for (const edge of graph.edges) if (edge.label === 'calls' && adjacency.has(edge.source) && adjacency.has(edge.target)) adjacency.get(edge.source).push(edge.target);
  for (const list of adjacency.values()) list.sort();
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
