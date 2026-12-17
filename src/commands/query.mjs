/**
 * `weavex query <expression> [--limit N] [--json]` — a small graph filter language.
 *
 * Loads the WORKTREE graph directly and filters nodes by space-separated,
 * AND-combined tokens. Small, robust parser — no eval.
 *
 * Supported tokens:
 *   type:<t>                 node.type equals (case-insensitive canonical label)
 *   name~<substr>            case-insensitive substring of node.name
 *   file~<substr>            case-insensitive substring of node.file
 *   <metric><op><number>     metric in fanIn/fanOut/degree/complexity/centrality/confidence,
 *                            op in >, >=, <, <=, =, ==  (compared against node.metadata.metrics)
 *   tested / untested        metrics.tested truthy / falsy
 *
 * Command-module contract: export `run(ctx)`.
 * ctx = { root, args, positional, flagValue, fmt, asJson, executeMcpTool, openStore, resolve }.
 */

const SUPPORTED = 'type:<t>, name~<substr>, file~<substr>, '
  + 'fanIn/fanOut/degree/complexity/centrality/confidence with >, >=, <, <=, =, == and a number, '
  + 'tested, untested';

const fileLine = (n) => `${n?.file ?? '?'}:${n?.line ?? '?'}`;

/** Compile one token into a predicate over a graph node. Throws on unknown tokens. */
function compileToken(token) {
  if (token === 'untested') return (n) => !(n.metadata?.metrics?.tested);
  if (token === 'tested') return (n) => Boolean(n.metadata?.metrics?.tested);

  if (token.startsWith('type:')) {
    const value = token.slice(5).trim().toLowerCase();
    if (!value) throw new Error(`query: "${token}" requires a type value (e.g. type:function)`);
    return (n) => String(n.type ?? '').trim().toLowerCase() === value;
  }
  if (token.startsWith('name~')) {
    const value = token.slice(5).toLowerCase();
    if (!value) throw new Error(`query: "${token}" requires a substring (e.g. name~auth)`);
    return (n) => String(n.name ?? '').toLowerCase().includes(value);
  }
  if (token.startsWith('file~')) {
    const value = token.slice(5).toLowerCase();
    if (!value) throw new Error(`query: "${token}" requires a substring (e.g. file~src/)`);
    return (n) => String(n.file ?? '').toLowerCase().includes(value);
  }

  const m = /^(fanIn|fanOut|degree|complexity|centrality|confidence)(>=|<=|==|>|<|=)(.+)$/.exec(token);
  if (m) {
    const [, metric, op, raw] = m;
    const num = Number(raw);
    if (!Number.isFinite(num)) throw new Error(`query: "${token}" needs a numeric value (e.g. ${metric}>5)`);
    return (n) => {
      const actual = n.metadata?.metrics?.[metric];
      if (actual == null || !Number.isFinite(Number(actual))) return false;
      const a = Number(actual);
      switch (op) {
        case '>': return a > num;
        case '>=': return a >= num;
        case '<': return a < num;
        case '<=': return a <= num;
        case '=':
        case '==': return a === num;
        default: return false;
      }
    };
  }

  throw new Error(`query: unknown token "${token}". Supported tokens: ${SUPPORTED}`);
}

export async function run(ctx) {
  const { root, positional, flagValue, fmt, asJson, openStore } = ctx;
  // Accept both `query "type:function fanIn>5"` and `query type:function fanIn>5`.
  const expression = positional.join(' ').trim();
  if (!expression) throw new Error('usage: weavex query <expression> [--limit N] [--json]');

  const predicates = expression.split(/\s+/).filter(Boolean).map((t) => compileToken(t));

  const limitRaw = flagValue('--limit');
  let limit = 25;
  if (limitRaw !== undefined) {
    limit = Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1) throw new Error('--limit must be a positive integer');
  }

  const store = openStore(root);
  let graph;
  try { graph = store.load('WORKTREE'); } finally { store.close(); }
  if (!graph) throw new Error('No graph saved. Run "weavex sync" first.');

  const matched = (graph.nodes ?? []).filter((n) => predicates.every((p) => p(n)));
  const total = matched.length;
  const results = matched.slice(0, limit).map((n) => {
    const metrics = n.metadata?.metrics ?? {};
    return {
      id: n.id,
      name: n.name ?? n.id,
      type: n.type,
      file: n.file ?? null,
      line: n.line ?? null,
      fanIn: metrics.fanIn ?? 0,
      centrality: metrics.centrality ?? null,
      complexity: metrics.complexity ?? null,
      tested: Boolean(metrics.tested),
    };
  });

  const payload = { count: results.length, total, results };
  if (asJson) { console.log(JSON.stringify(payload, null, 2)); return; }

  const dot = fmt.sym.dot;
  const lines = [];
  lines.push(fmt.heading(`Query: ${expression}`));
  lines.push(`${results.length} of ${total} match(es)${total > results.length ? `  ${fmt.dim(`(showing first ${limit})`)}` : ''}`);
  if (!results.length) {
    lines.push(fmt.dim('No nodes match this expression.'));
  } else {
    for (const r of results) {
      lines.push(`  ${dot} ${r.name} ${fmt.dim(`[${r.type}]`)} (${fileLine(r)})  ${fmt.dim(r.id)}`);
      lines.push(`      fanIn ${r.fanIn} ${dot} centrality ${r.centrality ?? '?'} ${dot} complexity ${r.complexity ?? '?'} ${dot} tested ${r.tested ? 'yes' : 'no'}`);
    }
  }
  fmt.print(lines);
}