// Weavex engineering-memory orchestration: opt-in Geniffy config, incremental graph sync,
// task-context recall (Geniffy recall + local graph validation), outcome/handover recording,
// and graph-aware freshness. The local deterministic graph is always the structural truth;
// Geniffy is an OPTIONAL online layer. Everything here degrades safely to offline/local when
// memory is disabled, unconfigured, or Geniffy is unavailable. No secrets are stored or logged.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { buildRepresentations, labelName } from './memory-representations.mjs';
import { clientFromEnv, deriveSpaceName, isValidSpaceName, GeniffyError } from './geniffy.mjs';

const CONFIG_KEY = 'memory_config';
const MANIFEST_KEY = 'memory_manifest';
const sha = (t) => createHash('sha256').update(String(t)).digest('hex');

export function loadMemoryConfig(store) {
  return store.getMeta(CONFIG_KEY) ?? { enabled: false };
}
export function saveMemoryConfig(store, config) {
  store.setMeta(CONFIG_KEY, config);
}
export function loadManifest(store) {
  return store.getMeta(MANIFEST_KEY) ?? { records: {}, lastSyncAt: null, lastSyncRevision: null };
}
export function saveManifest(store, manifest) {
  store.setMeta(MANIFEST_KEY, manifest);
}

export function remoteUrl(root) {
  try {
    return execFileSync('git', ['-C', root, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}
export function repoIdFor(root) {
  return sha(remoteUrl(root) || resolve(root)).slice(0, 16);
}
export function projectName(root) {
  return basename(resolve(root)) || 'repository';
}

/** What may leave the device when memory is enabled (shown at setup; opt-in required). */
export const EGRESS_NOTICE = [
  'Enabling Weavex memory sends DERIVED, CONCISE text descriptions to your Geniffy project space:',
  '  • repository/service overviews, API route descriptions, important function/class signatures',
  '  • existing docstrings/comments, verified relationships, data/queue resources, test associations',
  '  • engineering memories you explicitly record (decisions, failed approaches, fixes, handovers)',
  'NOT sent: full source files, the .weavex graph database, Git history, secrets, or your API key.',
  'The API key stays in the GENIFFY_API_KEY environment variable and is never written to disk or logs.',
  'Data is isolated to one Geniffy space per project. Disable anytime; local analysis works offline.',
].join('\n');

/**
 * Opt-in setup. Requires explicit consent (--yes) and a key in the environment. Never persists
 * the key. Returns the saved config (no secret) or a dry-run preview.
 */
export function setupMemory({ root, store, space, project, yes = false, dryRun = false, env = process.env }) {
  const repoId = repoIdFor(root);
  const chosenSpace = space || deriveSpaceName(remoteUrl(root) || resolve(root));
  const chosenProject = project || projectName(root);
  if (!isValidSpaceName(chosenSpace)) {
    return { ok: false, error: `Invalid space name "${chosenSpace}". Use letters, digits, . _ @ + - (<=128 chars), starting with a letter/digit/+.` };
  }
  const keyPresent = typeof env.GENIFFY_API_KEY === 'string' && env.GENIFFY_API_KEY.length > 0;
  if (dryRun) {
    return { ok: true, dryRun: true, space: chosenSpace, project: chosenProject, repoId, keyPresent, egress: EGRESS_NOTICE };
  }
  if (!yes) {
    return { ok: false, error: 'Memory is opt-in. Re-run with --yes to consent to sending derived descriptions to Geniffy.', egress: EGRESS_NOTICE, space: chosenSpace, project: chosenProject, keyPresent };
  }
  if (!keyPresent) {
    return { ok: false, error: 'GENIFFY_API_KEY is not set in the environment. Create a key at https://geniffy.com/app/keys and export it (never commit it). Config not enabled.', space: chosenSpace, project: chosenProject };
  }
  const config = {
    enabled: true,
    space: chosenSpace,
    project: chosenProject,
    repoId,
    apiBase: env.GENIFFY_API_BASE || undefined,
    createdAt: new Date().toISOString(),
    lastSyncAt: null,
    lastSyncRevision: null,
  };
  saveMemoryConfig(store, config);
  return { ok: true, config, egress: EGRESS_NOTICE };
}

/** Status without ever exposing the key. Optionally probes connectivity when a client exists. */
export async function memoryStatus({ root, store, client, probe = false }) {
  const config = loadMemoryConfig(store);
  const manifest = loadManifest(store);
  const keyPresent = typeof process.env.GENIFFY_API_KEY === 'string' && process.env.GENIFFY_API_KEY.length > 0;
  const recordCount = Object.keys(manifest.records ?? {}).length;
  const status = {
    configured: Boolean(config.space),
    enabled: Boolean(config.enabled),
    space: config.space ?? null,
    project: config.project ?? null,
    keyPresent,
    recordCount,
    lastSyncAt: manifest.lastSyncAt ?? config.lastSyncAt ?? null,
    lastSyncRevision: manifest.lastSyncRevision ?? config.lastSyncRevision ?? null,
    connectivity: null,
  };
  if (probe && client) {
    try {
      const ping = await client.ping();
      status.connectivity = { ok: true, latencyMs: ping.latencyMs, plan: ping.plan };
    } catch (err) {
      status.connectivity = { ok: false, code: err.code ?? null, status: err.status ?? null, message: err.message, requestId: err.requestId ?? null };
    }
  } else if (probe && !client) {
    status.connectivity = { ok: false, code: 'not_configured', message: keyPresent ? 'Memory disabled or no space configured.' : 'GENIFFY_API_KEY not set; offline/local mode.' };
  }
  return status;
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * Incremental sync of graph representations to Geniffy. Uploads only new/changed records
 * (external_id → same source updated), deletes removed entities, keeps a local manifest of
 * ids+hashes (no secrets), reports failed/pending, and resumes safely. Bounded readiness wait.
 */
export async function syncMemory({ root, store, graph, client, dryRun = false, wait = 0, onProgress }) {
  const config = loadMemoryConfig(store);
  const manifest = loadManifest(store);
  const repoId = config.repoId || repoIdFor(root);
  const project = config.project || projectName(root);
  const records = buildRepresentations(graph, { repoId, project });
  const current = new Map(records.map((r) => [r.external_id, r]));
  const prev = manifest.records ?? {};
  const added = [];
  const updated = [];
  const removed = [];
  let unchanged = 0;
  for (const [id, r] of current) {
    if (!prev[id]) added.push(r);
    else if (prev[id].hash !== r.hash) updated.push(r);
    else unchanged += 1;
  }
  // Only structural graph representations are diffed/deleted here. Recorded engineering memories
  // (decision/fix/failed_approach/risk/handover, flagged memory:true) are historical knowledge and
  // MUST survive re-sync even though they are not part of buildRepresentations(graph).
  for (const id of Object.keys(prev)) if (!current.has(id) && !prev[id]?.memory) removed.push(id);

  if (dryRun) {
    return {
      dryRun: true, total: records.length,
      added: added.length, updated: updated.length, deleted: removed.length, unchanged,
      preview: records.slice(0, 25).map((r) => ({ external_id: r.external_id, title: r.title, labels: r.labels, chars: r.text.length })),
    };
  }
  if (!client) {
    return { error: 'Geniffy is not configured/enabled or GENIFFY_API_KEY is missing; nothing was uploaded. Local graph is unaffected.', total: records.length, added: 0, updated: 0, deleted: 0, unchanged };
  }

  const failed = [];
  const uploadedSourceIds = [];
  const toUpload = [...added, ...updated];
  let done = 0;
  for (const batch of chunk(toUpload, 100)) {
    const items = batch.map((r) => ({ text: r.text, title: r.title, external_id: r.external_id, labels: r.labels }));
    let res;
    try {
      res = await client.addBatch(items);
    } catch (err) {
      for (const r of batch) failed.push({ external_id: r.external_id, error: err.message, code: err.code ?? null });
      onProgress?.({ phase: 'upload', done, total: toUpload.length, failed: failed.length });
      continue;
    }
    const results = res?.results ?? [];
    for (let i = 0; i < batch.length; i += 1) {
      const r = batch[i];
      // Map by the API's per-item `index` when present (results may be reordered/partial);
      // fall back to position for mocks that omit index.
      const item = results.find((x) => x && x.index === i) ?? results[i];
      const sourceId = item?.source?.id ?? item?.id ?? null;
      if (item?.error || (!sourceId && res?.failed > 0 && !item?.source)) {
        failed.push({ external_id: r.external_id, error: item?.error?.message || item?.error || 'batch item failed', code: item?.error?.code ?? null });
        continue;
      }
      manifest.records[r.external_id] = {
        external_id: r.external_id, hash: r.hash, sourceId, kind: r.kind, file: r.file, title: r.title,
        nodeId: r.nodeId, nodeHash: r.nodeHash, refs: r.refs, updatedAt: new Date().toISOString(),
      };
      if (sourceId) uploadedSourceIds.push(sourceId);
    }
    done += batch.length;
    onProgress?.({ phase: 'upload', done, total: toUpload.length, failed: failed.length });
  }

  let deleted = 0;
  for (const id of removed) {
    try {
      await client.deleteSource({ external_id: id });
      delete manifest.records[id];
      deleted += 1;
    } catch (err) {
      if (err.code === 'not_found' || err.status === 404) { delete manifest.records[id]; deleted += 1; }
      else failed.push({ external_id: id, error: err.message, code: err.code ?? null, phase: 'delete' });
    }
  }

  // Bounded readiness wait (never hangs): wait up to `wait` seconds total across uploaded sources.
  let learned = 0;
  let pending = 0;
  if (wait > 0 && uploadedSourceIds.length) {
    const deadline = Date.now() + wait * 1000;
    for (const sourceId of uploadedSourceIds) {
      const remaining = Math.ceil((deadline - Date.now()) / 1000);
      if (remaining <= 0) { pending += 1; continue; }
      try {
        const res = await client.waitSource(sourceId, Math.min(remaining, 50));
        const st = res?.source?.status ?? res?.status;
        if (st === 'learned') learned += 1;
        else if (st === 'failed') failed.push({ sourceId, error: res?.source?.error || 'source failed', phase: 'learn' });
        else pending += 1;
      } catch { pending += 1; }
      onProgress?.({ phase: 'learn', learned, pending });
    }
  } else {
    pending = uploadedSourceIds.length;
  }

  manifest.lastSyncAt = new Date().toISOString();
  manifest.lastSyncRevision = graph.worktreeKey || graph.revision || null;
  saveManifest(store, manifest);
  saveMemoryConfig(store, { ...config, lastSyncAt: manifest.lastSyncAt, lastSyncRevision: manifest.lastSyncRevision });
  return {
    total: records.length, added: added.length, updated: updated.length, deleted, unchanged,
    uploaded: toUpload.length - failed.filter((f) => !f.phase).length,
    learned, pending, failed,
  };
}

// --- Local graph helpers for resolution / offline fallback ---
function nodesById(graph) {
  return new Map((graph.nodes ?? []).map((n) => [n.id, n]));
}
const TOKEN_STOP = new Set(['the', 'a', 'an', 'is', 'are', 'how', 'does', 'do', 'what', 'where', 'which', 'in', 'of', 'for', 'to', 'and', 'or', 'flow', 'handle', 'handled', 'find', 'show', 'me', 'code', 'function', 'works']);
function tokenize(text) {
  return [...new Set(String(text).toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length >= 3 && !TOKEN_STOP.has(w)))];
}
function localSearch(graph, query, limit = 10) {
  const tokens = tokenize(query);
  if (!tokens.length) return [];
  const scored = [];
  for (const n of graph.nodes ?? []) {
    if (!['function', 'class', 'method', 'route', 'endpoint', 'service', 'application', 'component', 'database', 'queue', 'interface'].includes(n.type)) continue;
    const hay = `${n.name} ${n.file ?? ''} ${n.signature ?? ''} ${n.docstring ?? ''}`.toLowerCase();
    let score = 0;
    for (const t of tokens) {
      if (n.name?.toLowerCase() === t) score += 5;
      else if (n.name?.toLowerCase().includes(t)) score += 3;
      else if (hay.includes(t)) score += 1;
    }
    if (score > 0) scored.push({ node: n, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.node);
}

/** Validate a referenced entity against the current graph; report currency without erasing history. */
export function checkFreshness(graph, byId, refs, manifest) {
  const out = [];
  for (const ref of refs ?? []) {
    const node = byId.get(ref);
    if (!node) { out.push({ ref, currency: 'missing' }); continue; }
    const recs = Object.values(manifest.records ?? {});
    const rec = recs.find((r) => r.nodeId === ref && r.nodeHash) || recs.find((r) => r.nodeId === ref);
    const nodeHash = node.symbolHash ?? node.hash;
    const currency = rec && nodeHash && rec.nodeHash && nodeHash !== rec.nodeHash ? 'stale' : 'current';
    out.push({ ref, currency, file: node.file, line: node.line, name: node.name, type: node.type });
  }
  return out;
}

function expandRelationships(graph, byId, nodeId, max = 6) {
  const rels = [];
  const seen = new Set();
  for (const e of graph.edges ?? []) {
    if (e.source !== nodeId && e.target !== nodeId) continue;
    if (!['calls', 'imports', 'requests', 'handles', 'reads_from', 'writes_to', 'tests', 'enqueues', 'exposes'].includes(e.label)) continue;
    const otherId = e.source === nodeId ? e.target : e.source;
    const key = `${e.label}:${otherId}:${e.source === nodeId ? 'out' : 'in'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const other = byId.get(otherId);
    rels.push({ label: e.label, direction: e.source === nodeId ? 'out' : 'in', target: other?.name ?? otherId, file: other?.file ?? null, provenance: e.provenance ?? 'INFERRED' });
    if (rels.length >= max) break;
  }
  return rels;
}

// Geniffy recall nests the uploaded labels under memory.source.labels (learned facts have no
// top-level labels/external_id). Accept both shapes so mocks and the live API resolve identically.
function memLabels(memory) {
  return memory?.labels ?? memory?.source?.labels ?? {};
}
/** Detect a failed-approach memory robustly via every available signal: the category label
 *  (learned facts), the source title prefix, or the local manifest kind (verbatim saved entries
 *  carry empty labels). Live Geniffy may surface a recorded failed approach in any of these forms. */
export function isFailedApproachMemory(memory, manifest) {
  if (memLabels(memory).category === 'failed_approach') return true;
  if (/^failed_approach:/i.test(String(memory?.source?.title ?? memory?.title ?? ''))) return true;
  const ext = memory?.external_id ?? memory?.source?.external_id ?? memory?.source_external_id;
  const sid = memory?.source?.id ?? memory?.source_id;
  const recs = manifest?.records ? Object.values(manifest.records) : [];
  const rec = (ext && manifest?.records?.[ext]) || recs.find((r) => (sid && r.sourceId === sid) || (ext && r.external_id === ext));
  return rec?.kind === 'failed_approach';
}
function memoryEntityId(memory, manifest) {
  const labels = memLabels(memory);
  if (labels.entity) return labels.entity;
  const recs = manifest?.records ? Object.values(manifest.records) : [];
  const ext = memory?.external_id ?? memory?.source?.external_id ?? memory?.source_external_id;
  if (ext) {
    const rec = manifest?.records?.[ext] || recs.find((r) => r.external_id === ext);
    if (rec?.nodeId) return rec.nodeId;
  }
  // Live recall carries source.id (UUID) which matches the manifest's stored sourceId.
  const sid = memory?.source?.id ?? memory?.source_id;
  if (sid) {
    const rec = recs.find((r) => r.sourceId === sid);
    if (rec?.nodeId) return rec.nodeId;
  }
  return null;
}

/**
 * Task-context retrieval: Geniffy recall (briefing + search) resolved against the current local
 * graph, validated for currency, expanded with useful relationships, ranked/deduped/bounded.
 * Falls back to local graph search with semantic.available=false when Geniffy is unavailable.
 */
export async function taskContext({ root, store, graph, client, task, limit = 8, budgetChars = 6000 }) {
  const byId = nodesById(graph);
  const manifest = loadManifest(store);
  const config = loadMemoryConfig(store);
  const project = config.project || projectName(root);
  const base = { task, semantic: { available: false, source: 'local-fallback' }, memories: [], attempts: [], briefing: null, truncated: false, budgetChars, total: 0 };

  if (!client) {
    const hits = localSearch(graph, task, limit);
    base.memories = hits.map((n) => ({
      entity: n.id, name: n.name, type: n.type, file: n.file, line: n.line, endLine: n.endLine,
      signature: n.signature ?? null, currency: 'current', source: 'local-graph', verified: true,
      relationships: expandRelationships(graph, byId, n.id),
    }));
    base.total = base.memories.length;
    base.semantic.error = config.enabled ? 'Geniffy unavailable or GENIFFY_API_KEY missing; showing local graph evidence only.' : 'Memory not enabled; showing local graph evidence only.';
    return base;
  }

  let briefingRes = null;
  let searchRes = null;
  let recallError = null;
  try {
    const [b, s] = await Promise.all([
      client.briefing({ project, cue: String(task).slice(0, 4000), budget_chars: Math.min(Math.max(budgetChars, 500), 40000), tool: 'weavex' }).catch((e) => ({ __error: e })),
      client.search({ q: String(task).slice(0, 2000), limit: Math.min(limit * 3, 50), labels: { project: labelName(project) } }).catch((e) => ({ __error: e })),
    ]);
    briefingRes = b?.__error ? null : b;
    searchRes = s?.__error ? null : s;
    recallError = b?.__error || s?.__error || null;
  } catch (err) {
    recallError = err;
  }
  // Both recall calls failed → degrade to local graph evidence with a clear indicator.
  if (!briefingRes && !searchRes) {
    base.semantic = { available: false, source: 'geniffy', error: `Geniffy recall failed (${recallError?.code ?? recallError?.status ?? 'error'}): ${recallError?.message ?? 'unavailable'}. Showing local graph evidence.` };
    const hits = localSearch(graph, task, limit);
    base.memories = hits.map((n) => ({ entity: n.id, name: n.name, type: n.type, file: n.file, line: n.line, currency: 'current', source: 'local-graph', verified: true, relationships: expandRelationships(graph, byId, n.id) }));
    base.total = base.memories.length;
    return base;
  }

  base.semantic = { available: true, source: 'geniffy' };
  if (briefingRes?.briefing) base.briefing = String(briefingRes.briefing).slice(0, budgetChars);

  const candidates = [
    ...(searchRes?.memories ?? []),
    ...(searchRes?.saved ?? []),
    ...(briefingRes?.memories ?? []),
  ];
  // Failed approaches: Geniffy's native briefing.attempts PLUS any recalled memory explicitly
  // labelled category=failed_approach. Live Geniffy learns recorded failed approaches as facts
  // (in memories / briefing text), not in the native attempts array, so derive them from labels too.
  const attemptSeen = new Set();
  const attempts = [];
  const pushAttempt = (text, why, instead) => {
    const t = String(text ?? '').trim().slice(0, 400);
    const k = t.toLowerCase();
    if (!t || attemptSeen.has(k)) return;
    attemptSeen.add(k);
    attempts.push({ text: t, why: why ?? null, instead: instead ?? null });
  };
  for (const a of (briefingRes?.attempts ?? [])) pushAttempt(a.text ?? a.what, a.why ?? a.reason, a.instead ?? a.what_worked);
  for (const m of candidates) {
    const ml = memLabels(m);
    if (isFailedApproachMemory(m, manifest)) pushAttempt(m.text, ml.why, ml.instead);
  }
  base.attempts = attempts.slice(0, 5);
  const tokens = tokenize(task);
  const resolved = new Map();
  for (const mem of candidates) {
    const entityId = memoryEntityId(mem, manifest);
    let node = entityId ? byId.get(entityId) : null;
    // Fallback: match memory text to a local symbol when no entity id resolves.
    if (!node) {
      const hits = localSearch(graph, String(mem.text ?? ''), 1);
      if (hits.length) node = hits[0];
    }
    // Currency is determined by the RESOLVED node (whether matched by entity id or by text),
    // using the structural record synced for that entity (it carries nodeHash). Engineering
    // memories reference the entity but store no entity hash of their own.
    const resolvedId = node?.id ?? entityId ?? null;
    let manifestRec = null;
    if (resolvedId) {
      const recs = Object.values(manifest.records ?? {});
      manifestRec = recs.find((r) => r.nodeId === resolvedId && r.nodeHash)
        || recs.find((r) => r.sourceId && r.sourceId === (mem.source?.id ?? mem.source_id))
        || recs.find((r) => r.external_id && r.external_id === (mem.external_id ?? mem.source?.external_id))
        || null;
    }
    let currency = 'unknown';
    if (node) {
      const nh = node.symbolHash ?? node.hash;
      currency = manifestRec?.nodeHash && nh && manifestRec.nodeHash !== nh ? 'stale' : 'current';
    } else if (entityId) {
      currency = 'missing';
    }
    const key0 = node?.id || entityId || mem.id || String(mem.text ?? '').slice(0, 80);
    const category0 = memLabels(mem).category ?? manifestRec?.kind ?? null;
    const isEngineering = ['decision', 'failed_approach', 'fix', 'risk', 'handover'].includes(category0);
    // Engineering memories (fix/failed approach/decision/handover) carry distinct knowledge even
    // when they reference the same entity as a structural record — keep them separate; dedup
    // structural representations by entity so the same symbol isn't returned twice.
    const key = isEngineering ? `mem:${String(mem.text ?? '').trim().slice(0, 200)}` : `entity:${key0}`;
    if (resolved.has(key)) continue;
    const name = node?.name ?? mem.title ?? null;
    const hay = `${name ?? ''} ${node?.file ?? ''} ${String(mem.text ?? '')}`.toLowerCase();
    let score = 0;
    for (const t of tokens) { if (name?.toLowerCase().includes(t)) score += 3; else if (hay.includes(t)) score += 1; }
    if (currency === 'current') score += 2;
    if (mem.kind === 'lesson' || mem.kind === 'rule') score += 1;
    resolved.set(key, {
      entity: node?.id ?? entityId ?? null,
      name, type: node?.type ?? mem.kind ?? 'memory',
      file: node?.file ?? manifestRec?.file ?? null,
      line: node?.line ?? null, endLine: node?.endLine ?? null,
      text: String(mem.text ?? '').slice(0, 500),
      kind: mem.kind ?? null, category: memLabels(mem).category ?? manifestRec?.kind ?? null,
      service: memLabels(mem).service ?? null,
      currency, source: 'geniffy',
      verified: memLabels(mem).verified != null ? String(memLabels(mem).verified) === 'true' : currency === 'current',
      memoryId: mem.id ?? null,
      relationships: node ? expandRelationships(graph, byId, node.id) : [],
      score,
    });
  }
  const ranked = [...resolved.values()].sort((a, b) => b.score - a.score);
  base.total = ranked.length;
  // Fit to count limit AND a character budget; mark truncation explicitly.
  let used = 0;
  const bounded = [];
  for (const m of ranked) {
    const cost = JSON.stringify(m).length;
    if (bounded.length >= limit || used + cost > budgetChars) { base.truncated = true; break; }
    bounded.push(m);
    used += cost;
  }
  base.memories = bounded;
  return base;
}

/** Record an engineering memory (decision / failed_approach / fix / risk). Dedup by content hash.
 *  `meta` adds structured labels (e.g. why/instead for a failed approach, guard/blocked for a Git
 *  Guard block) so recall and the briefing can surface the cause and the remedy, not just the text. */
export async function recordMemory({ root, store, client, kind, text, refs = [], verified = false, session = null, meta = {} }) {
  if (!client) return { ok: false, error: 'Geniffy not configured/enabled or GENIFFY_API_KEY missing; memory not recorded. Local graph unaffected.' };
  const config = loadMemoryConfig(store);
  const repoId = config.repoId || repoIdFor(root);
  const project = config.project || projectName(root);
  const allowed = ['decision', 'failed_approach', 'fix', 'risk', 'handover'];
  const category = allowed.includes(kind) ? kind : 'decision';
  const body = String(text ?? '').trim();
  if (!body) return { ok: false, error: 'Memory text is required.' };
  const externalId = `weavex:${repoId}:memory:${category}:${sha(body + JSON.stringify(refs)).slice(0, 24)}`;
  const labels = { project: labelName(project), category, verified: verified ? 'true' : 'false' };
  if (refs[0]) labels.entity = String(refs[0]).slice(0, 300);
  if (session) labels.session = String(session).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60);
  for (const [k, v] of Object.entries(meta ?? {})) {
    if (v === undefined || v === null || v === '') continue;
    labels[String(k).slice(0, 40)] = String(v).slice(0, 300);
  }
  // The top-level `session` param goes with `messages` (session turns); a standalone session id
  // is rejected (422). Keep the session identifier in labels.session instead.
  const res = await client.addMemory({ text: body.slice(0, 2000000), title: `${category}: ${body.slice(0, 80)}`, external_id: externalId, labels, said_at: new Date().toISOString() });
  const source = res?.source ?? res;
  const manifest = loadManifest(store);
  const entry = { external_id: externalId, hash: sha(body), sourceId: source?.id ?? null, kind: category, file: null, title: `${category}`, nodeId: refs[0] ?? null, refs, updatedAt: new Date().toISOString(), memory: true };
  if (meta?.guard) { entry.guard = String(meta.guard).slice(0, 40); if (meta.summary) entry.summary = String(meta.summary).slice(0, 200); }
  manifest.records[externalId] = entry;
  saveManifest(store, manifest);
  return { ok: true, external_id: externalId, sourceId: source?.id ?? null, status: source?.status ?? 'reading', category, verified };
}

/** When Git Guard blocks a commit/push in strict mode, remember WHY as a verified failed_approach so
 *  the next agent's MCP briefing (get_session_briefing / get_task_context) instantly warns about this
 *  kind of change. Deterministic text (no timestamp) → dedup by content hash; opt-in (memory enabled +
 *  client); best-effort — Geniffy being down never changes the block, it just isn't enriched. Only the
 *  CRITICAL/HIGH findings (the ones that actually block) are recorded. */
export async function recordGuardBlock({ root, store, client, findings = [], mode = 'pre-commit', breakingCount = 0, incomplete = false }) {
  if (!client) return { ok: false, skipped: true, reason: 'Memory disabled/unconfigured or GENIFFY_API_KEY missing; block not recorded (the local guard block stands).' };
  const breaking = (Array.isArray(findings) ? findings : []).filter((f) => f && (f.severity === 'CRITICAL' || f.severity === 'HIGH'));
  if (!breaking.length && !incomplete) return { ok: false, skipped: true, reason: 'No breaking findings to record.' };
  const modeLabel = mode === 'pre-push' ? 'push' : mode === 'incoming' ? 'incoming change' : 'commit';
  const lines = [`Git Guard blocked a ${modeLabel} (strict mode): ${breakingCount || breaking.length} breaking change(s) detected against the current code graph.`];
  for (const f of breaking.slice(0, 6)) {
    const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : '';
    lines.push(`- [${f.severity}] ${f.title ?? f.category ?? 'breaking change'}${loc}. ${f.explanation ?? ''}${f.remediation ? ` Fix: ${f.remediation}` : ''}`.replace(/\s+$/g, ''));
  }
  if (incomplete) lines.push('- Pre-push analysis was incomplete (an outgoing ref could not be baselined against the remote); strict mode holds the push until it can be analyzed.');
  lines.push('Do not commit/push this kind of change without repairing affected consumers/tests first; keep removed or changed APIs backward-compatible.');
  const text = lines.join('\n');
  const why = breaking[0]?.explanation ?? (incomplete ? 'Pre-push analysis incomplete; the outgoing ref could not be baselined against the remote.' : 'Breaking change detected against the current graph.');
  const instead = breaking[0]?.remediation ?? 'Repair affected consumers/tests and keep APIs backward-compatible before committing/pushing.';
  const refs = [...new Set(breaking.flatMap((f) => [...(f.nodeIds ?? []), ...(f.file ? [f.file] : [])]))].slice(0, 20);
  try {
    const res = await recordMemory({ root, store, client, kind: 'failed_approach', text, refs, verified: true, meta: { why, instead, guard: mode, blocked: 'true', summary: breaking[0]?.title ?? 'Incomplete pre-push analysis' } });
    return { ...res, recorded: res.ok === true, mode, breakingCount: breakingCount || breaking.length, incomplete };
  } catch (err) {
    return { ok: false, error: err.message, code: err.code ?? null, requestId: err.requestId ?? null, mode };
  }
}

/** List Git Guard blocks remembered locally (offline, from the manifest) — what kinds of change get
 *  blocked in this repo, newest first. No network: the deterministic local record of recorded blocks. */
export function listGuardBlocks({ store, limit = 50 }) {
  const manifest = loadManifest(store);
  const blocks = Object.values(manifest.records ?? {})
    .filter((r) => r && r.guard && r.kind === 'failed_approach')
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
    .slice(0, limit)
    .map((r) => ({ external_id: r.external_id, guard: r.guard, summary: r.summary ?? null, refs: r.refs ?? [], sourceId: r.sourceId ?? null, updatedAt: r.updatedAt ?? null }));
  return { ok: true, blocks, total: blocks.length };
}

/** Record a session handover (done / next / blocked). New source per session preserves history. */
export async function recordHandover({ root, store, client, done = [], next = [], blocked = [], session = null, note = '' }) {
  const fmt = (arr) => (Array.isArray(arr) ? arr : [arr]).filter(Boolean).map((x) => `- ${String(x).slice(0, 300)}`).join('\n') || '- (none)';
  const text = [
    `Session handover${session ? ` (${session})` : ''}.`,
    note ? `Note: ${String(note).slice(0, 500)}` : null,
    'DONE:\n' + fmt(done),
    'NEXT:\n' + fmt(next),
    'BLOCKED:\n' + fmt(blocked),
  ].filter(Boolean).join('\n');
  const config = loadMemoryConfig(store);
  const repoId = config.repoId || repoIdFor(root);
  const externalId = `weavex:${repoId}:handover:${session || Date.now()}`;
  if (!client) return { ok: false, error: 'Geniffy not configured/enabled or GENIFFY_API_KEY missing; handover not recorded.' };
  const project = config.project || projectName(root);
  const labels = { project: labelName(project), category: 'handover' };
  if (session) labels.session = String(session).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60);
  const res = await client.addMemory({ text, title: `handover ${session || ''}`.trim(), external_id: externalId, labels, said_at: new Date().toISOString() });
  const source = res?.source ?? res;
  const manifest = loadManifest(store);
  manifest.records[externalId] = { external_id: externalId, hash: sha(text), sourceId: source?.id ?? null, kind: 'handover', file: null, title: 'handover', nodeId: null, refs: [], updatedAt: new Date().toISOString(), memory: true };
  saveManifest(store, manifest);
  return { ok: true, external_id: externalId, sourceId: source?.id ?? null, status: source?.status ?? 'reading' };
}

/** Forget project data: delete synced sources by project label, or the whole space (supported). */
export async function forgetMemory({ root, store, client, wholeSpace = false }) {
  const config = loadMemoryConfig(store);
  if (!client) return { ok: false, error: 'Geniffy not configured/enabled or GENIFFY_API_KEY missing; nothing deleted remotely.' };
  if (wholeSpace) {
    const res = await client.forgetSpace(config.space);
    saveManifest(store, { records: {}, lastSyncAt: null, lastSyncRevision: null });
    return { ok: true, mode: 'space', space: config.space, erased: res?.erased ?? true, deleted: res?.sources_removed ?? res?.deleted ?? null };
  }
  const project = labelName(config.project || projectName(root));
  let res = await client.deleteSourcesByLabel([`project:${project}`]);
  let more = res?.more;
  let guard = 0;
  while (more && guard < 20) { res = await client.deleteSourcesByLabel([`project:${project}`]); more = res?.more; guard += 1; }
  saveManifest(store, { records: {}, lastSyncAt: null, lastSyncRevision: null });
  return { ok: true, mode: 'project-label', deleted: res?.deleted ?? null };
}

// --- Skills / sessions / correct: the Path-2 "proven fix returns when the same error appears" loop ---

/** Classify a skill's mentions against the CURRENT local graph (Weavex's deterministic truth).
 *  Geniffy mentions are an object {files, symbols, commands, errors}; a legacy array is also accepted.
 *  Files and top-level symbols are verified found/missing; commands, error text, and method-call
 *  expressions (e.g. cache.delete) are not graph-checkable and are reported found, so a skill is never
 *  parked for something the structural graph cannot see. */
export function validateMentions(graph, mentions) {
  const files = Object.keys(graph?.files ?? {});
  const fileSet = new Set(files);
  const baseSet = new Set(files.map((f) => f.split(/[/\\]/).pop()));
  const nameSet = new Set((graph?.nodes ?? []).map((n) => String(n.name ?? '').toLowerCase()).filter(Boolean));
  const found = []; const missing = [];
  const isFileThere = (m) => fileSet.has(m) || baseSet.has(m.split(/[/\\]/).pop());
  const items = [];
  if (Array.isArray(mentions)) {
    for (const raw of mentions) items.push({ m: String(raw ?? '').trim(), kind: null });
  } else if (mentions && typeof mentions === 'object') {
    for (const f of mentions.files ?? []) items.push({ m: String(f ?? '').trim(), kind: 'file' });
    for (const s of mentions.symbols ?? []) items.push({ m: String(s ?? '').trim(), kind: 'symbol' });
    for (const c of mentions.commands ?? []) items.push({ m: String(c ?? '').trim(), kind: 'command' });
    // mentions.errors is error text, not structural — skip.
  }
  for (const { m, kind } of items) {
    if (!m) continue;
    if (kind === 'command') { found.push(m); continue; }
    if (kind === 'file') { (isFileThere(m) ? found : missing).push(m); continue; }
    if (kind === 'symbol') {
      if (/[.()]/.test(m)) { found.push(m); continue; } // method/call expression: graph tracks top-level symbols only
      (nameSet.has(m.toLowerCase()) ? found : missing).push(m); continue;
    }
    // legacy array entry: classify by shape
    const isFile = /[/\\]/.test(m) || /\.[A-Za-z0-9]{1,8}$/.test(m);
    if (isFile) (isFileThere(m) ? found : missing).push(m);
    else if (nameSet.has(m.toLowerCase())) found.push(m);
    else if (!/\s/.test(m)) missing.push(m);
    else found.push(m);
  }
  return { found, missing };
}

/** Save a WHOLE session with its tool calls so Geniffy can learn proven skills + failed attempts.
 *  messages = [{role:'user'|'assistant'|'tool_call'|'tool', content, name?}, ...] (OpenAI/Anthropic
 *  tool shapes also accepted); session = {id?, tool?, branch?, commits?, model?, finished?, ...}.
 *  Per the Geniffy API, `session` is the STRING session id and `session_meta` carries the metadata. */
export async function recordSession({ root, store, client, messages, session = {}, title, project, refs = [] }) {
  const config = loadMemoryConfig(store);
  const repoId = config.repoId || repoIdFor(root);
  if (!client) return { ok: false, error: 'Geniffy not configured/enabled or GENIFFY_API_KEY missing; session not recorded.' };
  if (!Array.isArray(messages) || messages.length === 0) return { ok: false, error: 'messages must be a non-empty array of session turns (role/content, tool calls included).' };
  const proj = project || config.project || projectName(root);
  const sessionId = String(session.id || `weavex-${repoId}-${Date.now().toString(36)}`).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
  const sessionMeta = { tool: String(session.tool || 'agent').slice(0, 64), finished: session.finished !== false };
  for (const k of ['branch', 'commits', 'model', 'remote', 'head', 'tool_version', 'usage']) if (session[k] !== undefined) sessionMeta[k] = session[k];
  const externalId = `weavex:${repoId}:session:${sessionId}`;
  const labels = { project: labelName(proj), category: 'session' };
  // The session id IS the source's idempotency key — the API rejects session + external_id together,
  // and said_at is incompatible with sessions (each turn is dated as it arrives).
  const res = await client.saveSession({ messages, session: sessionId, session_meta: sessionMeta, project: proj, title: title || `session ${sessionId}`, labels });
  const source = res?.source ?? res;
  const manifest = loadManifest(store);
  manifest.records[externalId] = { external_id: externalId, hash: sha(JSON.stringify(messages).slice(0, 100000)), sourceId: source?.id ?? null, kind: 'session', file: null, title: title || 'session', nodeId: null, refs, updatedAt: new Date().toISOString(), memory: true };
  saveManifest(store, manifest);
  // sessionRef (not "sessionId"): the MCP sanitizer redacts keys matching secret patterns like session_id.
  return { ok: true, external_id: externalId, sessionRef: sessionId, sourceId: source?.id ?? null, status: source?.status ?? 'reading' };
}

/** When a tool/command fails, retrieve the proven fix (skill card) + prior failed attempts matched by
 *  the error's own words, then VALIDATE each skill's mentions against the current graph (currency). */
export async function matchSkills({ root, store, graph, client, error, command, project }) {
  const config = loadMemoryConfig(store);
  const proj = project || config.project || projectName(root);
  const base = { project: proj, error: String(error ?? '').slice(0, 8000), command: command ?? null, skills: [], attempts: [], semantic: { available: false, source: 'geniffy' } };
  if (!client) {
    base.semantic = { available: false, source: 'local', message: config.enabled ? 'Geniffy unavailable or GENIFFY_API_KEY missing.' : 'Memory not enabled; enable with "weavex memory setup --yes".' };
    return base;
  }
  let res;
  try {
    // The API matches on the error's own words; the command goes on its own "$ " line (text ≤ 4000).
    let errText = String(error ?? '');
    if (errText.length > 3500) errText = errText.slice(0, 1750) + '\n…\n' + errText.slice(-1750);
    const text = (errText + (command ? `\n$ ${String(command)}` : '')).slice(0, 4000);
    res = await client.matchSkills({ project: proj, text, k: 3, tool: 'weavex' });
  } catch (err) {
    base.semantic = { available: false, source: 'geniffy', error: err.message, code: err.code ?? null, requestId: err.requestId ?? null };
    return base;
  }
  base.semantic = { available: true, source: 'geniffy' };
  for (const s of (res?.skills ?? [])) {
    const { found, missing } = validateMentions(graph, s.mentions);
    base.skills.push({
      id: s.id, title: s.title ?? s.statement ?? null, trigger: s.applies_when ?? null, steps: s.steps ?? null,
      check: s.check ?? null, why: s.why ?? null, card: s.card ?? null, review: s.review ?? null,
      mentions: s.mentions ?? null, mentionsFound: found, mentionsMissing: missing,
      currency: missing.length === 0 ? 'current' : (found.length ? 'partial' : 'stale'),
      learned_from: s.proof?.[0]?.source?.id ?? null,
    });
  }
  for (const a of (res?.attempts ?? [])) {
    base.attempts.push({ id: a.id, line: a.line ?? null, result: a.result ?? null, instead: a.instead ?? null, why: a.why ?? null, mentions: a.mentions ?? null });
  }
  return base;
}

/** Keep skills true to the code: for each active skill, check its mentions against the current graph
 *  and report found/missing to Geniffy (all present → live; something gone → set aside/retired). */
export async function checkSkills({ root, store, graph, client, project }) {
  const config = loadMemoryConfig(store);
  const proj = project || config.project || projectName(root);
  if (!client) return { ok: false, error: 'Geniffy not configured/enabled or GENIFFY_API_KEY missing; nothing checked.' };
  const list = await client.listSkills({ project: proj, limit: 100 });
  const checked = [];
  for (const s of (list?.skills ?? [])) {
    const { found, missing } = validateMentions(graph, s.mentions);
    try {
      const r = await client.checkSkill(s.id, { ok: missing.length === 0, missing: missing.slice(0, 12) });
      // skillState (not "state"/"review" alone): the MCP sanitizer redacts the bare key "state".
      checked.push({ id: s.id, title: s.title ?? s.statement ?? null, mentionsFound: found, mentionsMissing: missing, skillState: r?.review ?? null, status: r?.status ?? null, checkedAt: r?.checked_at ?? null });
    } catch (err) {
      checked.push({ id: s.id, title: s.title ?? s.statement ?? null, mentionsFound: found, mentionsMissing: missing, error: err.message, code: err.code ?? null });
    }
  }
  return { ok: true, project: proj, checked, total: checked.length };
}

/** Report whether a matched skill helped (true) or failed again (false); 3 fails without help retires it. */
export async function skillOutcome({ client, id, helped }) {
  if (!client) return { ok: false, error: 'Geniffy not configured/enabled or GENIFFY_API_KEY missing.' };
  if (id === undefined || id === null || id === '') return { ok: false, error: 'skill id is required.' };
  const res = await client.skillOutcome(id, Boolean(helped));
  return { ok: true, id, helped: Boolean(helped), helpedCount: res?.helped ?? null, failed: res?.failed ?? null, status: res?.status ?? null };
}

/** Mark a recalled memory wrong (never used again) and save what is right as a new "Correction" memory.
 *  id is the NUMERIC memory id from search results, not the source id. */
export async function correctMemory({ root, store, client, id, text }) {
  if (!client) return { ok: false, error: 'Geniffy not configured/enabled or GENIFFY_API_KEY missing; nothing corrected.' };
  if (id === undefined || id === null || id === '') return { ok: false, error: 'memory id is required (the numeric id from search results).' };
  const body = String(text ?? '').trim();
  if (!body) return { ok: false, error: 'correction text is required.' };
  const res = await client.correctMemory(id, body.slice(0, 2000000));
  return { ok: true, id, corrected: true, result: res ?? null };
}

export { GeniffyError, clientFromEnv };
