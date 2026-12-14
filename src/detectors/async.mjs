/**
 * Asynchronous architecture detector for Weavex.
 *
 * Detects and links:
 *   1. Node.js EventEmitter & Socket.IO (emit / on / once / addListener)
 *   2. Bull / BullMQ (Queue / add / Worker / process)
 *   3. Celery (Python @task / @shared_task / .delay / .apply_async / beat_schedule)
 *   4. Cron & Scheduled Tasks (node-cron, cron, NestJS @Cron, Python APScheduler)
 *   5. Redis Pub/Sub, Kafka, and AMQP / RabbitMQ topics
 *
 * Publishers and subscribers are connected to the same canonical
 * `event:${name}`, `queue:${name}`, and `topic:${name}` nodes so indirect
 * asynchronous flows remain connected across files.
 */

import path from 'node:path';
import ts from 'typescript';
import { makeEvidence, PROVENANCE } from '../schema.mjs';
import { programFor } from '../typescript.mjs';
import { applicationModel, ownerOf } from '../applications.mjs';
import { pythonImportModel } from '../python.mjs';

const DETECTOR = 'async';

const JS_EXT_RE = /\.(?:[cm]?js|[cm]?ts|[jt]sx)$/i;
const PY_EXT_RE = /\.py$/i;

const EVENT_PACKAGES = new Set(['events', 'node:events']);
const SOCKET_IO_PACKAGES = new Set(['socket.io', 'socket.io-client']);
const BULL_PACKAGES = new Set(['bull', 'bullmq']);
const NODE_CRON_PACKAGES = new Set(['node-cron']);
const CRON_PACKAGES = new Set(['cron']);
const NEST_SCHEDULE_PACKAGES = new Set(['@nestjs/schedule']);
const REDIS_PACKAGES = new Set(['redis', 'ioredis', '@redis/client']);
const KAFKA_PACKAGES = new Set(['kafkajs']);
const AMQP_PACKAGES = new Set(['amqplib', 'amqplib/callback_api']);

const cleanPath = (value) => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '');

const isFunctionLike = (node) =>
  ts.isFunctionDeclaration(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isArrowFunction(node) ||
  ts.isConstructorDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) ||
  ts.isSetAccessorDeclaration(node);

function getStringLiteralValue(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

function getPropertyNameText(nameNode) {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function getObjectProperty(objLiteral, propName) {
  if (!objLiteral || !ts.isObjectLiteralExpression(objLiteral)) return null;
  for (const prop of objLiteral.properties) {
    if (ts.isPropertyAssignment(prop) && getPropertyNameText(prop.name) === propName) {
      return prop.initializer;
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === propName) {
      return prop.name;
    }
  }
  return null;
}

function getRootIdentifierName(expr) {
  let cur = expr;
  while (cur) {
    if (ts.isIdentifier(cur)) return cur.text;
    if (ts.isPropertyAccessExpression(cur)) cur = cur.expression;
    else if (ts.isParenthesizedExpression(cur)) cur = cur.expression;
    else if (ts.isNonNullExpression(cur)) cur = cur.expression;
    else if (ts.isAsExpression(cur)) cur = cur.expression;
    else return null;
  }
  return null;
}

function getCalleeName(expr) {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

function isExportedDeclaration(node) {
  if (!node.modifiers) return false;
  return node.modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

function resolveLocalModule(fromFile, specifier, allFiles) {
  if (!specifier || !specifier.startsWith('.')) return null;
  const fromDir = path.posix.dirname(fromFile);
  const base = path.posix.normalize(path.posix.join(fromDir, specifier));
  const candidates = [base];
  const exts = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
  for (const ext of exts) candidates.push(`${base}${ext}`);
  for (const ext of exts) candidates.push(`${base}/index${ext}`);
  if (/\.js$/.test(base)) {
    const stem = base.slice(0, -3);
    for (const ext of ['.ts', '.tsx', '.mts', '.cts']) candidates.unshift(`${stem}${ext}`);
  }
  for (const cand of candidates) {
    const cleaned = cleanPath(cand);
    if (Object.hasOwn(allFiles, cleaned)) return cleaned;
  }
  return null;
}

function buildGraphNodeIndex(builder) {
  const byFileLineName = new Map();
  const byFileName = new Map();
  for (const node of builder.nodes.values()) {
    if (!node.file || node.type === 'file') continue;
    const file = cleanPath(node.file);
    if (node.name && node.line != null) {
      const key = `${file}\0${node.line}\0${node.name}`;
      if (!byFileLineName.has(key)) byFileLineName.set(key, []);
      byFileLineName.get(key).push(node);
    }
    if (node.name) {
      const fkey = `${file}\0${node.name}`;
      if (!byFileName.has(fkey)) byFileName.set(fkey, []);
      byFileName.get(fkey).push(node);
    }
  }
  return { byFileLineName, byFileName };
}

function findEnclosingNode(nodeIndex, sf, file, astNode) {
  let name = astNode.name && (ts.isIdentifier(astNode.name) || ts.isStringLiteral(astNode.name))
    ? astNode.name.text
    : null;
  if (ts.isConstructorDeclaration(astNode)) name = 'constructor';
  if (!name && (ts.isFunctionExpression(astNode) || ts.isArrowFunction(astNode))) {
    const parent = astNode.parent;
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
      name = parent.name.text;
    } else if (ts.isBinaryExpression(parent) && parent.right === astNode && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      if (ts.isPropertyAccessExpression(parent.left)) name = parent.left.name.text;
    }
  }
  if (!name) return null;
  const mappedDecl =
    (ts.isFunctionExpression(astNode) || ts.isArrowFunction(astNode)) &&
    (ts.isVariableDeclaration(astNode.parent) ||
      (ts.isBinaryExpression(astNode.parent) && astNode.parent.right === astNode))
      ? astNode.parent
      : astNode;
  const line = getLine(sf, mappedDecl);
  const exact = nodeIndex.byFileLineName.get(`${file}\0${line}\0${name}`);
  if (exact?.length) return exact[0];
  const byName = nodeIndex.byFileName.get(`${file}\0${name}`);
  if (byName?.length === 1) return byName[0];
  return null;
}

function resolveHandlerNode(nodeIndex, file, arg, fileImports, allFiles) {
  if (!arg) return null;
  if (ts.isIdentifier(arg)) {
    const local = nodeIndex.byFileName.get(`${file}\0${arg.text}`);
    if (local?.length) return local[0];
    const imp = fileImports?.get(arg.text);
    if (imp?.localFile) {
      const targetName = imp.imported === 'default' ? 'default' : imp.imported;
      const remote = nodeIndex.byFileName.get(`${imp.localFile}\0${targetName}`);
      if (remote?.length) return remote[0];
    }
  } else if (ts.isPropertyAccessExpression(arg) && ts.isIdentifier(arg.expression) && arg.expression.text === 'this') {
    const local = nodeIndex.byFileName.get(`${file}\0${arg.name.text}`);
    if (local?.length) return local[0];
  }
  return null;
}

function parseSourceFile(file, source, program) {
  if (program) {
    const cwd = process.cwd();
    const abs = path.resolve(cwd, file);
    const existing = program.getSourceFile(abs);
    if (existing) return existing;
  }
  const ext = path.extname(file).toLowerCase();
  const kind =
    ext === '.tsx' || ext === '.jsx'
      ? ts.ScriptKind.TSX
      : ['.js', '.jsx', '.mjs', '.cjs'].includes(ext)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
}

/**
 * Strip Python line comments and triple-quoted docstrings/strings so
 * line-based regex scans don't match commented-out or docstring code.
 */
// Find the closing triple-quote delimiter at/after `from`, skipping occurrences that
// are backslash-escaped: an odd number of consecutive backslashes immediately before
// the delimiter means its first quote is escaped, so it does NOT close the string
// (e.g. '''x\'''' is the string x', closed by the final ''' — not the escaped quote).
function findTripleClose(raw, from, tri) {
  let p = raw.indexOf(tri, from);
  while (p !== -1) {
    let bs = 0;
    for (let k = p - 1; k >= 0 && raw[k] === '\\'; k--) bs++;
    if (bs % 2 === 0) return p;
    p = raw.indexOf(tri, p + 1);
  }
  return -1;
}

function sanitizePythonLines(source) {
  const rawLines = source.split(/\r?\n/);
  const result = [];
  let inTriple = null; // '"""' or "'''"
  let quote = null; // open single/double string, carried across backslash continuations
  let continued = false; // previous physical line ended in an odd number of backslashes

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    let code = '';
    let idx = 0;
    // Reset the open string only when this is NOT a backslash continuation; a continued
    // string keeps its quote state so a '#' inside it on the next line stays literal.
    if (!continued) quote = null;

    while (idx < raw.length) {
      if (inTriple) {
        const endIdx = findTripleClose(raw, idx, inTriple);
        if (endIdx === -1) {
          idx = raw.length;
          break;
        }
        idx = endIdx + 3;
        inTriple = null;
        continue;
      }

      const ch = raw[idx];
      const tri = raw.slice(idx, idx + 3);

      if (quote) {
        code += ch;
        if (ch === '\\' && idx + 1 < raw.length) {
          code += raw[idx + 1];
          idx += 2;
          continue;
        }
        if (ch === quote) quote = null;
        idx++;
        continue;
      }

      if (tri === '"""' || tri === "'''") {
        // Keep a placeholder so decorators/assignments still see valid syntax
        inTriple = tri;
        idx += 3;
        const closeIdx = findTripleClose(raw, idx, tri);
        if (closeIdx !== -1) {
          idx = closeIdx + 3;
          inTriple = null;
        } else {
          idx = raw.length;
        }
        continue;
      }

      if (ch === '"' || ch === "'") {
        quote = ch;
        code += ch;
        idx++;
        continue;
      }

      if (ch === '#') {
        break;
      }

      code += ch;
      idx++;
    }

    // A physical line ending in an odd number of backslashes continues the logical line:
    // carry the open string into the next line (do not reset it / treat its '#' as a
    // comment). Triple-quoted strings span lines via inTriple on their own, so no
    // backslash carry is needed while one is open.
    let trailing = 0;
    for (let k = code.length - 1; k >= 0 && code[k] === '\\'; k--) trailing++;
    continued = !inTriple && trailing % 2 === 1;

    result.push({ line: i + 1, raw, code, indent: raw.search(/\S/) });
  }

  return result;
}

// Scan a balanced-parenthesis argument span starting at the '(' located at column
// `openCol` of `lines[startLine].code`, across continuation lines, ignoring parens
// inside string literals. Returns { args, endLine }: `args` is the inner text without
// the outer parentheses, `endLine` is the index of the line holding the closing ')'.
// Bounded by a sane safety window so a malformed span never scans the whole file.
function scanCallArgs(lines, startLine, openCol) {
  let depth = 0;
  let quote = null;
  let started = false;
  let buf = '';
  let endLine = startLine;
  scan:
  for (let k = startLine; k < Math.min(startLine + 200, lines.length); k++) {
    const s = k === startLine ? lines[k].code.slice(openCol) : lines[k].code;
    for (let c = 0; c < s.length; c++) {
      const ch = s[c];
      if (quote) {
        buf += ch;
        if (ch === '\\' && c + 1 < s.length) { buf += s[c + 1]; c++; }
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; buf += ch; continue; }
      if (ch === '(') { depth++; started = true; buf += ch; continue; }
      if (ch === ')') {
        depth--; buf += ch;
        if (started && depth === 0) { endLine = k; break scan; }
        continue;
      }
      buf += ch;
    }
    endLine = k;
  }
  const args = started && buf.startsWith('(') && buf.endsWith(')') ? buf.slice(1, -1) : '';
  return { args, endLine };
}

// Skip a stacked decorator line (possibly a multiline span) and return the index of
// the line just past it, so a def-search can locate the decorated function.
function skipDecoratorLine(lines, j) {
  const hM = lines[j].code.match(/^\s*@[A-Za-z_][\w.]*/);
  const headLen = hM ? hM[0].length : 1;
  const oi = lines[j].code.slice(headLen).indexOf('(');
  return oi !== -1 ? scanCallArgs(lines, j, headLen + oi).endLine + 1 : j + 1;
}

// Count {/} in a Python code line while IGNORING braces inside string literals.
// `state` carries an open string across lines (null when outside a string):
//   { q: "'" | '"', triple: boolean }. Handles single/double/triple quotes, raw/byte
//   prefixes (the prefix letters are ordinary code; the backslash still escapes the
//   next char so an escaped quote does not close the literal), and backslash escapes.
// Returns { delta, state, stateAtProbe }: `delta` is the net brace change outside
// strings, `state` is the outgoing string state, and `stateAtProbe` is the string
// state at column `probePos` (null when outside a string there; -1 disables probing).
function scanBracesQuoteAware(line, state, probePos = -1) {
  let delta = 0;
  let stateAtProbe = null;
  let probeCaptured = probePos < 0;
  let i = 0;
  const n = line.length;
  while (i < n) {
    if (!probeCaptured && i >= probePos) { stateAtProbe = state; probeCaptured = true; }
    const ch = line[i];
    if (state) {
      if (ch === '\\') { i += 2; continue; } // escape: skip next char (raw strings too)
      if (state.triple) {
        if (ch === state.q && line[i + 1] === state.q && line[i + 2] === state.q) { state = null; i += 3; continue; }
        i++; continue;
      }
      if (ch === state.q) state = null;
      i++; continue;
    }
    if (ch === '"' || ch === "'") {
      if (line[i + 1] === ch && line[i + 2] === ch) { state = { q: ch, triple: true }; i += 3; continue; }
      state = { q: ch, triple: false }; i++; continue;
    }
    if (ch === '{') delta++;
    else if (ch === '}') delta--;
    i++;
  }
  if (!probeCaptured) stateAtProbe = state;
  return { delta, state, stateAtProbe };
}

function getOrCreateSummary() {
  return {
    events: 0,
    eventListeners: 0,
    queues: 0,
    jobs: 0,
    workers: 0,
    scheduledTasks: 0,
    topics: 0,
    edges: 0,
  };
}

/**
 * Detect async architecture patterns across JS/TS and Python files.
 *
 * @param {Record<string, string>} files - Map of relative file path -> source text
 * @param {object} graph - Weavex graph object (may have a TS program attached via programFor)
 * @param {import('../schema.mjs').GraphBuilder} builder - Shared GraphBuilder instance
 * @param {object} [options={}] - Optional configuration
 * @returns {object} Summary counts of detected async nodes and edges
 */
export function detectAsync(files, graph, builder, options = {}) {
  void options;
  const summary = getOrCreateSummary();
  if (!files || !builder) return summary;

  const allFiles = Object.create(null);
  for (const [k, v] of Object.entries(files)) {
    allFiles[cleanPath(k)] = String(v ?? '');
  }

  const program = graph ? programFor(graph) : undefined;
  const nodeIndex = buildGraphNodeIndex(builder);

  const seenNodeIds = new Set();
  const trackAddNode = (raw, counterKey) => {
    const isNew = !builder.hasNode(raw.id) && !seenNodeIds.has(raw.id);
    const node = builder.addNode(raw);
    if (isNew && node) {
      seenNodeIds.add(raw.id);
      if (counterKey && Object.hasOwn(summary, counterKey)) summary[counterKey]++;
    }
    return node;
  };

  const trackAddEdge = (raw) => {
    const edge = builder.addEdge({
      ...raw,
      detector: DETECTOR,
      evidence: raw.evidence ?? [
        makeEvidence({
          file: raw.file,
          line: raw.line,
          detector: DETECTOR,
          method: raw.method,
          provenance: raw.provenance ?? PROVENANCE.EXTRACTED,
          detail: raw.detail,
        }),
      ],
    });
    if (edge) summary.edges++;
    return edge;
  };

  const jsFiles = [];
  const pyFiles = [];
  for (const file of Object.keys(allFiles).sort()) {
    if (JS_EXT_RE.test(file)) jsFiles.push(file);
    else if (PY_EXT_RE.test(file)) pyFiles.push(file);
  }

  // ---------------------------------------------------------------------------
  // JS / TS analysis using TypeScript AST (via programFor(graph))
  // ---------------------------------------------------------------------------
  if (jsFiles.length) {
    const parsedFiles = new Map();
    const importsByFile = new Map();
    // Per-file metadata about tracked local bindings
    const fileState = new Map();

    const makeEmptyState = () => ({
      eventEmitterCtors: new Set(),
      eventEmitterVars: new Set(),
      eventEmitterClasses: new Set(),
      socketIoCtors: new Set(),
      socketIoVars: new Set(),
      bullQueueCtors: new Set(),
      bullWorkerCtors: new Set(),
      bullQueueVars: new Map(), // varName -> queueName
      cronNamespaces: new Set(),
      cronJobCtors: new Set(),
      nestScheduleDecorators: new Set(),
      redisNamespaces: new Set(),
      redisVars: new Set(),
      kafkaCtors: new Set(),
      kafkaProducers: new Set(),
      kafkaConsumers: new Set(),
      amqpNamespaces: new Set(),
      amqpChannels: new Set(),
      exports: new Map(), // exportName -> { kind, queueName? }
    });

    // Pass 1: Collect imports, class inheritance, local constructors, and exports
    for (const file of jsFiles) {
      const sf = parseSourceFile(file, allFiles[file], program);
      parsedFiles.set(file, sf);

      const imports = new Map(); // localName -> { pkg, imported, localFile }
      const state = makeEmptyState();
      importsByFile.set(file, imports);
      fileState.set(file, state);

      // FW-05: resolve the async-resource kind of a local variable for any export form.
      const exportKindFor = (name) => {
        if (state.eventEmitterVars.has(name)) return { kind: 'event_emitter' };
        if (state.bullQueueVars.has(name)) return { kind: 'bull_queue', queueName: state.bullQueueVars.get(name) };
        if (state.socketIoVars.has(name)) return { kind: 'socket_io' };
        if (state.redisVars.has(name)) return { kind: 'redis' };
        if (state.kafkaProducers.has(name)) return { kind: 'kafka_producer' };
        if (state.kafkaConsumers.has(name)) return { kind: 'kafka_consumer' };
        if (state.amqpChannels.has(name)) return { kind: 'amqp_channel' };
        if (state.eventEmitterClasses.has(name)) return { kind: 'event_emitter_class' };
        return null;
      };

      const recordImport = (localName, specifier, imported) => {
        const localFile = resolveLocalModule(file, specifier, allFiles);
        imports.set(localName, { pkg: specifier, imported, localFile });

        if (EVENT_PACKAGES.has(specifier) && (imported === 'EventEmitter' || imported === 'default' || imported === '*')) {
          state.eventEmitterCtors.add(localName);
        }
        if (SOCKET_IO_PACKAGES.has(specifier) && (imported === 'Server' || imported === 'io' || imported === 'default' || imported === 'Socket' || imported === '*')) {
          state.socketIoCtors.add(localName);
        }
        if (BULL_PACKAGES.has(specifier)) {
          if (imported === 'Queue' || (specifier === 'bull' && imported === 'default')) {
            state.bullQueueCtors.add(localName);
          }
          if (imported === 'Worker') {
            state.bullWorkerCtors.add(localName);
          }
        }
        if (NODE_CRON_PACKAGES.has(specifier)) {
          state.cronNamespaces.add(localName);
        }
        if (CRON_PACKAGES.has(specifier) && (imported === 'CronJob' || imported === 'default' || imported === '*')) {
          state.cronJobCtors.add(localName);
        }
        if (NEST_SCHEDULE_PACKAGES.has(specifier) && ['Cron', 'Interval', 'Timeout'].includes(imported)) {
          state.nestScheduleDecorators.add(localName);
        }
        if (REDIS_PACKAGES.has(specifier)) {
          state.redisNamespaces.add(localName);
        }
        if (KAFKA_PACKAGES.has(specifier) && (imported === 'Kafka' || imported === '*')) {
          state.kafkaCtors.add(localName);
        }
        if (AMQP_PACKAGES.has(specifier)) {
          state.amqpNamespaces.add(localName);
        }
      };

      const scanImports = (node) => {
        // ESM import declarations
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.importClause) {
          const spec = node.moduleSpecifier.text;
          const clause = node.importClause;
          if (clause.name) recordImport(clause.name.text, spec, 'default');
          if (clause.namedBindings) {
            if (ts.isNamespaceImport(clause.namedBindings)) {
              recordImport(clause.namedBindings.name.text, spec, '*');
            } else if (ts.isNamedImports(clause.namedBindings)) {
              for (const el of clause.namedBindings.elements) {
                recordImport(el.name.text, spec, (el.propertyName ?? el.name).text);
              }
            }
          }
        }

        // CommonJS require(...)
        if (
          ts.isVariableDeclaration(node) &&
          node.initializer &&
          ts.isCallExpression(node.initializer) &&
          ts.isIdentifier(node.initializer.expression) &&
          node.initializer.expression.text === 'require' &&
          node.initializer.arguments.length === 1
        ) {
          const spec = getStringLiteralValue(node.initializer.arguments[0]);
          if (spec) {
            if (ts.isIdentifier(node.name)) {
              recordImport(node.name.text, spec, 'default');
            } else if (ts.isObjectBindingPattern(node.name)) {
              for (const el of node.name.elements) {
                if (ts.isIdentifier(el.name)) {
                  const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
                  recordImport(el.name.text, spec, imported);
                }
              }
            }
          }
        }

        // `const { EventEmitter } = require('events')` handled above;
        // also `const EventEmitter = require('events').EventEmitter`
        if (
          ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          node.initializer &&
          ts.isPropertyAccessExpression(node.initializer) &&
          ts.isCallExpression(node.initializer.expression) &&
          ts.isIdentifier(node.initializer.expression.expression) &&
          node.initializer.expression.expression.text === 'require' &&
          node.initializer.expression.arguments.length === 1
        ) {
          const spec = getStringLiteralValue(node.initializer.expression.arguments[0]);
          if (spec) recordImport(node.name.text, spec, node.initializer.name.text);
        }

        ts.forEachChild(node, scanImports);
      };
      scanImports(sf);

      const scanBindings = (node) => {
        // Class extending EventEmitter
        if (ts.isClassDeclaration(node) && node.name && node.heritageClauses) {
          for (const clause of node.heritageClauses) {
            if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
            for (const typeExpr of clause.types) {
              const expr = typeExpr.expression;
              const name = ts.isIdentifier(expr)
                ? expr.text
                : ts.isPropertyAccessExpression(expr)
                  ? expr.name.text
                  : null;
              if (name && (state.eventEmitterCtors.has(name) || name === 'EventEmitter')) {
                state.eventEmitterClasses.add(node.name.text);
                if (isExportedDeclaration(node)) {
                  state.exports.set(node.name.text, { kind: 'event_emitter_class' });
                }
              }
            }
          }
        }

        // Variable declarations initialized to emitter / socket / queue / redis / kafka / amqp
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
          const varName = node.name.text;
          let init = node.initializer;
          if (ts.isAwaitExpression(init)) init = init.expression;

          if (ts.isNewExpression(init)) {
            const ctorName = ts.isIdentifier(init.expression)
              ? init.expression.text
              : ts.isPropertyAccessExpression(init.expression)
                ? init.expression.name.text
                : null;
            if (ctorName && (state.eventEmitterCtors.has(ctorName) || state.eventEmitterClasses.has(ctorName))) {
              state.eventEmitterVars.add(varName);
            } else if (ctorName && state.socketIoCtors.has(ctorName)) {
              state.socketIoVars.add(varName);
            } else if (ctorName && state.bullQueueCtors.has(ctorName)) {
              const qName = getStringLiteralValue(init.arguments?.[0]);
              if (qName) state.bullQueueVars.set(varName, qName);
            } else if (ctorName && state.redisNamespaces.has(ctorName)) {
              state.redisVars.add(varName);
            } else if (ctorName && state.kafkaCtors.has(ctorName)) {
              state.kafkaCtors.add(varName);
            }
          } else if (ts.isCallExpression(init)) {
            const callee = init.expression;
            if (ts.isIdentifier(callee)) {
              if (state.socketIoCtors.has(callee.text)) {
                state.socketIoVars.add(varName);
              } else if (state.bullQueueCtors.has(callee.text)) {
                const qName = getStringLiteralValue(init.arguments?.[0]);
                if (qName) state.bullQueueVars.set(varName, qName);
              } else if (state.redisNamespaces.has(callee.text)) {
                state.redisVars.add(varName);
              }
            } else if (ts.isPropertyAccessExpression(callee)) {
              const recv = getRootIdentifierName(callee.expression);
              const method = callee.name.text;
              if (recv && state.redisNamespaces.has(recv) && method === 'createClient') {
                state.redisVars.add(varName);
              } else if (recv && state.redisVars.has(recv) && method === 'duplicate') {
                state.redisVars.add(varName);
              } else if (recv && state.kafkaCtors.has(recv) && method === 'producer') {
                state.kafkaProducers.add(varName);
              } else if (recv && state.kafkaCtors.has(recv) && method === 'consumer') {
                state.kafkaConsumers.add(varName);
              } else if (recv && state.amqpNamespaces.has(recv) && method === 'connect') {
                state.amqpNamespaces.add(varName);
              } else if (recv && state.amqpNamespaces.has(recv) && (method === 'createChannel' || method === 'createConfirmChannel')) {
                state.amqpChannels.add(varName);
              }
            }
          }
        }

        // Track exports
        if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression)) {
          const exp = exportKindFor(node.expression.text);
          if (exp) state.exports.set('default', exp);
        } else if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
          // FW-05: `export { emailQueue }` / `export { queue as emailQueue }` re-exports a member.
          for (const el of node.exportClause.elements) {
            const exp = exportKindFor((el.propertyName ?? el.name).text);
            if (exp) state.exports.set(el.name.text, exp);
          }
        } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          const left = node.left;
          const right = node.right;
          if (
            ts.isPropertyAccessExpression(left) &&
            ts.isIdentifier(left.expression) &&
            left.expression.text === 'module' &&
            left.name.text === 'exports'
          ) {
            if (ts.isIdentifier(right)) {
              const exp = exportKindFor(right.text);
              if (exp) state.exports.set('default', exp);
            } else if (ts.isObjectLiteralExpression(right)) {
              // FW-05: `module.exports = { emailQueue }` exports each known member by key.
              for (const prop of right.properties) {
                if (ts.isShorthandPropertyAssignment(prop)) {
                  const exp = exportKindFor(prop.name.text);
                  if (exp) state.exports.set(prop.name.text, exp);
                } else if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && ts.isIdentifier(prop.initializer)) {
                  const exp = exportKindFor(prop.initializer.text);
                  if (exp) state.exports.set(prop.name.text, exp);
                }
              }
            }
          }
        }

        ts.forEachChild(node, scanBindings);
      };
      scanBindings(sf);

      // Register named exported variables
      for (const stmt of sf.statements) {
        if (ts.isVariableStatement(stmt) && isExportedDeclaration(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (!ts.isIdentifier(decl.name)) continue;
            const n = decl.name.text;
            if (state.eventEmitterVars.has(n)) state.exports.set(n, { kind: 'event_emitter' });
            else if (state.bullQueueVars.has(n)) state.exports.set(n, { kind: 'bull_queue', queueName: state.bullQueueVars.get(n) });
            else if (state.socketIoVars.has(n)) state.exports.set(n, { kind: 'socket_io' });
            else if (state.redisVars.has(n)) state.exports.set(n, { kind: 'redis' });
            else if (state.kafkaProducers.has(n)) state.exports.set(n, { kind: 'kafka_producer' });
            else if (state.kafkaConsumers.has(n)) state.exports.set(n, { kind: 'kafka_consumer' });
            else if (state.amqpChannels.has(n)) state.exports.set(n, { kind: 'amqp_channel' });
          }
        }
      }
    }

    // Propagate exported emitters/queues/clients across local imports (2 rounds handles chains)
    for (let pass = 0; pass < 2; pass++) {
      for (const file of jsFiles) {
        const imports = importsByFile.get(file);
        const state = fileState.get(file);
        for (const [localName, imp] of imports) {
          if (!imp.localFile) continue;
          const targetState = fileState.get(imp.localFile);
          if (!targetState) continue;
          const exp = targetState.exports.get(imp.imported);
          if (!exp) continue;
          if (exp.kind === 'event_emitter') state.eventEmitterVars.add(localName);
          else if (exp.kind === 'event_emitter_class') state.eventEmitterClasses.add(localName);
          else if (exp.kind === 'socket_io') state.socketIoVars.add(localName);
          else if (exp.kind === 'bull_queue' && exp.queueName) state.bullQueueVars.set(localName, exp.queueName);
          else if (exp.kind === 'redis') state.redisVars.add(localName);
          else if (exp.kind === 'kafka_producer') state.kafkaProducers.add(localName);
          else if (exp.kind === 'kafka_consumer') state.kafkaConsumers.add(localName);
          else if (exp.kind === 'amqp_channel') state.amqpChannels.add(localName);
        }
      }
    }

    // Pass 2: Emit nodes and edges for each JS/TS file
    for (const file of jsFiles) {
      const sf = parsedFiles.get(file);
      const state = fileState.get(file);
      const imports = importsByFile.get(file);
      const fileNodeId = `file:${file}`;

      const callerStack = [];
      let currentClassIsEmitter = false;

      const isKnownEmitterReceiver = (expr) => {
        if (expr.kind === ts.SyntaxKind.ThisKeyword) return currentClassIsEmitter;
        const root = getRootIdentifierName(expr);
        if (!root) return false;
        return state.eventEmitterVars.has(root) || state.socketIoVars.has(root);
      };

      const isSocketIoReceiver = (expr) => {
        const root = getRootIdentifierName(expr);
        return Boolean(root && state.socketIoVars.has(root));
      };

      const isRedisReceiver = (expr) => {
        const root = getRootIdentifierName(expr);
        return Boolean(root && state.redisVars.has(root));
      };

      const isKafkaProducer = (expr) => {
        const root = getRootIdentifierName(expr);
        return Boolean(root && state.kafkaProducers.has(root));
      };

      const isKafkaConsumer = (expr) => {
        const root = getRootIdentifierName(expr);
        return Boolean(root && state.kafkaConsumers.has(root));
      };

      const isAmqpChannel = (expr) => {
        const root = getRootIdentifierName(expr);
        return Boolean(root && state.amqpChannels.has(root));
      };

      const emitEvent = (eventName, sourceId, line, method, isSocket = false) => {
        const eventId = `event:${eventName}`;
        trackAddNode(
          {
            id: eventId,
            type: 'event',
            name: eventName,
            metadata: { framework: isSocket ? 'socket.io' : 'event_emitter' },
          },
          'events',
        );
        trackAddEdge({
          source: sourceId,
          target: eventId,
          label: 'publishes',
          provenance: PROVENANCE.EXTRACTED,
          file,
          line,
          method,
          detail: `Emits event '${eventName}'`,
        });
      };

      const emitEventListener = (eventName, handlerArg, sourceId, line, method, isSocket = false) => {
        const eventId = `event:${eventName}`;
        trackAddNode(
          {
            id: eventId,
            type: 'event',
            name: eventName,
            metadata: { framework: isSocket ? 'socket.io' : 'event_emitter' },
          },
          'events',
        );
        const listenerId = `event_listener:${file}:${line}:${eventName}`;
        trackAddNode(
          {
            id: listenerId,
            type: 'event_listener',
            name: `${eventName} listener`,
            file,
            line,
            metadata: { event: eventName, framework: isSocket ? 'socket.io' : 'event_emitter' },
          },
          'eventListeners',
        );
        trackAddEdge({
          source: sourceId,
          target: listenerId,
          label: 'contains',
          provenance: PROVENANCE.EXTRACTED,
          file,
          line,
          method,
          detail: `Registers listener for '${eventName}'`,
        });
        trackAddEdge({
          source: listenerId,
          target: eventId,
          label: 'subscribes_to',
          provenance: PROVENANCE.EXTRACTED,
          file,
          line,
          method,
          detail: `Subscribes to event '${eventName}'`,
        });
        const handlerNode = resolveHandlerNode(nodeIndex, file, handlerArg, imports, allFiles);
        if (handlerNode) {
          trackAddEdge({
            source: listenerId,
            target: handlerNode.id,
            label: 'invokes_callback',
            provenance: PROVENANCE.RESOLVED,
            file,
            line,
            method,
            detail: `Dispatches '${eventName}' to ${handlerNode.name}`,
          });
        }
      };

      const emitTopicPublish = (topicName, sourceId, line, method, framework) => {
        const topicId = `topic:${topicName}`;
        trackAddNode(
          {
            id: topicId,
            type: 'topic',
            name: topicName,
            metadata: { framework },
          },
          'topics',
        );
        trackAddEdge({
          source: sourceId,
          target: topicId,
          label: 'publishes',
          provenance: PROVENANCE.EXTRACTED,
          file,
          line,
          method,
          detail: `Publishes to ${framework} topic '${topicName}'`,
        });
      };

      const emitTopicSubscribe = (topicName, handlerArg, sourceId, line, method, framework) => {
        const topicId = `topic:${topicName}`;
        trackAddNode(
          {
            id: topicId,
            type: 'topic',
            name: topicName,
            metadata: { framework },
          },
          'topics',
        );
        trackAddEdge({
          source: sourceId,
          target: topicId,
          label: 'subscribes_to',
          provenance: PROVENANCE.EXTRACTED,
          file,
          line,
          method,
          detail: `Subscribes to ${framework} topic '${topicName}'`,
        });
        const handlerNode = resolveHandlerNode(nodeIndex, file, handlerArg, imports, allFiles);
        if (handlerNode && handlerNode.id !== sourceId) {
          trackAddEdge({
            source: handlerNode.id,
            target: topicId,
            label: 'subscribes_to',
            provenance: PROVENANCE.RESOLVED,
            file,
            line,
            method,
            detail: `Handler consumes ${framework} topic '${topicName}'`,
          });
        }
      };

      const emitScheduledTask = (name, schedule, sourceId, targetHandler, line, method, framework) => {
        const taskId = `scheduled_task:${file}:${line}:${name}`;
        trackAddNode(
          {
            id: taskId,
            type: 'scheduled_task',
            name,
            file,
            line,
            metadata: { schedule, framework },
          },
          'scheduledTasks',
        );
        trackAddEdge({
          source: sourceId,
          target: taskId,
          label: 'schedules',
          provenance: PROVENANCE.EXTRACTED,
          file,
          line,
          method,
          detail: `Schedules '${name}' (${schedule})`,
        });
        if (targetHandler) {
          trackAddEdge({
            source: taskId,
            target: targetHandler.id,
            label: 'triggers',
            provenance: PROVENANCE.RESOLVED,
            file,
            line,
            method,
            detail: `Triggers ${targetHandler.name}`,
          });
        }
      };

      const walk = (node) => {
        const prevClassEmitter = currentClassIsEmitter;
        let pushedCaller = false;

        if (ts.isClassDeclaration(node) && node.name && state.eventEmitterClasses.has(node.name.text)) {
          currentClassIsEmitter = true;
        }

        if (isFunctionLike(node)) {
          const fnNode = findEnclosingNode(nodeIndex, sf, file, node);
          if (fnNode) {
            callerStack.push(fnNode.id);
            pushedCaller = true;
          }
        }

        const sourceId = callerStack.at(-1) ?? fileNodeId;

        // NestJS @Cron / @Interval / @Timeout decorators on methods
        if (ts.isMethodDeclaration(node) && ts.canHaveDecorators(node)) {
          const decorators = ts.getDecorators(node) ?? [];
          for (const dec of decorators) {
            if (!ts.isCallExpression(dec.expression)) continue;
            const decName = getCalleeName(dec.expression.expression);
            if (!decName || !state.nestScheduleDecorators.has(decName)) continue;
            const arg0 = dec.expression.arguments[0];
            const sched = arg0 ? (getStringLiteralValue(arg0) ?? arg0.getText(sf)) : 'unspecified';
            const methodName = getPropertyNameText(node.name) ?? 'anonymous';
            const methodNode = findEnclosingNode(nodeIndex, sf, file, node);
            emitScheduledTask(
              methodName,
              sched,
              fileNodeId,
              methodNode,
              getLine(sf, dec),
              `@${decName}`,
              'nestjs-schedule',
            );
          }
        }

        // `new Queue('name', ...)` / `new Worker('name', processor)` / `new CronJob('expr', onTick)`
        if (ts.isNewExpression(node)) {
          const ctorName = ts.isIdentifier(node.expression)
            ? node.expression.text
            : ts.isPropertyAccessExpression(node.expression)
              ? node.expression.name.text
              : null;
          const line = getLine(sf, node);

          if (ctorName && state.bullQueueCtors.has(ctorName)) {
            const queueName = getStringLiteralValue(node.arguments?.[0]);
            if (queueName) {
              const queueId = `queue:${queueName}`;
              trackAddNode(
                {
                  id: queueId,
                  type: 'queue',
                  name: queueName,
                  metadata: { framework: 'bullmq' },
                },
                'queues',
              );
              trackAddEdge({
                source: sourceId,
                target: queueId,
                label: 'contains',
                provenance: PROVENANCE.EXTRACTED,
                file,
                line,
                method: 'new Queue',
                detail: `Declares queue '${queueName}'`,
              });
            }
          } else if (ctorName && state.bullWorkerCtors.has(ctorName)) {
            const queueName = getStringLiteralValue(node.arguments?.[0]);
            if (queueName) {
              const queueId = `queue:${queueName}`;
              const workerId = `worker:${file}:${queueName}`;
              trackAddNode(
                { id: queueId, type: 'queue', name: queueName, metadata: { framework: 'bullmq' } },
                'queues',
              );
              trackAddNode(
                {
                  id: workerId,
                  type: 'worker',
                  name: `${queueName} worker`,
                  file,
                  line,
                  metadata: { queue: queueName, framework: 'bullmq' },
                },
                'workers',
              );
              trackAddEdge({
                source: workerId,
                target: queueId,
                label: 'consumes',
                provenance: PROVENANCE.EXTRACTED,
                file,
                line,
                method: 'new Worker',
                detail: `Consumes jobs from queue '${queueName}'`,
              });
              const procNode = resolveHandlerNode(nodeIndex, file, node.arguments?.[1], imports, allFiles);
              if (procNode) {
                trackAddEdge({
                  source: workerId,
                  target: procNode.id,
                  label: 'invokes_callback',
                  provenance: PROVENANCE.RESOLVED,
                  file,
                  line,
                  method: 'new Worker',
                  detail: `Processes jobs with ${procNode.name}`,
                });
              }
            }
          } else if (ctorName && state.cronJobCtors.has(ctorName)) {
            const expr = node.arguments?.[0] ? (getStringLiteralValue(node.arguments[0]) ?? node.arguments[0].getText(sf)) : 'unspecified';
            const handlerNode = resolveHandlerNode(nodeIndex, file, node.arguments?.[1], imports, allFiles);
            emitScheduledTask(
              handlerNode?.name ?? `cron:${expr}`,
              expr,
              sourceId,
              handlerNode,
              line,
              'new CronJob',
              'cron',
            );
          }
        }

        // Call expressions
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
          const recv = node.expression.expression;
          const method = node.expression.name.text;
          const args = node.arguments;
          const line = getLine(sf, node);
          const rootName = getRootIdentifierName(recv);

          // 1. EventEmitter & Socket.IO
          if (isKnownEmitterReceiver(recv)) {
            const isSocket = isSocketIoReceiver(recv);
            const eventName = getStringLiteralValue(args[0]);
            if (eventName) {
              if (method === 'emit') {
                emitEvent(eventName, sourceId, line, `${rootName ?? 'this'}.emit`, isSocket);
              } else if (method === 'on' || method === 'once' || method === 'addListener') {
                emitEventListener(eventName, args[1], sourceId, line, `${rootName ?? 'this'}.${method}`, isSocket);
              }
            }
          }

          // 2. Bull / BullMQ queue operations
          if (rootName && state.bullQueueVars.has(rootName)) {
            const queueName = state.bullQueueVars.get(rootName);
            const queueId = `queue:${queueName}`;
            if (method === 'add') {
              const firstStr = getStringLiteralValue(args[0]);
              const jobName = firstStr ?? 'default';
              const jobId = `job:${queueName}:${jobName}`;
              trackAddNode(
                { id: queueId, type: 'queue', name: queueName, metadata: { framework: 'bullmq' } },
                'queues',
              );
              trackAddNode(
                {
                  id: jobId,
                  type: 'job',
                  name: jobName,
                  metadata: { queue: queueName, framework: 'bullmq' },
                },
                'jobs',
              );
              trackAddEdge({
                source: sourceId,
                target: queueId,
                label: 'enqueues',
                provenance: PROVENANCE.EXTRACTED,
                file,
                line,
                method: `${rootName}.add`,
                detail: `Enqueues job '${jobName}' on queue '${queueName}'`,
              });
              trackAddEdge({
                source: sourceId,
                target: jobId,
                label: 'enqueues',
                provenance: PROVENANCE.EXTRACTED,
                file,
                line,
                method: `${rootName}.add`,
                detail: `Enqueues job '${jobName}'`,
              });
            } else if (method === 'addBulk') {
              trackAddNode(
                { id: queueId, type: 'queue', name: queueName, metadata: { framework: 'bullmq' } },
                'queues',
              );
              trackAddEdge({
                source: sourceId,
                target: queueId,
                label: 'enqueues',
                provenance: PROVENANCE.EXTRACTED,
                file,
                line,
                method: `${rootName}.addBulk`,
                detail: `Enqueues bulk jobs on queue '${queueName}'`,
              });
            } else if (method === 'process') {
              const workerId = `worker:${file}:${queueName}`;
              trackAddNode(
                { id: queueId, type: 'queue', name: queueName, metadata: { framework: 'bull' } },
                'queues',
              );
              trackAddNode(
                {
                  id: workerId,
                  type: 'worker',
                  name: `${queueName} worker`,
                  file,
                  line,
                  metadata: { queue: queueName, framework: 'bull' },
                },
                'workers',
              );
              trackAddEdge({
                source: workerId,
                target: queueId,
                label: 'consumes',
                provenance: PROVENANCE.EXTRACTED,
                file,
                line,
                method: `${rootName}.process`,
                detail: `Consumes jobs from queue '${queueName}'`,
              });
              const procArg = args.find((a) => !getStringLiteralValue(a) && !ts.isNumericLiteral(a));
              const procNode = resolveHandlerNode(nodeIndex, file, procArg, imports, allFiles);
              if (procNode) {
                trackAddEdge({
                  source: workerId,
                  target: procNode.id,
                  label: 'invokes_callback',
                  provenance: PROVENANCE.RESOLVED,
                  file,
                  line,
                  method: `${rootName}.process`,
                  detail: `Processes jobs with ${procNode.name}`,
                });
              }
            }
          }

          // 3. node-cron: cron.schedule('expr', handler)
          if (rootName && state.cronNamespaces.has(rootName) && method === 'schedule') {
            const expr = args[0] ? (getStringLiteralValue(args[0]) ?? args[0].getText(sf)) : 'unspecified';
            const handlerNode = resolveHandlerNode(nodeIndex, file, args[1], imports, allFiles);
            emitScheduledTask(
              handlerNode?.name ?? `cron:${expr}`,
              expr,
              sourceId,
              handlerNode,
              line,
              `${rootName}.schedule`,
              'node-cron',
            );
          }

          // 4. cron: CronJob.from({ cronTime, onTick })
          if (rootName && state.cronJobCtors.has(rootName) && method === 'from' && args[0] && ts.isObjectLiteralExpression(args[0])) {
            const cronTimeProp = getObjectProperty(args[0], 'cronTime');
            const onTickProp = getObjectProperty(args[0], 'onTick');
            const expr = cronTimeProp ? (getStringLiteralValue(cronTimeProp) ?? cronTimeProp.getText(sf)) : 'unspecified';
            const handlerNode = resolveHandlerNode(nodeIndex, file, onTickProp, imports, allFiles);
            emitScheduledTask(
              handlerNode?.name ?? `cron:${expr}`,
              expr,
              sourceId,
              handlerNode,
              line,
              `${rootName}.from`,
              'cron',
            );
          }

          // 5. Redis Pub/Sub
          if (isRedisReceiver(recv)) {
            const channel = getStringLiteralValue(args[0]);
            if (channel) {
              if (method === 'publish') {
                emitTopicPublish(channel, sourceId, line, `${rootName}.publish`, 'redis');
              } else if (method === 'subscribe' || method === 'psubscribe') {
                emitTopicSubscribe(channel, args[1], sourceId, line, `${rootName}.${method}`, 'redis');
              }
            }
          }

          // 6. Kafka producer.send / consumer.subscribe
          if (isKafkaProducer(recv)) {
            if (method === 'send' && args[0] && ts.isObjectLiteralExpression(args[0])) {
              const topic = getStringLiteralValue(getObjectProperty(args[0], 'topic'));
              if (topic) emitTopicPublish(topic, sourceId, line, `${rootName}.send`, 'kafka');
            } else if (method === 'sendBatch' && args[0] && ts.isObjectLiteralExpression(args[0])) {
              const list = getObjectProperty(args[0], 'topicMessages');
              if (list && ts.isArrayLiteralExpression(list)) {
                for (const el of list.elements) {
                  const topic = getStringLiteralValue(getObjectProperty(el, 'topic'));
                  if (topic) emitTopicPublish(topic, sourceId, line, `${rootName}.sendBatch`, 'kafka');
                }
              }
            }
          }
          if (isKafkaConsumer(recv) && method === 'subscribe' && args[0] && ts.isObjectLiteralExpression(args[0])) {
            const single = getStringLiteralValue(getObjectProperty(args[0], 'topic'));
            if (single) emitTopicSubscribe(single, null, sourceId, line, `${rootName}.subscribe`, 'kafka');
            const multi = getObjectProperty(args[0], 'topics');
            if (multi && ts.isArrayLiteralExpression(multi)) {
              for (const el of multi.elements) {
                const t = getStringLiteralValue(el);
                if (t) emitTopicSubscribe(t, null, sourceId, line, `${rootName}.subscribe`, 'kafka');
              }
            }
          }

          // 7. AMQP / RabbitMQ channel operations
          if (isAmqpChannel(recv)) {
            const targetName = getStringLiteralValue(args[0]);
            if (targetName) {
              if (method === 'sendToQueue') {
                emitTopicPublish(targetName, sourceId, line, `${rootName}.sendToQueue`, 'amqp');
              } else if (method === 'publish') {
                emitTopicPublish(targetName, sourceId, line, `${rootName}.publish`, 'amqp');
              } else if (method === 'consume') {
                emitTopicSubscribe(targetName, args[1], sourceId, line, `${rootName}.consume`, 'amqp');
              }
            }
          }
        }

        ts.forEachChild(node, walk);

        if (pushedCaller) callerStack.pop();
        currentClassIsEmitter = prevClassEmitter;
      };

      walk(sf);
    }
  }

  // ---------------------------------------------------------------------------
  // Python analysis (AST-safe line scanner: strips comments & docstrings)
  // ---------------------------------------------------------------------------
  if (pyFiles.length) {
    // First pass: collect Celery task definitions across all Python files.
    // Tasks are indexed per file (and per name) so a caller resolves through its
    // own import binding / application scope, never a global last-wins name map
    // that would cross application boundaries on a name collision.
    // Per-file task tables with SEPARATE namespaces: `funcs` maps function names to
    // jobs (the DELAY path resolves function objects), `names` maps registered custom
    // name= strings to jobs (the BEAT path resolves task names). A shared namespace
    // would let a custom name= clobber another task's function-name key.
    const celeryTasksByFile = new Map(); // file -> { funcs: Map<funcName, jobId>, names: Map<customName, jobId> }
    const pyMetaByFile = new Map();
    const appModel = applicationModel(allFiles, graph);
    // Import-legitimacy model: a caller may link to a task in its own application or
    // in shared/enclosing/library code it is allowed to import, never a sibling app.
    const pyFileMap = Object.create(null);
    for (const file of pyFiles) pyFileMap[file] = allFiles[file];
    const importModel = pythonImportModel(pyFileMap, appModel?.pythonModel);
    // Already application-scoped import bindings resolved by the Python passes.
    const pyImportBindings = new Map(); // file -> Map<localName, { file, symbol }>
    const pythonMeta = graph?._pythonMeta ?? {};
    for (const file of pyFiles) {
      const bindings = new Map();
      for (const imp of pythonMeta[file]?.imports ?? []) {
        if (imp.kind === 'from') {
          for (const n of imp.names ?? []) {
            if (n.name === '*') continue;
            // Per-name resolvedFile: a multi-name `from pkg import tasks, other` binds
            // each local to its MEMBER module (n.resolvedFile), not the entry-level
            // package (imp.resolvedFile). Mirror backend-python.mjs: a name that resolves
            // to a member module is a module binding ('*'), else a symbol of the target.
            const resolved = n.resolvedFile ?? imp.resolvedFile;
            if (!resolved) continue;
            bindings.set(n.asname ?? n.name, { file: resolved, symbol: n.resolvedFile ? '*' : n.name });
          }
        } else if (imp.kind === 'import') {
          const resolved = imp.resolvedFile;
          if (!resolved) continue;
          for (const n of imp.names ?? []) {
            bindings.set(n.asname ?? n.name.split('.')[0], { file: resolved, symbol: '*' });
          }
        }
      }
      pyImportBindings.set(file, bindings);
    }

    for (const file of pyFiles) {
      const lines = sanitizePythonLines(allFiles[file]);
      const hasCeleryImport = lines.some(({ code }) => /\b(?:from\s+celery\s+import|import\s+celery)\b/.test(code));
      const hasApSchedulerImport = lines.some(({ code }) => /\b(?:from\s+apscheduler|import\s+apscheduler)\b/.test(code));
      const hasRedisImport = lines.some(({ code }) => /\b(?:import\s+redis|from\s+redis\s+import)\b/.test(code));
      const hasPikaImport = lines.some(({ code }) => /\b(?:import\s+pika|from\s+pika\s+import)\b/.test(code));

      const celeryApps = new Set(['celery', 'app']);
      const redisClients = new Set();
      const schedulerVars = new Set(['scheduler']);
      const amqpChannels = new Set();

      for (const { code } of lines) {
        const appMatch = code.match(/\b([A-Za-z_]\w*)\s*=\s*Celery\s*\(/);
        if (appMatch) celeryApps.add(appMatch[1]);

        if (hasRedisImport) {
          const redisMatch = code.match(/\b([A-Za-z_]\w*)\s*=\s*(?:redis\.)?(?:Strict)?Redis\s*\(/);
          if (redisMatch) redisClients.add(redisMatch[1]);
          const pubsubMatch = code.match(/\b([A-Za-z_]\w*)\s*=\s*([A-Za-z_]\w*)\.pubsub\s*\(/);
          if (pubsubMatch && redisClients.has(pubsubMatch[2])) redisClients.add(pubsubMatch[1]);
        }

        if (hasApSchedulerImport) {
          const schedMatch = code.match(/\b([A-Za-z_]\w*)\s*=\s*\w*Scheduler\s*\(/);
          if (schedMatch) schedulerVars.add(schedMatch[1]);
        }

        if (hasPikaImport) {
          const chMatch = code.match(/\b([A-Za-z_]\w*)\s*=\s*\w+\.channel\s*\(/);
          if (chMatch) amqpChannels.add(chMatch[1]);
        }
      }

      const fileMeta = {
        lines,
        hasCeleryImport,
        hasApSchedulerImport,
        hasRedisImport,
        hasPikaImport,
        celeryApps,
        redisClients,
        schedulerVars,
        amqpChannels,
      };
      pyMetaByFile.set(file, fileMeta);

      // Register Celery tasks. Decorator arguments may span multiple lines
      // (bind=True, autoretry_for=(...), retry_kwargs={...}); capture the full
      // @app.task(...) / @shared_task(...) span with balanced parentheses.
      if (hasCeleryImport || [...lines].some(({ code }) => /@shared_task\b/.test(code))) {
        for (let i = 0; i < lines.length; i++) {
          const { code, line } = lines[i];
          const headMatch = code.match(/^\s*@(shared_task|[A-Za-z_]\w*\.task)\b/);
          if (!headMatch) continue;
          const decorator = headMatch[1];
          const isShared = decorator === 'shared_task';
          const isAppTask = decorator.endsWith('.task') && celeryApps.has(decorator.slice(0, -5));
          if (!isShared && !isAppTask) continue;

          // Scan the argument span (if any) with balanced parentheses across lines,
          // ignoring parentheses inside string literals.
          const afterHead = code.slice(headMatch[0].length);
          const openIdx = afterHead.indexOf('(');
          let decArgs = '';
          let endLine = i;
          if (openIdx !== -1) {
            ({ args: decArgs, endLine } = scanCallArgs(lines, i, headMatch[0].length + openIdx));
          }
          const nameArg = decArgs.match(/\bname\s*=\s*['"]([^'"]+)['"]/);

          // Find the decorated def after the span, skipping blanks and any stacked
          // decorators (including MULTILINE spans), then register the task.
          let funcName = null;
          let defLine = null;
          let j = endLine + 1;
          const defLimit = Math.min(endLine + 60, lines.length);
          while (j < defLimit) {
            const nextCode = lines[j].code.trim();
            if (!nextCode) { j++; continue; }
            if (nextCode.startsWith('@')) { j = skipDecoratorLine(lines, j); continue; }
            const defMatch = nextCode.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
            if (defMatch) { funcName = defMatch[1]; defLine = lines[j].line; }
            break;
          }
          if (funcName) {
            const jobId = `job:celery:${file}:${funcName}`;
            const taskName = nameArg ? nameArg[1] : funcName;
            trackAddNode(
              {
                id: jobId,
                type: 'job',
                name: taskName,
                file,
                line: defLine,
                metadata: { framework: 'celery', funcName, taskName },
              },
              'jobs',
            );
            trackAddEdge({
              source: `file:${file}`,
              target: jobId,
              label: 'consumes',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line,
              method: `@${decorator}`,
              detail: `Defines Celery task '${taskName}'`,
            });
            let entry = celeryTasksByFile.get(file);
            if (!entry) celeryTasksByFile.set(file, entry = { funcs: new Map(), names: new Map() });
            entry.funcs.set(funcName, jobId);
            if (nameArg) entry.names.set(nameArg[1], jobId);
          }
          i = endLine; // skip the consumed decorator span
        }
      }
    }

    // Resolve a member module file (package __init__ or namespace dir) for descent.
    const memberModuleFile = (file, seg) => {
      if (!/^[A-Za-z_]\w*$/.test(seg)) return null;
      let pkgDir;
      if (file.endsWith('/__init__.py')) pkgDir = file.slice(0, -'/__init__.py'.length);
      else if (!file.endsWith('.py')) pkgDir = file;
      else return null;
      const base = pkgDir ? `${pkgDir}/${seg}` : seg;
      if (Object.hasOwn(allFiles, `${base}/__init__.py`)) return `${base}/__init__.py`;
      if (Object.hasOwn(allFiles, `${base}.py`)) return `${base}.py`;
      return null;
    };

    // Resolve a module-qualified receiver prefix (e.g. `tasks` or `tasklib.tasks`)
    // to the imported module file through the caller's import bindings. A dotted
    // import already binds its head local to the leaf module, so descent stops as
    // soon as a segment is not a real submodule.
    const resolveBoundModuleFile = (callerFile, moduleParts) => {
      const head = pyImportBindings.get(callerFile)?.get(moduleParts[0]);
      if (!head?.file) return null;
      let cur = head.file;
      for (const seg of moduleParts.slice(1)) {
        const child = memberModuleFile(cur, seg);
        if (!child) break;
        cur = child;
      }
      return cur;
    };

    // Deterministic pick among candidate jobs: prefer the caller's own application,
    // then a stable sort. Never used to override an explicit module qualifier.
    const pickJob = (matches, callerOwner) => {
      if (!matches.size) return null;
      const sameOwner = [...matches.entries()].filter(([, f]) => ownerOf(appModel, f) === callerOwner);
      const pool = (sameOwner.length ? sameOwner : [...matches.entries()]).map(([j]) => j);
      return pool.sort()[0];
    };

    // Map an absolute dotted module path (e.g. `proj.tasks_b`) to a source file using
    // the caller's valid import roots. Used for beat task names whose module prefix is
    // not explicitly imported (autodiscover_tasks).
    const mapModulePath = (callerFile, moduleParts) => {
      const rel = moduleParts.join('/');
      for (const root of importModel.roots[callerFile] ?? ['']) {
        const base = root ? `${root}/${rel}` : rel;
        if (Object.hasOwn(allFiles, `${base}.py`)) return `${base}.py`;
        if (Object.hasOwn(allFiles, `${base}/__init__.py`)) return `${base}/__init__.py`;
      }
      return null;
    };

    // DELAY path — `.delay()` / `.apply_async()` receivers denote FUNCTION OBJECTS.
    // Resolve by FUNCTION name only (never a custom `name=` key). A module-qualified
    // receiver binds its module prefix to a file and looks up the function there; if
    // that module re-exports the task, follow the re-export or fall through to the
    // allows-gated function-name search. A qualified receiver never resolves to the
     // caller's own same-named task. A bare name uses the direct import binding, then
     // the same-file task, then the allows-gated search (sibling apps excluded).
    // Follow a re-export chain TRANSITIVELY to the module that DEFINES the function.
    // A package facade may re-export through several nested __init__ levels; a single
    // hop would land on an intermediate re-export (no funcs definition) and fall
    // through to an alphabetical pick of an unrelated same-named task. Walk import
    // bindings until a defining funcs entry is found or the chain terminates/cycles.
    // The visited set makes it cycle-safe; the hop cap is defense-in-depth.
    const followReexport = (startFile, startSymbol) => {
      let file = startFile;
      let symbol = startSymbol;
      const visited = new Set();
      for (let hop = 0; hop < 32; hop++) {
        const key = `${file}\u0000${symbol}`;
        if (visited.has(key)) return null;
        visited.add(key);
        const j = celeryTasksByFile.get(file)?.funcs.get(symbol);
        if (j) return j;
        const next = pyImportBindings.get(file)?.get(symbol);
        if (!next || next.symbol === '*') return null;
        file = next.file;
        symbol = next.symbol;
      }
      return null;
    };

     const resolveCeleryFunction = (callerFile, receiver) => {
      if (!receiver) return null;
      const parts = String(receiver).split('.');
      const funcName = parts[parts.length - 1];
      const moduleParts = parts.slice(0, -1);
      if (!funcName) return null;
      const callerOwner = ownerOf(appModel, callerFile);

      if (moduleParts.length) {
        const moduleFile = resolveBoundModuleFile(callerFile, moduleParts);
       if (moduleFile) {
          const j = followReexport(moduleFile, funcName);
          if (j) return j; // exclusive: a qualified receiver is never the own task
       }
        // Re-export package / star re-export / unbound module: allows-gated FUNCTION
        // name search, excluding the caller's own file (qualified anti-override).
        const matches = new Map();
        for (const [taskFile, entry] of celeryTasksByFile) {
          if (taskFile === callerFile) continue;
          if (!importModel.allows(callerFile, taskFile)) continue;
          const j = entry.funcs.get(funcName);
          if (j) matches.set(j, taskFile);
        }
        return pickJob(matches, callerOwner);
      }

      // Bare unqualified function name.
      const binding = pyImportBindings.get(callerFile)?.get(funcName);
      if (binding && binding.symbol !== '*') {
        const j = followReexport(binding.file, binding.symbol);
        if (j) return j;
      }
      const own = celeryTasksByFile.get(callerFile)?.funcs.get(funcName);
      if (own) return own;
      const matches = new Map();
      for (const [taskFile, entry] of celeryTasksByFile) {
        if (!importModel.allows(callerFile, taskFile)) continue;
        const j = entry.funcs.get(funcName);
        if (j) matches.set(j, taskFile);
      }
      return pickJob(matches, callerOwner);
    };

    // BEAT path — a beat_schedule string IS a TASK NAME. Match the FULL dotted string
    // against registered custom `name=` keys first (exact). Otherwise a qualified
    // default name `module.funcName` maps its module prefix to a file (import binding
    // or dotted-path mapping) and looks up funcName THERE — respecting the qualifier,
    // never alphabetical-picking across modules or overriding with the caller's own
    // task. Only a genuinely unqualified ref falls back to a bare name search.
    const resolveCeleryTaskName = (callerFile, taskRef) => {
      if (!taskRef) return null;
      const full = String(taskRef);
      const parts = full.split('.');
      const funcName = parts[parts.length - 1];
      const moduleParts = parts.slice(0, -1);
      if (!funcName) return null;
      const callerOwner = ownerOf(appModel, callerFile);

      // 1. Exact registered CUSTOM task-name key (full dotted string), import-legitimate.
      //    Only the names namespace: a bare function-name key is not a registered name.
      const fullMatches = new Map();
      for (const [taskFile, entry] of celeryTasksByFile) {
        if (!importModel.allows(callerFile, taskFile)) continue;
        const j = entry.names.get(full);
        if (j) fullMatches.set(j, taskFile);
      }
      const exact = pickJob(fullMatches, callerOwner);
      if (exact) return exact;

      // 2. Qualified default name `module.funcName`: respect the module qualifier.
      if (moduleParts.length) {
        const moduleFile = resolveBoundModuleFile(callerFile, moduleParts) ?? mapModulePath(callerFile, moduleParts);
        if (moduleFile && importModel.allows(callerFile, moduleFile)) {
          const j = celeryTasksByFile.get(moduleFile)?.funcs.get(funcName);
          if (j) return j;
        }
        return null; // qualified: no alphabetical guess, no own-task override
      }

      // 3. Genuinely unqualified task name with no registered custom name: fall back to
      //    function-name keys (custom names already preferred in step 1), import-legitimate.
      const nameMatches = new Map();
      for (const [taskFile, entry] of celeryTasksByFile) {
        if (!importModel.allows(callerFile, taskFile)) continue;
        const j = entry.funcs.get(funcName);
        if (j) nameMatches.set(j, taskFile);
      }
      return pickJob(nameMatches, callerOwner);
    };

    // Second pass: Celery calls, beat_schedule, APScheduler, Redis/AMQP
    for (const file of pyFiles) {
      const {
        lines,
        hasCeleryImport,
        hasApSchedulerImport,
        hasRedisImport,
        hasPikaImport,
        celeryApps,
        redisClients,
        schedulerVars,
        amqpChannels,
      } = pyMetaByFile.get(file);
      const fileNodeId = `file:${file}`;
      let currentDef = null; // { name, indent, nodeId }

      for (let i = 0; i < lines.length; i++) {
        const { code, line, indent } = lines[i];
        const trimmed = code.trim();
        if (!trimmed) continue;

        // Track enclosing def
        if (currentDef && indent >= 0 && indent <= currentDef.indent) {
          currentDef = null;
        }
        const defMatch = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
        if (defMatch) {
          const fnName = defMatch[1];
          const existing = nodeIndex.byFileName.get(`${file}\0${fnName}`);
          currentDef = {
            name: fnName,
            indent,
            nodeId: existing?.[0]?.id ?? fileNodeId,
          };
          continue;
        }

        const sourceId = currentDef?.nodeId ?? fileNodeId;

        // Celery .delay(...) / .apply_async(...) — capture the full dotted receiver
        // so module-qualified calls (tasks.send_email.delay()) resolve via the module
        // binding, not just the bare function name.
        const delayMatch = trimmed.match(/\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\.(delay|apply_async)\s*\(/);
        if (delayMatch) {
          const receiverChain = delayMatch[1];
          const targetName = receiverChain.split('.').at(-1);
          const callMethod = delayMatch[2];
          const jobId = resolveCeleryFunction(file, receiverChain);
          if (jobId) {
            trackAddEdge({
              source: sourceId,
              target: jobId,
              label: 'enqueues',
              provenance: PROVENANCE.RESOLVED,
              file,
              line,
              method: `${targetName}.${callMethod}`,
              detail: `Enqueues Celery task '${targetName}'`,
            });
          }
        }

        // Celery beat_schedule entries
        if (/\bbeat_schedule\s*=/.test(trimmed)) {
          let depth = 0;
          let strState = null; // open string literal carried across lines (quote-aware)
          // Scan until the beat_schedule dict closes (brace depth), not a fixed line
          // window, so large schedules are not truncated. The upper bound is a safety
          // cap far above any realistic config; the depth break stops at the close.
          // Brace counting is QUOTE-AWARE: braces inside string literals (e.g. r"\{"
          // or ("}",)) must not corrupt depth, which would either run the scan past the
          // real schedule (phantom entries) or close it early (truncation).
          for (let j = i; j < Math.min(i + 5000, lines.length); j++) {
            const l = lines[j].code;
            const taskMatch = l.match(/['"]task['"]\s*:\s*['"]([^'"]+)['"]/);
            const probe = taskMatch ? taskMatch.index : -1;
            const scanned = scanBracesQuoteAware(l, strState, probe);
            depth += scanned.delta;
            strState = scanned.state;
            // Only treat 'task': as an entry key when it starts OUTSIDE a string literal
            // (a 'task' substring embedded in a value string is not a real entry).
            if (taskMatch && scanned.stateAtProbe === null) {
              const taskRef = taskMatch[1];
              const shortName = taskRef.split('.').at(-1);
              const schedId = `scheduled_task:${file}:${lines[j].line}:${shortName}`;
              const schedLine = lines.slice(Math.max(i, j - 1), Math.min(lines.length, j + 3)).map((x) => x.code).join(' ');
              const cronMatch = schedLine.match(/crontab\s*\(([^)]*)\)|['"]schedule['"]\s*:\s*([^,}]+)/);
              const scheduleExpr = cronMatch ? (cronMatch[1] ? `crontab(${cronMatch[1].trim()})` : cronMatch[2].trim()) : 'beat_schedule';
              trackAddNode(
                {
                  id: schedId,
                  type: 'scheduled_task',
                  name: shortName,
                  file,
                  line: lines[j].line,
                  metadata: { schedule: scheduleExpr, task: taskRef, framework: 'celery-beat' },
                },
                'scheduledTasks',
              );
              trackAddEdge({
                source: fileNodeId,
                target: schedId,
                label: 'schedules',
                provenance: PROVENANCE.EXTRACTED,
                file,
                line: lines[j].line,
                method: 'beat_schedule',
                detail: `Schedules Celery task '${taskRef}'`,
              });
              const resolvedJob = resolveCeleryTaskName(file, taskRef);
              if (resolvedJob) {
                trackAddEdge({
                  source: schedId,
                  target: resolvedJob,
                  label: 'triggers',
                  provenance: PROVENANCE.RESOLVED,
                  file,
                  line: lines[j].line,
                  method: 'beat_schedule',
                  detail: `Triggers Celery task '${taskRef}'`,
                });
              }
            }
            if (j > i && depth <= 0) break;
          }
        }

        // APScheduler @scheduler.scheduled_job(...)
        if (hasApSchedulerImport) {
          const apHead = trimmed.match(/^@([A-Za-z_]\w*)\.scheduled_job\b/);
          if (apHead && schedulerVars.has(apHead[1])) {
            const schedVar = apHead[1];
            // Capture the full (possibly multiline) argument span with balanced parens.
            const codeLine = lines[i].code;
            const headLen = codeLine.match(/^\s*@[A-Za-z_]\w*\.scheduled_job/)[0].length;
            const oi = codeLine.slice(headLen).indexOf('(');
            let schedArgs = '';
            let apEnd = i;
            if (oi !== -1) ({ args: schedArgs, endLine: apEnd } = scanCallArgs(lines, i, headLen + oi));
            schedArgs = schedArgs.trim();
            let funcName = 'scheduled_job';
            let targetNode = null;
            let j = apEnd + 1;
            const apLimit = Math.min(apEnd + 60, lines.length);
            while (j < apLimit) {
              const nc = lines[j].code.trim();
              if (!nc) { j++; continue; }
              if (nc.startsWith('@')) { j = skipDecoratorLine(lines, j); continue; }
              const dm = nc.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
              if (dm) {
                funcName = dm[1];
                targetNode = nodeIndex.byFileName.get(`${file}\0${funcName}`)?.[0] ?? null;
              }
              break;
            }
            const schedId = `scheduled_task:${file}:${line}:${funcName}`;
            trackAddNode(
              {
                id: schedId,
                type: 'scheduled_task',
                name: funcName,
                file,
                line,
                metadata: { schedule: schedArgs || 'scheduled_job', framework: 'apscheduler' },
              },
              'scheduledTasks',
            );
            trackAddEdge({
              source: fileNodeId,
              target: schedId,
              label: 'schedules',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line,
              method: `@${schedVar}.scheduled_job`,
              detail: `Schedules APScheduler job '${funcName}'`,
            });
            if (targetNode) {
              trackAddEdge({
                source: schedId,
                target: targetNode.id,
                label: 'triggers',
                provenance: PROVENANCE.RESOLVED,
                file,
                line,
                method: `@${schedVar}.scheduled_job`,
                detail: `Triggers ${targetNode.name}`,
              });
            }
          }
        }

        // Python Redis publish / subscribe
        if (hasRedisImport && redisClients.size) {
          const redisPub = trimmed.match(/\b([A-Za-z_]\w*)\.publish\s*\(\s*['"]([^'"]+)['"]/);
          if (redisPub && redisClients.has(redisPub[1])) {
            const topicId = `topic:${redisPub[2]}`;
            trackAddNode({ id: topicId, type: 'topic', name: redisPub[2], metadata: { framework: 'redis' } }, 'topics');
            trackAddEdge({
              source: sourceId,
              target: topicId,
              label: 'publishes',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line,
              method: `${redisPub[1]}.publish`,
              detail: `Publishes to Redis topic '${redisPub[2]}'`,
            });
          }
          const redisSub = trimmed.match(/\b([A-Za-z_]\w*)\.(?:p?subscribe)\s*\(\s*['"]([^'"]+)['"]/);
          if (redisSub && redisClients.has(redisSub[1])) {
            const topicId = `topic:${redisSub[2]}`;
            trackAddNode({ id: topicId, type: 'topic', name: redisSub[2], metadata: { framework: 'redis' } }, 'topics');
            trackAddEdge({
              source: sourceId,
              target: topicId,
              label: 'subscribes_to',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line,
              method: `${redisSub[1]}.subscribe`,
              detail: `Subscribes to Redis topic '${redisSub[2]}'`,
            });
          }
        }

        // Python pika AMQP basic_publish / basic_consume
        if (hasPikaImport && amqpChannels.size) {
          const pubMatch = trimmed.match(/\b([A-Za-z_]\w*)\.basic_publish\s*\([^)]*routing_key\s*=\s*['"]([^'"]+)['"]/);
          if (pubMatch && amqpChannels.has(pubMatch[1])) {
            const topicId = `topic:${pubMatch[2]}`;
            trackAddNode({ id: topicId, type: 'topic', name: pubMatch[2], metadata: { framework: 'amqp' } }, 'topics');
            trackAddEdge({
              source: sourceId,
              target: topicId,
              label: 'publishes',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line,
              method: `${pubMatch[1]}.basic_publish`,
              detail: `Publishes to AMQP topic '${pubMatch[2]}'`,
            });
          }
          const conMatch = trimmed.match(/\b([A-Za-z_]\w*)\.basic_consume\s*\([^)]*queue\s*=\s*['"]([^'"]+)['"]/);
          if (conMatch && amqpChannels.has(conMatch[1])) {
            const topicId = `topic:${conMatch[2]}`;
            trackAddNode({ id: topicId, type: 'topic', name: conMatch[2], metadata: { framework: 'amqp' } }, 'topics');
            trackAddEdge({
              source: sourceId,
              target: topicId,
              label: 'subscribes_to',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line,
              method: `${conMatch[1]}.basic_consume`,
              detail: `Consumes AMQP topic '${conMatch[2]}'`,
            });
          }
        }

        // Avoid unused warning if celeryApps has custom names referenced elsewhere
        void celeryApps;
      }
    }
  }

  return summary;
}
