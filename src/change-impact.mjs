import { impact } from './impact.mjs';
import { canonicalLabel } from './schema.mjs';

const declarations = new Set([
  'function', 'method', 'class', 'component', 'hook', 'server_action',
  'route', 'endpoint', 'webhook', 'controller', 'middleware', 'guard',
  'interface', 'type_alias', 'enum', 'exported_constant', 'table', 'column', 'model',
]);
const entryPoints = new Set(['route', 'endpoint', 'webhook', 'page', 'component', 'api_client']);
const maxTracedChanges = 12;
const impactDepth = 6;

const statusRank = { modified: 0, removed: 1, added: 2 };
const location = ({ file, line }) => file ? file + (line ? ':' + line : '') : null;

function nodeEvidence(node) {
  return {
    id: node.id,
    name: node.name ?? node.id,
    type: node.type,
    file: node.file ?? null,
    line: node.line ?? null,
    summary: typeof node.summary === 'string' ? node.summary : null,
  };
}

function nodeChanges(before, after) {
  const older = new Map(before.nodes.map(node => [node.id, node]));
  const newer = new Map(after.nodes.map(node => [node.id, node]));
  const beforeFiles = before.files ?? {};
  const afterFiles = after.files ?? {};
  const filePaths = new Set([...Object.keys(beforeFiles), ...Object.keys(afterFiles)]);
  const changedFiles = [...filePaths].filter(file => beforeFiles[file] !== afterFiles[file]).sort();
  const changedFileSet = new Set(changedFiles);
  const changes = [];
  const filesWithDeclarations = new Set();

  const addChange = (status, node, basis) => {
    changes.push({
      status, node: nodeEvidence(node), basis,
      previousSummary: status === 'modified' ? older.get(node.id)?.summary ?? null : null,
    });
    if (basis !== 'file') {
      filesWithDeclarations.add(node.file);
      changedFileSet.add(node.file);
    }
  };

  for (const node of newer.values()) {
    if (!node.file || !declarations.has(canonicalLabel(node.type))) continue;
    const previous = older.get(node.id);
    if (!previous) {
      // An unchanged source file can acquire a synthetic node through analysis of another file.
      if (changedFileSet.has(node.file) || !Object.hasOwn(beforeFiles, node.file)) {
        addChange('added', node, 'declaration');
      }
      continue;
    }
    if (typeof previous.symbolHash === 'string' && typeof node.symbolHash === 'string' &&
        previous.symbolHash !== node.symbolHash) {
      addChange('modified', node, 'fingerprint');
    } else if (changedFileSet.has(node.file) && ['type', 'name', 'signature', 'path', 'method'].some(key => previous[key] !== node[key])) {
      addChange('modified', node, 'declaration');
    }
  }

  for (const node of older.values()) {
    if (!node.file || !declarations.has(canonicalLabel(node.type)) || newer.has(node.id)) continue;
    if (changedFileSet.has(node.file) || !Object.hasOwn(afterFiles, node.file)) {
      addChange('removed', node, 'declaration');
    }
  }

  for (const file of changedFiles) {
    if (filesWithDeclarations.has(file)) continue;
    const status = !Object.hasOwn(beforeFiles, file) ? 'added' : !Object.hasOwn(afterFiles, file) ? 'removed' : 'modified';
    const fileId = 'file:' + file;
    const node = newer.get(fileId) ?? older.get(fileId) ?? { id: fileId, file, name: file, type: 'file' };
    addChange(status, node, 'file');
  }

  changes.sort((a, b) => Number(a.basis === 'file') - Number(b.basis === 'file') ||
    statusRank[a.status] - statusRank[b.status] || a.node.id.localeCompare(b.node.id));
  return { changes, fileCount: changedFileSet.size, older, newer };
}

function compareImpact(a, b) {
  return Number(b.crossService) - Number(a.crossService) ||
    Number(a.isTest) - Number(b.isTest) ||
    Number(entryPoints.has(canonicalLabel(b.node.type))) - Number(entryPoints.has(canonicalLabel(a.node.type))) ||
    Number(a.confidence === 'possible') - Number(b.confidence === 'possible') ||
    b.hops - a.hops || a.node.id.localeCompare(b.node.id) || a.originId.localeCompare(b.originId);
}

function summarizeHit(hit, byId) {
  return {
    originId: hit.originId,
    node: nodeEvidence(hit.node),
    path: hit.path,
    nodes: hit.path.map(id => nodeEvidence(byId.get(id))),
    relations: hit.relations.map(({ from, to, label, provenance, evidence }) => ({
      from, to, label, provenance, file: evidence?.file ?? null, line: evidence?.line ?? null,
    })),
    application: byId.get(hit.application)?.name ?? null,
    crossService: hit.crossService,
    confidence: hit.confidence,
    revision: hit.revision,
  };
}

/** Compare indexed snapshots and trace change propagation through actual graph edges. */
export function getChangeImpact(before, after, { limit = 25 } = {}) {
  if (!before) return { error: 'A graph snapshot for the current Git HEAD is unavailable.' };
  if (!after) return { error: 'The WORKTREE graph is unavailable.' };
  const { changes, fileCount, older, newer } = nodeChanges(before, after);
  const tracedChanges = changes.filter(({ status, node }) =>
    (status === 'removed' ? older : newer).has(node.id)).slice(0, maxTracedChanges);
  const impacts = new Map();
  let bestCurrent = null;

  for (const change of tracedChanges) {
    const removed = change.status === 'removed';
    const revision = removed ? 'HEAD' : 'WORKTREE';
    for (const hit of impact(removed ? before : after, change.node.id, { maxDepth: impactDepth })) {
      const candidate = { ...hit, originId: change.node.id, revision };
      const previous = impacts.get(hit.node.id);
      if (!previous || compareImpact(candidate, previous) < 0) impacts.set(hit.node.id, candidate);
      if (!removed && (!bestCurrent || compareImpact(candidate, bestCurrent) < 0)) bestCurrent = candidate;
    }
  }

  const ranked = [...impacts.values()].sort(compareImpact);
  const paths = ranked.slice(0, Math.min(limit, 8)).map(hit =>
    summarizeHit(hit, hit.revision === 'HEAD' ? older : newer));
  return {
    from: 'HEAD',
    to: 'WORKTREE',
    count: changes.length,
    fileCount,
    tracedCount: tracedChanges.length,
    impactCount: ranked.length,
    crossService: ranked.some(hit => hit.crossService),
    changes: changes.slice(0, limit),
    paths,
    highlightPath: bestCurrent?.path.slice() ?? [],
    highlightNodes: bestCurrent?.path.map(id => nodeEvidence(newer.get(id))) ?? [],
    focusNodeId: bestCurrent?.originId ??
      changes.find(change => newer.has(change.node.id))?.node.id ??
      ranked.find(hit => newer.has(hit.node.id))?.node.id ?? null,
  };
}

function describeNode(node) {
  const citation = location(node);
  if (node.name === citation) return node.name;
  return node.name + (citation ? ' (' + citation + ')' : '');
}

function describePath(path) {
  const sequence = path.nodes.map(describeNode).join(' → ');
  const revision = path.revision === 'HEAD' ? ' in HEAD before removal' : '';
  const destination = path.application ? ' into ' + path.application : '';
  const kind = path.crossService ? 'Cross-service path' + destination : 'Dependency path';
  return kind + revision + ': ' + sequence + '.';
}

export function formatChangeImpact(result) {
  if (result.error) return result.error;
  if (!result.count) return 'The indexed WORKTREE matches HEAD. No changes or downstream risks were found.';
  const shown = result.changes.slice(0, 6);
  const changed = shown.map(({ status, node }) => '- ' + status[0].toUpperCase() + status.slice(1) + ' ' + describeNode(node));
  if (result.count > shown.length) changed.push('- ' + (result.count - shown.length) + ' more indexed changes.');
  const countText = (count, noun) => count + ' ' + noun + (count === 1 ? '' : 's');
  const summary = 'Compared WORKTREE with HEAD and found ' + countText(result.count, 'indexed change') +
    ' across ' + countText(result.fileCount, 'file') + '.';
  const downstream = result.impactCount
    ? 'The graph traces ' + countText(result.impactCount, 'potentially affected node') + '.'
    : 'The graph did not find a downstream path from the traced changes.';
  const paths = result.paths.slice(0, 1).map(describePath);
  const first = shown[0];
  const behavior = first.status === 'modified' && first.node.summary
    ? [first.previousSummary && 'Before · ' + first.previousSummary, 'Now · ' + first.node.summary].filter(Boolean).join('\n')
    : '';
  const scope = result.tracedCount < result.count ? 'Impact was traced for ' + countText(result.tracedCount, 'change') + ' with graph nodes.' : '';
  return [summary, changed.join('\n'), behavior, [downstream, ...paths, scope].filter(Boolean).join('\n')].join('\n\n');
}

export function isChangeImpactQuestion(question) {
  const q = question.toLowerCase();
  return /\b(?:what|which)\b.{0,35}\b(?:did\s+i\s+(?:(?:just|recently)\s+)*(?:change|edit|modify)|(?:have|had)\s+i\s+(?:(?:just|recently)\s+)*(?:changed|edited|modified)|(?:has|have)\s+(?:just\s+)?changed|just\s+changed|changed\s+(?:in|since|with|locally))\b/.test(q) ||
    /\b(?:working\s+tree|worktree|uncommitted|local)\b.{0,25}\b(?:changes?|edits?|diff)\b/.test(q) ||
    /\b(?:changes?|edits?)\b.{0,35}\b(?:since|against|versus|vs\.?|from)\s+(?:git\s+)?head\b/.test(q) ||
    /\b(?:my|these|latest|recent)\s+(?:code\s+)?(?:changes|edits)\b/.test(q);
}
