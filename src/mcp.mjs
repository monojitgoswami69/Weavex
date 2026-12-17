import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { resolveAnalysisMode } from './analysis-mode.mjs';
import { analyzeChangeReport } from './change-intelligence.mjs';
import { impact, normalizeImpactOptions } from './impact.mjs';
import { assessChange } from './risk.mjs';
import { verifyChange } from './verify.mjs';
import { planChange } from './plan.mjs';
import { symbolOwnership, fileChurn } from './ownership.mjs';
import { sanitizeValue } from './sanitize.mjs';
import { NODE_TYPES, canonicalLabel } from './schema.mjs';
import { databasePath, initStore, openStore } from './store.mjs';
import { headRevision, sync } from './sync.mjs';
import { fingerprintTree, readEligibleWorktreeFiles } from './intake.mjs';
import { selectAffectedTests } from './test-selector.mjs';
import { createWorktreeAnalyzer } from './worktree.mjs';
import { loadMemoryConfig, loadManifest, taskContext, recordMemory, recordHandover, isFailedApproachMemory, matchSkills, recordSession, checkSkills, skillOutcome, correctMemory } from './memory.mjs';
import { clientFromEnv, loadMemoryEnv } from './geniffy.mjs';

const PROTOCOL_VERSION = '2024-11-05';
const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2024-11-05', '2025-03-26', '2025-06-18']);
const MAX_ITEMS = 25;
const MAX_LINKS = 60;
const MAX_PATHS = 12;
const REPORT_LIMIT_MAX = 100;
const SERVER_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '1.0.0';
  } catch {
    return '1.0.0';
  }
})();
const SERVER_INSTRUCTIONS = 'Weavex exposes local code-graph tools (read-only) plus optional Geniffy engineering-memory tools; results are compact JSON. '
  + 'Call get_weavex_status first; if uninitialized call initialize_weavex then analyze_repository, and if stale call analyze_repository to refresh. '
  + 'Large collections are capped: read each collection\'s total/truncated flags and use limit/offset to page. '
  + 'search_symbols tokenizes natural-language queries and ranks exact name matches first. '
  + 'Memory tools (get_task_context, get_session_briefing, record_engineering_memory, record_session_handover, match_skills, record_session, check_skills, record_skill_outcome, correct_memory) use Geniffy only when memory is enabled and GENIFFY_API_KEY is set; otherwise they report unavailable and all local graph tools still work. record_*/correct_memory write to your Geniffy project space. match_skills returns proven fixes + failed attempts on an error, validated against the current graph; record_session saves whole sessions with tool calls so Geniffy learns skills. Git Guard strict-mode commit/push blocks are auto-remembered as failed approaches and surfaced in get_session_briefing/get_task_context so agents know what causes errors.';
const NODE_TYPE_SET = new Set(Object.keys(NODE_TYPES));
const SEARCH_STOPWORDS = new Set([
  'where', 'is', 'are', 'was', 'were', 'be', 'the', 'a', 'an', 'what', 'which', 'how', 'does', 'do', 'did',
  'handled', 'located', 'find', 'show', 'me', 'in', 'of', 'for', 'to', 'and', 'or', 'it', 'this', 'that',
  'these', 'those', 'by', 'with', 'from', 'on', 'at', 'as', 'not', 'no', 'can', 'could', 'should', 'would',
  'will', 'shall', 'may', 'might', 'must', 'have', 'has', 'had', 'having', 'tell', 'explain', 'describe',
  'list', 'search', 'look', 'lookup', 'see', 'check', 'get', 'all', 'any', 'some', 'my', 'our', 'your',
]);
const mcpAnalysisState = new Map();

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Validate tool arguments against the declared JSON schema (types, ranges, enums, required, closed objects). */
function validateToolArgs(name, toolSpec, args) {
  const schema = toolSpec.inputSchema ?? {};
  const props = schema.properties ?? {};
  for (const reqField of schema.required ?? []) {
    if (args[reqField] === undefined || args[reqField] === null || args[reqField] === '') {
      return `Missing required parameter "${reqField}"`;
    }
  }
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(props, key)) return `Unexpected parameter "${key}" for ${name}`;
  }
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    const spec = props[key];
    if (!spec) continue;
    if (spec.type === 'string') {
      if (typeof value !== 'string') return `Parameter "${key}" must be a string`;
      if (Array.isArray(spec.enum) && !spec.enum.includes(value)) {
        return `Parameter "${key}" must be one of: ${spec.enum.join(', ')}`;
      }
    } else if (spec.type === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value)) return `Parameter "${key}" must be an integer`;
      if (spec.minimum !== undefined && value < spec.minimum) return `Parameter "${key}" must be >= ${spec.minimum}`;
      if (spec.maximum !== undefined && value > spec.maximum) return `Parameter "${key}" must be <= ${spec.maximum}`;
    } else if (spec.type === 'boolean') {
      if (typeof value !== 'boolean') return `Parameter "${key}" must be a boolean`;
    }
  }
  return null;
}

/** Slice a collection with limit/offset and report its true total and truncation state. */
function paginate(list, limit, offset = 0) {
  const arr = Array.isArray(list) ? list : [];
  const items = arr.slice(offset, offset + limit);
  return { items, total: arr.length, truncated: offset + items.length < arr.length };
}

function getAnalysisTracker(absRoot) {
  let entry = mcpAnalysisState.get(absRoot);
  if (!entry) {
    entry = { status: 'idle', phase: null, mode: null, startedAt: null, completedAt: null, nodeCount: 0, edgeCount: 0, error: null, runningPromise: null };
    mcpAnalysisState.set(absRoot, entry);
  }
  return entry;
}

export const MCP_TOOLS = [
  {
    name: 'get_weavex_status',
    description: 'Check whether Weavex is initialized in the configured repository, whether a graph exists, and inspect analysis progress/completion without triggering analysis.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'initialize_weavex',
    description: 'Initialize Weavex local SQLite database (.weavex/project.weavex) for the configured repository without starting analysis.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'analyze_repository',
    description: 'Analyze or reanalyze the configured repository using Weavex deterministic local parsers and save the WORKTREE graph snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['auto', 'structural', 'full'], description: 'Analysis depth: auto (default), structural, or full.' },
        force: { type: 'boolean', description: 'Force reanalysis even when files and capabilities are unchanged.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'search_symbols',
    description: 'Search symbols, files, routes, tables, and services in the indexed graph. The query is tokenized (natural-language stopwords dropped) and all tokens must match name/ID/file/path. Results are relevance-ranked (exact name > prefix > substring > path-only) and paginated; returns total/truncated/offset plus did-you-mean suggestions when empty.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words or substring to match against name, ID, file path, or route path.' },
        type: { type: 'string', description: 'Optional node type filter; must be a known node type (e.g. function, class, route, table, component, application).' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_ITEMS },
        offset: { type: 'integer', minimum: 0, description: 'Skip this many ranked matches (pagination).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_node',
    description: 'Fetch details and direct neighborhood counts for a node by exact ID, unique name, route path, or repository-relative file path. Returns suggestions when not found.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        revision: { type: 'string', description: 'Snapshot revision; defaults to WORKTREE. Other revisions must already be indexed.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_dependencies',
    description: 'List outgoing dependencies of a symbol or file (structural containment edges excluded). Returns count/total/truncated.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        label: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_ITEMS },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_dependents',
    description: 'List incoming dependents/consumers of a symbol, endpoint, or table (structural containment edges excluded). Returns count/total/truncated.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        label: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_ITEMS },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_blast_radius',
    description: 'Compute relationship-aware downstream blast radius for a symbol. Each result path is an array of indices into the shared pathRefs ID table (deduplicated). Returns total/truncated.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: { type: 'string' },
        depth: { type: 'integer', minimum: 1, maximum: 10 },
        scope: { type: 'string', enum: ['all', 'production'] },
        tests: { type: 'boolean' },
      },
      required: ['symbol'],
      additionalProperties: false,
    },
  },
  {
    name: 'assess_change',
    description: 'Quantify the risk of changing a symbol (0-100 score + verdict) from deterministic graph evidence: blast size, hub centrality, cross-service spread, test-coverage gap, uncertainty, complexity. Returns explainable proof paths (per-hop provenance + confidence + file:line) and recommendations. Grounded guidance, not a formal proof.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: { type: 'string' },
        depth: { type: 'integer', minimum: 1, maximum: 10 },
        scope: { type: 'string', enum: ['all', 'production'] },
        proofLimit: { type: 'integer', minimum: 1, maximum: 25 },
        revision: { type: 'string' },
      },
      required: ['symbol'],
      additionalProperties: false,
    },
  },
  {
    name: 'verify_change',
    description: 'Closed verify loop: run the deterministic breaking-change gate + identify (and optionally execute) the exact affected tests for the current diff, returning a verdict (pass/warn/fail), safeToCommit, findings, and proof. Call after editing, before claiming a change is safe. Tests run only when runTests=true.',
    inputSchema: {
      type: 'object',
      properties: {
        base: { type: 'string' },
        target: { type: 'string' },
        staged: { type: 'boolean' },
        runTests: { type: 'boolean', description: 'Execute the affected test commands (default false: identify only).' },
        testTimeoutMs: { type: 'integer', minimum: 1000, maximum: 600000 },
        budget_chars: { type: 'integer', minimum: 500, maximum: 40000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'plan_change',
    description: 'Return the safe, ordered sequence of steps for editing a symbol (blast radius, test gaps, compatibility shim for hubs, cross-service coordination, final verify), grounded in the graph and risk score.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: { type: 'string' },
        intent: { type: 'string', description: 'What you intend to change (optional context).' },
        depth: { type: 'integer', minimum: 1, maximum: 10 },
        revision: { type: 'string' },
        budget_chars: { type: 'integer', minimum: 500, maximum: 40000 },
      },
      required: ['symbol'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_owners',
    description: 'Git-derived ownership and churn for a symbol or file: top authors by commit count, total commits, last-modified, and a churn level (none/low/medium/high). Answers "who owns this and how hot is it?".',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: { type: 'string' },
        file: { type: 'string', description: 'Repository-relative file path (alternative to symbol).' },
        revision: { type: 'string' },
        budget_chars: { type: 'integer', minimum: 500, maximum: 40000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_worktree_changes',
    description: 'Compare HEAD against WORKTREE or staged INDEX and return the structured Change Intelligence report.',
    inputSchema: {
      type: 'object',
      properties: {
        staged: { type: 'boolean', description: 'Compare HEAD -> INDEX instead of HEAD -> WORKTREE.' },
        incoming: { type: 'boolean', description: 'Compare the previous indexed HEAD against the current HEAD.' },
        base: { type: 'string' },
        target: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: REPORT_LIMIT_MAX, description: 'Max items per collection (default 25).' },
        offset: { type: 'integer', minimum: 0, description: 'Skip this many items per collection (pagination).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_breaking_changes',
    description: 'List detected CRITICAL, HIGH, and MEDIUM compatibility findings including API response field breakages.',
    inputSchema: {
      type: 'object',
      properties: {
        staged: { type: 'boolean' },
        incoming: { type: 'boolean' },
        base: { type: 'string' },
        target: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: REPORT_LIMIT_MAX },
        offset: { type: 'integer', minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_affected_tests',
    description: 'Identify tests and suggested commands affected by current worktree or staged changes.',
    inputSchema: {
      type: 'object',
      properties: {
        staged: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: REPORT_LIMIT_MAX },
        offset: { type: 'integer', minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'compare_revisions',
    description: 'Compare two Git revisions or WORKTREE and summarize architectural & contract changes.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string' },
        to: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: REPORT_LIMIT_MAX },
        offset: { type: 'integer', minimum: 0 },
      },
      required: ['from', 'to'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_service_map',
    description: 'Return discovered applications/services/workers and cross-service interactions.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'trace_request',
    description: 'Trace frontend callers -> endpoint -> handlers -> downstream services/tables for a route node or path.',
    inputSchema: {
      type: 'object',
      properties: {
        routeOrSymbol: { type: 'string' },
      },
      required: ['routeOrSymbol'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_task_context',
    description: 'Retrieve concise, source-backed task context for a coding task: Geniffy semantic recall (briefing + search, including prior failed attempts) resolved against the CURRENT local graph, validated for currency (current/stale/missing), expanded with key relationships, ranked/deduped and bounded. Falls back to local graph evidence with semantic.available=false when Geniffy is unconfigured/unavailable. Never fabricates structure.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'The coding task or question in natural language.' },
        limit: { type: 'integer', minimum: 1, maximum: 25 },
        budget_chars: { type: 'integer', minimum: 500, maximum: 40000, description: 'Approximate character budget for the response; truncation is flagged.' },
      },
      required: ['task'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_session_briefing',
    description: 'Get a Geniffy session briefing for the project: goal/focus, open items, decisions, next steps, and prior failed attempts (what was tried, why it failed, what worked instead). Fast, no model call. Returns available=false when memory is unconfigured/unavailable.',
    inputSchema: {
      type: 'object',
      properties: {
        cue: { type: 'string', description: 'The current task/message to focus the briefing (recommended; empty yields a general briefing).' },
        budget_chars: { type: 'integer', minimum: 500, maximum: 40000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'record_engineering_memory',
    description: 'Record an engineering memory to the project Geniffy space: a decision, a failed approach (with why it failed and what to do instead), a verified fix (with evidence), or a risk. Deduplicated by content. Git Guard strict-mode blocks are auto-recorded as failed approaches, so get_session_briefing/get_task_context warn agents about changes that get blocked. Requires memory enabled + GENIFFY_API_KEY; otherwise returns ok=false without affecting local tools.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['decision', 'failed_approach', 'fix', 'risk'] },
        text: { type: 'string', description: 'The memory content. For failed_approach include why it failed; for fix include evidence.' },
        refs: { type: 'string', description: 'Comma-separated Weavex entity ids this memory concerns (e.g. function:src/api.mjs:listUsers).' },
        verified: { type: 'boolean', description: 'True only if proven (tested/observed), not a guess.' },
        session: { type: 'string' },
        why: { type: 'string', description: 'For failed_approach: why it failed / what causes the error (surfaced in the briefing).' },
        instead: { type: 'string', description: 'For failed_approach: what to do instead / the remedy (surfaced in the briefing).' },
      },
      required: ['kind', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'record_session_handover',
    description: 'Save a session handover (done / next / blocked) to the project Geniffy space so a fresh session or different agent can resume. Lists are pipe-separated. Requires memory enabled + GENIFFY_API_KEY.',
    inputSchema: {
      type: 'object',
      properties: {
        done: { type: 'string', description: 'Pipe-separated completed items.' },
        next: { type: 'string', description: 'Pipe-separated next steps.' },
        blocked: { type: 'string', description: 'Pipe-separated blockers.' },
        session: { type: 'string' },
        note: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'match_skills',
    description: 'When a tool call or command FAILS, retrieve the proven fix (a skill card) and prior failed attempts matched by the error\'s own words, then validate each skill\'s mentions (files/symbols) against the CURRENT local graph (currency: current/partial/stale). Read the card before retrying; read the attempts line before re-running the same command. Requires memory enabled + GENIFFY_API_KEY; otherwise available=false.',
    inputSchema: {
      type: 'object',
      properties: {
        error: { type: 'string', description: 'The error text and/or the command that failed (its own words are used to match).' },
        command: { type: 'string', description: 'The command that failed, if any (matched against recorded attempts).' },
        project: { type: 'string', description: 'Project name (defaults to the configured project).' },
      },
      required: ['error'],
      additionalProperties: false,
    },
  },
  {
    name: 'record_session',
    description: 'Save a WHOLE coding session WITH its tool calls so Geniffy learns proven skills and failed attempts from it (a how-to becomes a skill only when a later turn shows a test/build/command passed). messages = the turns [{role, content, name?, tool_calls?}, ...]; session = {id?, tool?, branch?, commits?, model?}. Requires memory enabled + GENIFFY_API_KEY.',
    inputSchema: {
      type: 'object',
      properties: {
        messages: { type: 'array', items: { type: 'object' }, description: 'The session turns in order, tool calls and results included.' },
        session: { type: 'object', description: 'Session metadata: {id?, tool? (claude-code|cursor|codex|opencode|agent), branch?, commits?, model?, remote?, head?}.' },
        title: { type: 'string' },
        project: { type: 'string' },
      },
      required: ['messages'],
      additionalProperties: false,
    },
  },
  {
    name: 'check_skills',
    description: 'Keep learned skills true to the code: for each active skill, check its mentions (files/symbols) against the CURRENT local graph and report found/missing to Geniffy (all present → live; something gone → set aside, then retired). Requires memory enabled + GENIFFY_API_KEY.',
    inputSchema: {
      type: 'object',
      properties: { project: { type: 'string', description: 'Project name (defaults to the configured project).' } },
      additionalProperties: false,
    },
  },
  {
    name: 'record_skill_outcome',
    description: 'After following a matched skill, report whether it helped (true) or failed again (false). Three failures without a success retire the skill. Requires memory enabled + GENIFFY_API_KEY.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { description: 'The skill id (from match_skills).' },
        helped: { type: 'boolean', description: 'True if the fix worked; false if the same error came back.' },
      },
      required: ['id', 'helped'],
      additionalProperties: false,
    },
  },
  {
    name: 'correct_memory',
    description: 'Mark a recalled memory WRONG (it is kept but never used again) and save what is right as a new "Correction" memory. Use when a recalled fact/decision is mistaken, not merely outdated. id is the numeric memory id from search/get_task_context results. Requires memory enabled + GENIFFY_API_KEY.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { description: 'The numeric memory id to correct (from search results).' },
        text: { type: 'string', description: 'What is actually true (saved as a new Correction memory).' },
      },
      required: ['id', 'text'],
      additionalProperties: false,
    },
  },
];

/**
 * Token-budgeting: shrink a response to fit an approximate character budget so
 * agents never receive giant payloads. Recursively halves large arrays and clips
 * long strings, then flags truncation. No-op when the response already fits.
 */
function applyBudget(value, budgetChars) {
  if (!budgetChars || budgetChars <= 0) return value;
  if (JSON.stringify(value).length <= budgetChars) return value;
  const shrink = (v) => {
    if (Array.isArray(v)) {
      let arr = v.map(shrink);
      while (arr.length > 1 && JSON.stringify(arr).length > budgetChars * 0.6) {
        arr = arr.slice(0, Math.max(1, Math.floor(arr.length / 2)));
      }
      return arr;
    }
    if (typeof v === 'string') return v.length > 1500 ? `${v.slice(0, 1500)}…[truncated]` : v;
    if (v && typeof v === 'object') {
      const o = {};
      for (const k of Object.keys(v)) o[k] = shrink(v[k]);
      return o;
    }
    return v;
  };
  const out = shrink(value);
  if (out && typeof out === 'object' && !Array.isArray(out)) return { ...out, truncated: true, budgetChars };
  return { value: out, truncated: true, budgetChars };
}

function briefNode(n) {
  if (!n) return null;
  const out = { id: n.id, name: n.name ?? n.id, type: canonicalLabel(n.type) };
  if (n.kind != null) out.kind = n.kind;
  if (n.file != null) out.file = n.file;
  if (n.line != null) out.line = n.line;
  if (n.endLine != null) out.endLine = n.endLine;
  if (n.method != null) out.method = n.method;
  if (n.path != null) out.path = n.path;
  if (n.signature != null) out.signature = n.signature;
  if (Array.isArray(n.params)) out.params = n.params;
  if (n.returnType != null) out.returnType = n.returnType;
  return out;
}

/** Bounded Levenshtein distance for did-you-mean suggestions (early-exit above max). */
function editDistance(a, b, max = 2) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    for (let j = 0; j <= b.length; j++) prev[j] = cur[j];
  }
  return prev[b.length];
}

/** Rank near-matches for a failed lookup so callers get actionable did-you-mean suggestions. */
function suggestNodes(graph, needle, limit = 5) {
  const q = String(needle ?? '').toLowerCase();
  if (!q) return [];
  const qTokens = new Set(q.split(/[^a-z0-9]+/).filter(Boolean));
  const scored = [];
  for (const n of graph?.nodes ?? []) {
    const name = String(n.name ?? '').toLowerCase();
    const id = String(n.id ?? '').toLowerCase();
    let score = 0;
    if (name === q) score = 100;
    else if (name.includes(q) || (name && q.includes(name))) score = 60;
    else if (id.includes(q)) score = 40;
    else {
      const overlap = name.split(/[^a-z0-9]+/).filter((t) => t && qTokens.has(t)).length;
      if (overlap) score = 20 + overlap;
      else if (q.length >= 3 && Math.abs(name.length - q.length) <= 2) {
        const dist = editDistance(name, q, 2);
        if (dist <= 2) score = 30 - dist;
      }
    }
    if (score) scored.push({ score, n });
  }
  scored.sort((a, b) => b.score - a.score || String(a.n.id).localeCompare(String(b.n.id)));
  return scored.slice(0, limit).map(({ n }) => briefNode(n));
}

/**
 * Read the analyzed source slice for an inline handler so file-scoped call edges can be
 * attributed by line range. Returns null when the file is missing, escapes the repository,
 * or no longer matches the indexed snapshot hash (avoids stale misattribution).
 */
function handlerSourceSlice(absRoot, graph, node) {
  try {
    const rootAbs = resolve(absRoot);
    const abs = resolve(rootAbs, node.file);
    if (abs !== rootAbs && !abs.startsWith(rootAbs + sep)) return null;
    const text = readFileSync(abs, 'utf8');
    const expected = graph?.files?.[node.file];
    if (typeof expected === 'string' && createHash('sha256').update(text).digest('hex') !== expected) return null;
    return text.split(/\r?\n/).slice(node.line - 1, node.endLine).join('\n');
  } catch {
    return null;
  }
}

/**
 * Execute an MCP tool call cleanly against the configured local repository without shell execution.
 */
export async function executeMcpTool(root, name, rawArgs = {}) {
  const absRoot = resolve(root);
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
    return { error: `Configured repository directory does not exist: ${absRoot}` };
  }

  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const toolSpec = MCP_TOOLS.find((t) => t.name === name);
  if (!toolSpec) return { error: `Unknown tool "${name}"` };
  const validationError = validateToolArgs(name, toolSpec, args);
  if (validationError) return { error: validationError };

  const dbFile = databasePath(absRoot);
  const initialized = existsSync(dbFile);
  const tracker = getAnalysisTracker(absRoot);

  if (name === 'get_weavex_status') {
    if (!initialized) {
      return sanitizeValue({
        repository: absRoot,
        initialized: false,
        graphAvailable: false,
        analysisState: tracker.status,
        phase: tracker.phase,
        error: null,
        message: 'Weavex is not initialized in this repository. Call initialize_weavex and analyze_repository to build the graph.',
      });
    }
    const store = openStore(absRoot);
    try {
      const meta = store.listMeta?.() ?? [];
      const worktreeMeta = meta.find((m) => m.revision === 'WORKTREE') ?? null;
      const worktreeGraph = store.load('WORKTREE');
      const graphAvailable = Boolean(worktreeGraph);
      const effectiveState = tracker.runningPromise
        ? 'running'
        : tracker.status !== 'idle'
          ? tracker.status
          : (graphAvailable ? 'completed' : 'not-analyzed');
      let stale = null;
      if (worktreeGraph) {
        try {
          const currentKey = fingerprintTree(headRevision(absRoot), readEligibleWorktreeFiles(absRoot));
          stale = worktreeGraph.worktreeKey !== currentKey;
        } catch {
          stale = null;
        }
      }
      return sanitizeValue({
        repository: absRoot,
        initialized: true,
        graphAvailable,
        analysisState: effectiveState,
        phase: tracker.runningPromise ? tracker.phase : (worktreeGraph?.phase ?? tracker.phase),
        mode: worktreeGraph?.analysis?.mode ?? tracker.mode ?? null,
        nodeCount: worktreeGraph?.nodes?.length ?? worktreeMeta?.nodeCount ?? 0,
        edgeCount: worktreeGraph?.edges?.length ?? worktreeMeta?.edgeCount ?? 0,
        fileCount: Object.keys(worktreeGraph?.files ?? {}).length || worktreeMeta?.fileCount || 0,
        updatedAt: worktreeMeta?.updatedAt ?? tracker.completedAt ?? null,
        revisionCount: meta.length,
        lastError: tracker.error,
        stale,
        ...(stale === true ? { nextStep: 'Worktree changed since the indexed snapshot; call analyze_repository to refresh the graph.' } : {}),
      });
    } finally {
      store.close();
    }
  }

  if (name === 'initialize_weavex') {
    const alreadyInitialized = initialized;
    if (!alreadyInitialized) initStore(absRoot);
    const store = openStore(absRoot);
    try {
      const hasGraph = Boolean(store.load('WORKTREE'));
      return sanitizeValue({
        repository: absRoot,
        initialized: true,
        alreadyInitialized,
        graphAvailable: hasGraph,
        nextStep: hasGraph ? 'Graph already exists. Ready for queries.' : 'Call analyze_repository to analyze this repository.',
      });
    } finally {
      store.close();
    }
  }

  if (name === 'analyze_repository') {
    if (!initialized) {
      return {
        initialized: false,
        graphAvailable: false,
        error: 'Graph unavailable; initialize and analyze first (call initialize_weavex first).',
      };
    }
    let effectiveMode;
    try {
      effectiveMode = args.mode !== undefined ? resolveAnalysisMode(String(args.mode)) : 'auto';
    } catch (err) {
      return { error: err.message };
    }
    if (tracker.runningPromise) {
      const result = await tracker.runningPromise;
      return sanitizeValue(result);
    }
    tracker.status = 'running';
    tracker.phase = 'structural';
    tracker.mode = effectiveMode;
    tracker.startedAt = new Date().toISOString();
    tracker.completedAt = null;
    tracker.error = null;

    const runPromise = (async () => {
      const store = openStore(absRoot);
      try {
        const analyzer = createWorktreeAnalyzer({ store, analysisMode: effectiveMode });
        const graph = await sync(absRoot, store, analyzer, (preview) => {
          tracker.phase = preview?.phase ?? 'structural';
          tracker.nodeCount = preview?.nodes?.length ?? 0;
          tracker.edgeCount = preview?.edges?.length ?? 0;
        }, { forceRefresh: Boolean(args.force), analysisMode: effectiveMode });
        // sync() returns null when its conflict budget is exhausted with nothing ever
        // committed (ST-01). Never publish a phantom "completed" empty graph in that case.
        if (!graph) {
          tracker.status = 'failed';
          tracker.phase = 'conflict';
          tracker.error = 'Analysis could not be committed: sync conflict budget exhausted under continuous edits and no prior snapshot exists.';
          tracker.completedAt = new Date().toISOString();
          return {
            repository: absRoot,
            initialized: true,
            graphAvailable: false,
            analysisState: 'failed',
            error: tracker.error,
            nextStep: 'Retry analyze_repository once concurrent edits settle (optionally force:true).',
          };
        }
        tracker.status = 'completed';
        tracker.phase = graph?.phase ?? 'complete';
        tracker.mode = graph?.analysis?.mode ?? effectiveMode;
        tracker.nodeCount = graph?.nodes?.length ?? 0;
        tracker.edgeCount = graph?.edges?.length ?? 0;
        tracker.completedAt = new Date().toISOString();
        return {
          repository: absRoot,
          initialized: true,
          graphAvailable: true,
          analysisState: 'completed',
          phase: tracker.phase,
          mode: tracker.mode,
          nodeCount: tracker.nodeCount,
          edgeCount: tracker.edgeCount,
          fileCount: Object.keys(graph?.files ?? {}).length,
        };
      } catch (err) {
        tracker.status = 'failed';
        tracker.error = err.message;
        tracker.completedAt = new Date().toISOString();
        return { error: `Analysis failed: ${err.message}` };
      } finally {
        store.close();
      }
    })();

    tracker.runningPromise = runPromise;
    try {
      return sanitizeValue(await runPromise);
    } finally {
      if (tracker.runningPromise === runPromise) tracker.runningPromise = null;
    }
  }

  if (!initialized) {
    return {
      initialized: false,
      graphAvailable: false,
      error: 'Graph unavailable; initialize and analyze first (call initialize_weavex and analyze_repository).',
    };
  }

  const store = openStore(absRoot);
  try {
    const loadGraph = (revision = 'WORKTREE') => {
      const graph = store.load(revision);
      if (!graph) {
        return null;
      }
      return graph;
    };
    const requireGraph = (revision = 'WORKTREE') => {
      const g = loadGraph(revision);
      if (!g) {
        return {
          err: {
            initialized: true,
            graphAvailable: false,
            error: revision === 'WORKTREE'
              ? 'Graph unavailable; initialize and analyze first (call analyze_repository).'
              : `No graph snapshot for revision "${revision}". analyze_repository only builds the WORKTREE snapshot; other revisions must already be indexed (e.g. by the weavex history command). Omit revision to query WORKTREE.`,
          },
        };
      }
      return { graph: g };
    };

    const resolveTarget = (graph, idOrName) => {
      const nodes = graph?.nodes ?? [];
      let hit = nodes.find((n) => n.id === idOrName);
      if (!hit) {
        const byName = nodes.filter((n) => n.name === idOrName || n.path === idOrName);
        if (byName.length === 1) hit = byName[0];
        else if (byName.length > 1) return { ambiguous: byName.slice(0, 8).map(briefNode) };
      }
      if (!hit) {
        const byFile = nodes.filter((n) => n.file === idOrName || n.id === `file:${idOrName}`);
        if (byFile.length === 1) hit = byFile[0];
        else if (byFile.length > 1) {
          const fileNode = byFile.find((n) => canonicalLabel(n.type) === 'file');
          if (fileNode) hit = fileNode;
          else return { ambiguous: byFile.slice(0, 8).map(briefNode) };
        }
      }
      return hit ? { node: hit } : { notFound: true };
    };

    if (name === 'search_symbols') {
      const { graph, err } = requireGraph('WORKTREE');
      if (err) return err;
      const q = String(args.query).trim().toLowerCase();
      const typeFilter = args.type ? canonicalLabel(args.type) : null;
      if (typeFilter && !NODE_TYPE_SET.has(typeFilter)) {
        return { error: `Unknown node type "${args.type}". Valid types include: function, class, route, table, component, application, file, service.` };
      }
      const limit = args.limit ?? MAX_ITEMS;
      const offset = args.offset ?? 0;
      const rawTokens = q.split(/[^a-z0-9_$./:-]+/).filter(Boolean);
      const meaningful = rawTokens.filter((t) => !SEARCH_STOPWORDS.has(t));
      const tokens = meaningful.length ? meaningful : rawTokens;
      const scored = [];
      for (const n of graph.nodes ?? []) {
        if (typeFilter && canonicalLabel(n.type) !== typeFilter) continue;
        const name = String(n.name ?? '').toLowerCase();
        const id = String(n.id ?? '').toLowerCase();
        const file = String(n.file ?? '').toLowerCase();
        const path = String(n.path ?? '').toLowerCase();
        const hay = `${name} ${id} ${file} ${path}`;
        if (!tokens.every((t) => hay.includes(t))) continue;
        let score = 0;
        if (name === q) score = 100;
        else if (q && name.startsWith(q)) score = 80;
        for (const t of tokens) {
          if (name === t) score = Math.max(score, 90);
          else if (name.startsWith(t)) score = Math.max(score, 70);
          else if (name.includes(t)) score = Math.max(score, 60);
          else if (id.includes(t)) score = Math.max(score, 50);
          else if (path.includes(t)) score = Math.max(score, 40);
          else if (file.includes(t)) score = Math.max(score, 30);
        }
        scored.push({ score, n });
      }
      scored.sort((a, b) => b.score - a.score || String(a.n.name ?? '').localeCompare(String(b.n.name ?? '')) || String(a.n.id).localeCompare(String(b.n.id)));
      const total = scored.length;
      const page = scored.slice(offset, offset + limit);
      const results = page.map(({ n }) => briefNode(n));
      const payload = { count: results.length, total, truncated: offset + results.length < total, offset, results };
      if (total === 0) {
        const seen = new Set();
        const suggestions = [];
        for (const term of [q, ...tokens]) {
          for (const s of suggestNodes(graph, term)) {
            if (seen.has(s.id)) continue;
            seen.add(s.id);
            suggestions.push(s);
            if (suggestions.length >= 5) break;
          }
          if (suggestions.length >= 5) break;
        }
        if (suggestions.length) payload.suggestions = suggestions;
        payload.hint = 'No symbols match all query tokens. Try fewer words, an exact symbol name, or one of the suggestions; call search_symbols with a broader term.';
      }
      return sanitizeValue(payload);
    }

    if (name === 'get_node') {
      const { graph, err } = requireGraph(args.revision || 'WORKTREE');
      if (err) return err;
      const res = resolveTarget(graph, String(args.id));
      if (res.notFound) {
        const suggestions = suggestNodes(graph, args.id);
        return { error: `Node "${args.id}" not found`, ...(suggestions.length ? { suggestions } : {}), hint: 'Call search_symbols to discover valid node IDs, or pass a repository-relative file path.' };
      }
      if (res.ambiguous) return { error: `Ambiguous symbol "${args.id}"`, candidates: res.ambiguous };
      const edges = graph.edges ?? [];
      return sanitizeValue({
        node: briefNode(res.node),
        metrics: res.node.metadata?.metrics ?? null,
        outgoingCount: edges.filter((e) => e.source === res.node.id).length,
        incomingCount: edges.filter((e) => e.target === res.node.id).length,
      });
    }

    if (name === 'get_dependencies' || name === 'get_dependents') {
      const { graph, err } = requireGraph('WORKTREE');
      if (err) return err;
      const res = resolveTarget(graph, String(args.id));
      if (res.notFound) {
        const suggestions = suggestNodes(graph, args.id);
        return { error: `Node "${args.id}" not found`, ...(suggestions.length ? { suggestions } : {}), hint: 'Call search_symbols to discover valid node IDs.' };
      }
      if (res.ambiguous) return { error: `Ambiguous symbol "${args.id}"`, candidates: res.ambiguous };
      const byId = new Map((graph.nodes ?? []).map((n) => [n.id, n]));
      const labelFilter = args.label ? canonicalLabel(args.label) : null;
      const limit = args.limit ?? MAX_ITEMS;
      const out = [];
      for (const e of graph.edges ?? []) {
        const lbl = canonicalLabel(e.label);
        if (lbl === 'contains') continue;
        const matchDir = name === 'get_dependencies' ? e.source === res.node.id : e.target === res.node.id;
        if (!matchDir) continue;
        if (labelFilter && lbl !== labelFilter) continue;
        const peer = byId.get(name === 'get_dependencies' ? e.target : e.source);
        if (!peer) continue;
        out.push({ label: lbl, provenance: e.provenance, confidence: e.confidence ?? null, node: briefNode(peer) });
      }
      const total = out.length;
      const items = out.slice(0, limit);
      return sanitizeValue({ id: res.node.id, count: items.length, total, truncated: total > items.length, items });
    }

    if (name === 'get_blast_radius') {
      const { graph, err } = requireGraph('WORKTREE');
      if (err) return err;
      try {
        const opts = normalizeImpactOptions({
          depth: args.depth ?? 5,
          scope: args.scope ?? 'all',
          tests: args.tests ?? false,
        });
        const hits = impact(graph, String(args.symbol), opts);
        const page = hits.slice(0, MAX_ITEMS);
        const pathRefs = [];
        const refIndex = new Map();
        const refFor = (id) => {
          let idx = refIndex.get(id);
          if (idx === undefined) {
            idx = pathRefs.length;
            pathRefs.push(id);
            refIndex.set(id, idx);
          }
          return idx;
        };
        return sanitizeValue({
          symbol: String(args.symbol),
          total: hits.length,
          truncated: hits.length > page.length,
          pathRefs,
          results: page.map((h) => ({
            node: briefNode(h.node),
            hops: h.hops,
            crossService: h.crossService,
            confidence: h.confidence,
            context: h.context,
            path: h.path.map(refFor),
          })),
        });
      } catch (impactErr) {
        return { error: String(impactErr.message).replace(/^--([a-z]+)/i, '$1') };
      }
    }

    if (name === 'assess_change') {
      const { graph, err } = requireGraph(args.revision || 'WORKTREE');
      if (err) return err;
      try {
        const assessment = assessChange(graph, String(args.symbol), {
          depth: args.depth ?? 4,
          scope: args.scope ?? 'all',
          proofLimit: args.proofLimit ?? 8,
        });
        return sanitizeValue(assessment);
      } catch (e) {
        return { error: String(e.message), ...(e.ambiguous ? { candidates: e.ambiguous } : {}) };
      }
    }

    if (name === 'verify_change') {
      const { err } = requireGraph('WORKTREE');
      if (err) return err;
      try {
        const result = await verifyChange({
          root: absRoot,
          store,
          base: args.base ?? 'HEAD',
          target: args.staged ? 'INDEX' : (args.target ?? 'WORKTREE'),
          runTests: Boolean(args.runTests),
          testTimeoutMs: args.testTimeoutMs ?? 120000,
        });
        return sanitizeValue(applyBudget(result, args.budget_chars));
      } catch (e) {
        return { error: String(e.message) };
      }
    }

    if (name === 'plan_change') {
      const { graph, err } = requireGraph(args.revision || 'WORKTREE');
      if (err) return err;
      try {
        const plan = planChange(graph, String(args.symbol), { intent: args.intent ?? null, depth: args.depth ?? 3 });
        return sanitizeValue(applyBudget(plan, args.budget_chars));
      } catch (e) {
        return { error: String(e.message), ...(e.ambiguous ? { candidates: e.ambiguous } : {}) };
      }
    }

    if (name === 'get_owners') {
      const { graph, err } = requireGraph(args.revision || 'WORKTREE');
      if (err) return err;
      try {
        const result = args.file
          ? fileChurn(absRoot, String(args.file))
          : symbolOwnership(graph, absRoot, String(args.symbol));
        return sanitizeValue(applyBudget(result, args.budget_chars));
      } catch (e) {
        return { error: String(e.message), ...(e.ambiguous ? { candidates: e.ambiguous } : {}) };
      }
    }

    if (name === 'get_worktree_changes' || name === 'get_breaking_changes' || name === 'compare_revisions' || name === 'get_affected_tests') {
      const { err } = requireGraph('WORKTREE');
      if (err) return err;
      let base = args.from ?? args.base ?? 'HEAD';
      let target = name === 'compare_revisions'
        ? args.to
        : (args.staged ? 'INDEX' : (args.target ?? 'WORKTREE'));
      if (args.incoming) {
        const transition = store.getMeta?.('last_head_transition');
        if (!transition?.previousHead || !transition?.currentHead) {
          return { hasTransition: false, message: 'No previous indexed HEAD transition recorded yet.' };
        }
        base = transition.previousHead;
        target = transition.currentHead;
      }
      const report = await analyzeChangeReport({ root: absRoot, store, base, target });
      const limit = args.limit ?? MAX_ITEMS;
      const offset = args.offset ?? 0;
      const truncation = {};
      const cap = (key, list, lim = limit, off = offset) => {
        const p = paginate(list, lim, off);
        truncation[key] = { total: p.total, truncated: p.truncated };
        return p.items;
      };
      const capAffectedTests = (at) => {
        if (!at || typeof at !== 'object') return at;
        return { ...at, tests: cap('affectedTests.tests', at.tests), commands: cap('affectedTests.commands', at.commands) };
      };
      if (name === 'get_affected_tests') {
        const at = capAffectedTests(report.affectedTests);
        return sanitizeValue({ base: report.base, target: report.target, ...at, truncation, truncated: Object.values(truncation).some((t) => t.truncated) });
      }
      if (name === 'get_breaking_changes') {
        const breaking = report.findings.filter((f) => ['CRITICAL', 'HIGH', 'MEDIUM'].includes(f.severity));
        return sanitizeValue({
          base: report.base,
          target: report.target,
          breakingCount: breaking.length,
          findings: cap('findings', breaking),
          affectedTests: capAffectedTests(report.affectedTests),
          truncation,
          truncated: Object.values(truncation).some((t) => t.truncated),
        });
      }
      const graphDiff = report.graphDiff ?? {};
      const cappedGraphDiff = {
        ...graphDiff,
        addedNodeIds: cap('graphDiff.addedNodeIds', graphDiff.addedNodeIds),
        removedNodeIds: cap('graphDiff.removedNodeIds', graphDiff.removedNodeIds),
        modifiedNodeIds: cap('graphDiff.modifiedNodeIds', graphDiff.modifiedNodeIds),
        renamedNodes: cap('graphDiff.renamedNodes', graphDiff.renamedNodes),
        removedNodes: cap('graphDiff.removedNodes', graphDiff.removedNodes),
      };
      return sanitizeValue({
        ...report,
        fileChanges: cap('fileChanges', report.fileChanges),
        changes: cap('changes', report.changes),
        contractDiffs: cap('contractDiffs', report.contractDiffs),
        findings: cap('findings', report.findings),
        affectedNodes: cap('affectedNodes', report.affectedNodes),
        affectedServices: cap('affectedServices', report.affectedServices),
        diagnostics: cap('diagnostics', report.diagnostics),
        paths: cap('paths', report.paths, MAX_PATHS, 0),
        graphDiff: cappedGraphDiff,
        affectedTests: capAffectedTests(report.affectedTests),
        truncation,
        truncated: Object.values(truncation).some((t) => t.truncated),
      });
    }

    if (name === 'get_service_map') {
      const { graph, err } = requireGraph('WORKTREE');
      if (err) return err;
      const nodes = graph.nodes ?? [];
      const edges = graph.edges ?? [];
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const isApp = (n) => ['application', 'service'].includes(canonicalLabel(n?.type));
      const services = nodes.filter(isApp).map(briefNode);
      const apps = nodes.filter(isApp);
      const ownersByFile = new Map();
      for (const e of edges) {
        if (canonicalLabel(e.label) !== 'belongs_to' || !String(e.target).startsWith('file:')) continue;
        const owner = byId.get(e.source);
        if (!isApp(owner)) continue;
        const f = e.target.slice(5);
        const list = ownersByFile.get(f) ?? [];
        if (!list.includes(e.source)) list.push(e.source);
        ownersByFile.set(f, list);
      }
      const ownersForNode = (n) => {
        if (!n) return [];
        if (isApp(n)) return [n.id];
        if (!n.file) return [];
        const direct = ownersByFile.get(n.file);
        if (direct?.length) return direct;
        const out = [];
        for (const a of apps) {
          const root = String(a.metadata?.root ?? a.metadata?.path ?? '').replace(/\/$/, '');
          const base = root === '.' ? '' : root;
          if (!base || n.file === base || n.file.startsWith(`${base}/`)) out.push(a.id);
        }
        return out;
      };
      const linkEdges = edges.filter((e) => {
        const lbl = canonicalLabel(e.label);
        if (!['depends_on', 'imports_from', 'calls_service', 'exposes'].includes(lbl)) return false;
        if (lbl === 'exposes') {
          const srcOwners = ownersForNode(byId.get(e.source));
          const tgtOwners = ownersForNode(byId.get(e.target));
          const self = srcOwners.length && tgtOwners.length && srcOwners.some((s) => tgtOwners.includes(s));
          if (self) return false;
        }
        return true;
      });
      const links = linkEdges.slice(0, MAX_LINKS)
        .map((e) => ({ source: e.source, target: e.target, label: canonicalLabel(e.label) }));
      return sanitizeValue({ serviceCount: services.length, services, links, linkTotal: linkEdges.length, truncated: linkEdges.length > links.length });
    }

    if (name === 'trace_request') {
      const { graph, err } = requireGraph('WORKTREE');
      if (err) return err;
      const needle = String(args.routeOrSymbol).toLowerCase();
      const routes = (graph.nodes ?? []).filter((n) =>
        canonicalLabel(n.type) === 'route' &&
        (`${n.id} ${n.name} ${n.path ?? ''}`).toLowerCase().includes(needle),
      );
      if (!routes.length) return { error: `No route matching "${args.routeOrSymbol}" found` };
      const byId = new Map((graph.nodes ?? []).map((n) => [n.id, n]));
      const downstreamLabels = new Set([
        'calls', 'reads_from', 'writes_to', 'fetches', 'requests',
        'publishes', 'enqueues', 'invokes_llm', 'generates_embedding', 'calls_service',
      ]);
      const traces = routes.slice(0, 5).map((r) => {
        const callers = (graph.edges ?? [])
          .filter((e) => e.target === r.id && ['fetches', 'submits_to', 'requests'].includes(canonicalLabel(e.label)))
          .map((e) => {
            const src = byId.get(e.source);
            if (!src) return null;
            const brief = briefNode(src);
            const ln = e.line ?? src.line;
            if (ln != null) brief.line = ln;
            return brief;
          })
          .filter(Boolean);
        const handlers = (graph.edges ?? [])
          .filter((e) => e.source === r.id && canonicalLabel(e.label) === 'handles')
          .map((e) => briefNode(byId.get(e.target)))
          .filter(Boolean);
        const handlerIds = new Set(handlers.map((h) => h.id));
        const seenDownstream = new Set();
        const downstream = [];
        const pushDownstream = (tgt, lbl) => {
          if (!tgt || seenDownstream.has(tgt.id)) return;
          seenDownstream.add(tgt.id);
          downstream.push({ ...briefNode(tgt), via: lbl });
        };
        for (const e of graph.edges ?? []) {
          if (!handlerIds.has(e.source)) continue;
          const lbl = canonicalLabel(e.label);
          if (!downstreamLabels.has(lbl)) continue;
          pushDownstream(byId.get(e.target), lbl);
          if (downstream.length >= MAX_ITEMS) break;
        }
        // Inline Express/anonymous handlers have no outgoing call edges of their own: the
        // analyzer attributes those calls to the FILE node. Recover file-scoped call edges
        // whose call site falls inside the handler's line range, verified against the indexed
        // source snapshot so stale files are never misattributed.
        if (downstream.length < MAX_ITEMS) {
          for (const handlerId of handlerIds) {
            const h = byId.get(handlerId);
            if (!h || !h.file || !Number.isInteger(h.line) || !Number.isInteger(h.endLine) || h.endLine < h.line) continue;
            const hasOutgoing = (graph.edges ?? []).some((e) => e.source === h.id && downstreamLabels.has(canonicalLabel(e.label)));
            if (hasOutgoing) continue;
            const slice = handlerSourceSlice(absRoot, graph, h);
            if (!slice) continue;
            const fileKey = `file:${h.file}`;
            for (const e of graph.edges ?? []) {
              if (e.source !== fileKey) continue;
              const lbl = canonicalLabel(e.label);
              if (!downstreamLabels.has(lbl)) continue;
              const tgt = byId.get(e.target);
              if (!tgt || seenDownstream.has(tgt.id)) continue;
              const targetName = String(tgt.name ?? '');
              if (!targetName || !new RegExp(`\\b${escapeRegExp(targetName)}\\s*\\(`).test(slice)) continue;
              pushDownstream(tgt, lbl);
              if (downstream.length >= MAX_ITEMS) break;
            }
            if (downstream.length >= MAX_ITEMS) break;
          }
        }
        return { route: briefNode(r), callers, handlers, downstream };
      });
      return sanitizeValue({ count: traces.length, traces });
    }

    if (name === 'get_task_context') {
      const { graph, err } = requireGraph('WORKTREE');
      if (err) return err;
      const config = loadMemoryConfig(store);
      const client = clientFromEnv(config);
      const result = await taskContext({ root: absRoot, store, graph, client, task: String(args.task), limit: args.limit ?? 8, budgetChars: args.budget_chars ?? 6000 });
      return sanitizeValue(result);
    }

    if (name === 'get_session_briefing') {
      const config = loadMemoryConfig(store);
      const client = clientFromEnv(config);
      const manifest = loadManifest(store);
      if (!client) {
        return sanitizeValue({ available: false, source: 'local', message: config.enabled ? 'Geniffy unavailable or GENIFFY_API_KEY missing.' : 'Memory not enabled; enable with "weavex memory setup --yes".', briefing: null, attempts: [] });
      }
      try {
        const res = await client.briefing({ project: config.project, cue: String(args.cue ?? '').slice(0, 4000), budget_chars: args.budget_chars ?? 6000, tool: 'weavex' });
        // Surface failed approaches from native attempts AND labelled memories (live Geniffy
        // learns recorded failed approaches as facts, not in the native attempts array).
        const seen = new Set(); const attempts = [];
        const push = (text, why, instead) => { const t = String(text ?? '').trim().slice(0, 400); const k = t.toLowerCase(); if (t && !seen.has(k)) { seen.add(k); attempts.push({ text: t, why: why ?? null, instead: instead ?? null }); } };
        for (const a of (res?.attempts ?? [])) push(a.text ?? a.what, a.why ?? a.reason, a.instead ?? a.what_worked);
        for (const m of (res?.memories ?? [])) { const ml = m.labels ?? m.source?.labels ?? {}; if (isFailedApproachMemory(m, manifest)) push(m.text, ml.why, ml.instead); }
        return sanitizeValue({ available: true, source: 'geniffy', briefing: res?.briefing ?? null, now: res?.now ?? null, due: res?.due ?? null, attempts: attempts.slice(0, 8), lessons: (res?.lessons ?? []).slice(0, 8), memories: (res?.memories ?? []).slice(0, 8) });
      } catch (err) {
        return sanitizeValue({ available: false, source: 'geniffy', error: err.message, code: err.code ?? null, requestId: err.requestId ?? null, briefing: null, attempts: [] });
      }
    }

    if (name === 'record_engineering_memory') {
      const config = loadMemoryConfig(store);
      const client = clientFromEnv(config);
      const refs = String(args.refs ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      try {
        const result = await recordMemory({ root: absRoot, store, client, kind: args.kind, text: String(args.text), refs, verified: Boolean(args.verified), session: args.session ?? null, meta: { why: args.why, instead: args.instead } });
        return sanitizeValue(result);
      } catch (err) {
        return sanitizeValue({ ok: false, error: err.message, code: err.code ?? null, requestId: err.requestId ?? null });
      }
    }

    if (name === 'record_session_handover') {
      const config = loadMemoryConfig(store);
      const client = clientFromEnv(config);
      const splitList = (v) => String(v ?? '').split('|').map((s) => s.trim()).filter(Boolean);
      try {
        const result = await recordHandover({ root: absRoot, store, client, done: splitList(args.done), next: splitList(args.next), blocked: splitList(args.blocked), session: args.session ?? null, note: args.note ?? '' });
        return sanitizeValue(result);
      } catch (err) {
        return sanitizeValue({ ok: false, error: err.message, code: err.code ?? null, requestId: err.requestId ?? null });
      }
    }

    if (name === 'match_skills') {
      const { graph, err } = requireGraph('WORKTREE');
      if (err) return err;
      const config = loadMemoryConfig(store);
      const client = clientFromEnv(config);
      const result = await matchSkills({ root: absRoot, store, graph, client, error: String(args.error), command: args.command ?? null, project: args.project ?? null });
      return sanitizeValue(result);
    }

    if (name === 'record_session') {
      const config = loadMemoryConfig(store);
      const client = clientFromEnv(config);
      try {
        const result = await recordSession({ root: absRoot, store, client, messages: args.messages, session: args.session ?? {}, title: args.title ?? null, project: args.project ?? null });
        return sanitizeValue(result);
      } catch (err) {
        return sanitizeValue({ ok: false, error: err.message, code: err.code ?? null, requestId: err.requestId ?? null });
      }
    }

    if (name === 'check_skills') {
      const { graph, err } = requireGraph('WORKTREE');
      if (err) return err;
      const config = loadMemoryConfig(store);
      const client = clientFromEnv(config);
      try {
        const result = await checkSkills({ root: absRoot, store, graph, client, project: args.project ?? null });
        return sanitizeValue(result);
      } catch (err) {
        return sanitizeValue({ ok: false, error: err.message, code: err.code ?? null, requestId: err.requestId ?? null });
      }
    }

    if (name === 'record_skill_outcome') {
      const config = loadMemoryConfig(store);
      const client = clientFromEnv(config);
      try {
        const result = await skillOutcome({ client, id: args.id, helped: args.helped });
        return sanitizeValue(result);
      } catch (err) {
        return sanitizeValue({ ok: false, error: err.message, code: err.code ?? null, requestId: err.requestId ?? null });
      }
    }

    if (name === 'correct_memory') {
      const config = loadMemoryConfig(store);
      const client = clientFromEnv(config);
      try {
        const result = await correctMemory({ root: absRoot, store, client, id: args.id, text: String(args.text) });
        return sanitizeValue(result);
      } catch (err) {
        return sanitizeValue({ ok: false, error: err.message, code: err.code ?? null, requestId: err.requestId ?? null });
      }
    }

    return { error: `Unhandled tool "${name}"` };
  } finally {
    store.close();
  }
}

/**
 * Start the read-only local MCP JSON-RPC 2.0 stdio server cleanly.
 * Protocol messages are emitted strictly as newline-delimited JSON to stdout; diagnostics to stderr.
 */
export async function startMcpServer(root = process.cwd()) {
  const absRoot = resolve(root);
  loadMemoryEnv(absRoot);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  // Dispatch requests concurrently but emit responses strictly in request order.
  // Each task starts immediately; a promise chain serializes only the writes, so a
  // long analyze_repository no longer blocks status/ping processing. runningPromise
  // dedup and per-call store handles are preserved inside executeMcpTool.
  let tail = Promise.resolve();
  const enqueue = (task) => {
    tail = tail.then(async () => {
      const msg = await task;
      if (msg) send(msg);
    }).catch((err) => {
      process.stderr.write(`weavex mcp dispatch error: ${err.message}\n`);
    });
  };

  const handleRequest = async (req) => {
    const { id, method, params } = req;
    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'weavex', version: SERVER_VERSION },
          instructions: SERVER_INSTRUCTIONS,
        },
      };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    if (method === 'tools/call') {
      const output = await executeMcpTool(absRoot, params?.name, params?.arguments ?? {});
      return {
        jsonrpc: '2.0',
        id,
        result: { isError: Boolean(output?.error), content: [{ type: 'text', text: JSON.stringify(output) }] },
      };
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  };

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    let req;
    try {
      req = JSON.parse(line);
    } catch (err) {
      enqueue(Promise.resolve({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } }));
      continue;
    }
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      enqueue(Promise.resolve({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: expected JSON-RPC object' } }));
      continue;
    }
    const { id, method } = req;
    if (method === 'notifications/initialized' || id === undefined) continue;
    enqueue((async () => {
      try {
        return await handleRequest(req);
      } catch (err) {
        process.stderr.write(`weavex mcp error (${method}): ${err.message}\n`);
        return { jsonrpc: '2.0', id, error: { code: -32603, message: err.message } };
      }
    })());
  }
  await tail;
}
