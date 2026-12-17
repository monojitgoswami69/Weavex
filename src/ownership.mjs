/**
 * Git-derived ownership and churn. Lazily computed (git log per file) so it never
 * slows the core analysis pass; used by `weavex owners`, `weavex review`, and the
 * risk/review surfaces to answer "who owns this and how hot is it?".
 */
import { runGit } from './intake.mjs';

function churnLevel(commits, capped) {
  if (capped) return 'high';
  if (commits >= 50) return 'high';
  if (commits >= 15) return 'medium';
  if (commits > 0) return 'low';
  return 'none';
}

/** Commit history / ownership for a single repository-relative file. */
export function fileChurn(root, file, { maxCommits = 500 } = {}) {
  if (!file) return { file: null, commits: 0, authors: 0, owners: [], lastModified: null, churn: 'none' };
  try {
    const out = runGit(root, ['log', '--format=%an%x09%ae%x09%at', '-n', String(maxCommits), '--', file], { encoding: 'utf8' });
    const lines = out.split('\n').filter(Boolean);
    const authors = new Map();
    let last = 0;
    for (const line of lines) {
      const [name, email, ts] = line.split('\t');
      const t = Number(ts) || 0;
      if (t > last) last = t;
      const key = (email || name || '').toLowerCase();
      const a = authors.get(key) ?? { name: name || null, email: email || null, commits: 0 };
      a.commits += 1;
      authors.set(key, a);
    }
    const owners = [...authors.values()].sort((a, b) => b.commits - a.commits || String(a.name).localeCompare(String(b.name)));
    return {
      file,
      commits: lines.length,
      authors: owners.length,
      owners: owners.slice(0, 10),
      lastModified: last ? new Date(last * 1000).toISOString() : null,
      churn: churnLevel(lines.length, lines.length >= maxCommits),
    };
  } catch {
    return { file, commits: 0, authors: 0, owners: [], lastModified: null, churn: 'unknown' };
  }
}

function resolveNode(graph, symbol) {
  const nodes = graph.nodes ?? [];
  let node = nodes.find(n => n.id === symbol);
  if (!node) {
    const matches = nodes.filter(n => n.name === symbol);
    if (matches.length > 1) {
      const err = new Error(`Ambiguous symbol "${symbol}"; use an exact node ID.`);
      err.ambiguous = matches.map(n => n.id);
      throw err;
    }
    node = matches[0];
  }
  if (!node) throw new Error(`Symbol "${symbol}" was not found by exact ID or unique name.`);
  return node;
}

/** Ownership + churn for the file backing a symbol. */
export function symbolOwnership(graph, root, symbol, opts = {}) {
  const node = resolveNode(graph, symbol);
  const churn = fileChurn(root, node.file, opts);
  return {
    symbol: node.id,
    name: node.name,
    type: node.type,
    file: node.file ?? null,
    line: node.line ?? null,
    ...churn,
  };
}