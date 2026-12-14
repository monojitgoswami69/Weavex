import path from 'node:path';
import ts from 'typescript';
import { diffApiContracts } from './api-contracts.mjs';
import { computeAnalysisCapability } from './analysis-mode.mjs';
import { analyze } from './analyze.mjs';
import { ownerOf } from './applications.mjs';
import { contextOf } from './contexts.mjs';
import { diffGraphs } from './diff.mjs';
import { detectGitRenames, readStagedFiles } from './git-guard.mjs';
import { impact } from './impact.mjs';
import { fingerprintTree, isSourceCodeFile, readEligibleWorktreeFiles } from './intake.mjs';
import { canonicalLabel } from './schema.mjs';
import { resolveJsModuleTarget } from './structural-js.mjs';
import { headRevision, treeFiles } from './sync.mjs';
import { createFormatter, formatCount } from './term.mjs';
import { selectAffectedTests } from './test-selector.mjs';

const clean = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
const SEVERITY_ORDER = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3, INFO: 4 };
const MAX_AFFECTED_NODES = 200;
const MAX_PATHS = 25;
const AST_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);

/**
 * Scan a JS/TS string literal starting at `start` (quote char) and return the index just
 * past its closing quote. Template-literal `${...}` interpolations are skipped with balanced
 * braces so nested quotes/backticks do not terminate the literal early.
 */
function scanStringLiteral(text, start) {
  const quote = text[start];
  const n = text.length;
  let i = start + 1;
  while (i < n) {
    const c = text[i];
    if (c === '\\') { i += 2; continue; }
    if (c === quote) return i + 1;
    if (quote === '`' && c === '$' && text[i + 1] === '{') {
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        const ch = text[i];
        if (ch === '"' || ch === "'" || ch === '`') { i = scanStringLiteral(text, i); continue; }
        if (ch === '/' && text[i + 1] === '/') { while (i < n && text[i] !== '\n') i++; continue; }
        if (ch === '/' && text[i + 1] === '*') {
          i += 2;
          while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i++;
          i = Math.min(n, i + 2);
          continue;
        }
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
        i++;
      }
      continue;
    }
    i++;
  }
  return n;
}

// Keywords after which a '/' begins a regex literal (an expression follows),
// not division. Plain identifiers/numbers instead end an expression (division).
const KEYWORDS_BEFORE_REGEX = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'throw', 'case', 'do', 'else', 'yield', 'await', 'default',
]);

/**
 * Scan a regex literal starting at `start` (the opening '/'). Returns the index
 * just past its closing '/' and flags, or -1 if it is not a well-formed literal
 * (e.g. a raw newline before the close). Character classes `[...]` are tracked
 * so a '/' inside a class does not terminate the literal, and escapes are
 * skipped so `\/` and `\]` are handled. This keeps `/[/*]/` and `/\/\//` from
 * being mistaken for comments that swallow the rest of the file (H2).
 */
function scanRegexLiteral(text, start) {
  const n = text.length;
  let i = start + 1;
  let inClass = false;
  while (i < n) {
    const c = text[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '\n') return -1; // regex literals cannot span a raw newline
    if (c === '[') { inClass = true; i++; continue; }
    if (c === ']') { inClass = false; i++; continue; }
    if (c === '/' && !inClass) {
      i++;
      while (i < n && /[A-Za-z]/.test(text[i])) i++; // flags
      return i;
    }
    i++;
  }
  return -1; // unterminated
}

/**
 * Strip JS/TS comments WITHOUT touching string literals (GG-07) or regex literals
 * (H2 / C-H2-01). A '/' may open a line comment ('//'), a block comment ('/*'), a
 * regex literal, or be division. '//' and '/*' are ALWAYS comments (a regex can
 * never open with either), but a '/*' or '//' INSIDE a regex character class
 * (e.g. /[/*]/ or /\/\//) must NOT be treated as a comment. We track lexer-ish
 * state to classify each opening '/' correctly and scan a regex as a whole unit.
 * A regex in statement position after a control-flow ')' (if/while/for/switch/
 * catch) or after a division operator is still a regex, not division; a newline
 * after a value ends a statement (ASI bias toward regex). Every ambiguous case
 * preserves the source verbatim, so a real breaking change can never be
 * normalized away into a false "formatting-only" (the unsafe direction).
 */
function stripJsComments(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  const CONTROL_KW = new Set(['if', 'while', 'for', 'switch', 'catch', 'with']);
  const parenStack = [];      // each entry: true if the '(' followed a control keyword
  let pendingControl = false; // the next '(' opens a control-flow condition
  // lastKind: 'value' ends an expression ('/' is division); 'start'/'operator'/
  // 'controlClose'/'regexKw' do not ('/' starts a regex).
  let lastKind = 'start';
  while (i < n) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++; // line comment (never a regex opening)
    } else if (ch === '/' && text[i + 1] === '*') {
      // Block comment. Require a matching '*/': an unterminated '/*' is either a
      // syntax error or a misidentified regex-inner, so emit it verbatim rather than
      // swallow real code to EOF (safety net for the H2/C-H2-01/D-H2-01 class — the
      // unsafe direction is dropping code, never preserving it).
      let j = i + 2;
      while (j < n && !(text[j] === '*' && text[j + 1] === '/')) j++;
      if (j < n) { i = j + 2; out += ' '; }
      else { out += ch; i++; lastKind = 'operator'; }
    } else if (ch === '/' && lastKind !== 'value') {
      // Regex literal: scan the WHOLE unit so an inner '/' or '/*' cannot open a
      // spurious comment that swallows code and hides a breaking change.
      const end = scanRegexLiteral(text, i);
      if (end > i) { out += text.slice(i, end); i = end; lastKind = 'value'; }
      else { out += ch; i++; lastKind = 'operator'; } // unterminated -> division, keep code
    } else if (ch === '"' || ch === "'" || ch === '`') {
      const end = scanStringLiteral(text, i);
      out += text.slice(i, end); i = end; lastKind = 'value';
    } else if (/[A-Za-z0-9_$]/.test(ch)) {
      let k = i;
      while (k < n && /[A-Za-z0-9_$]/.test(text[k])) k++;
      const word = text.slice(i, k);
      out += word; i = k;
      if (CONTROL_KW.has(word)) { pendingControl = true; lastKind = 'value'; }
      else if (KEYWORDS_BEFORE_REGEX.has(word)) { lastKind = 'regexKw'; }
      else { lastKind = 'value'; }
    } else if (ch === '(') {
      parenStack.push(pendingControl); pendingControl = false;
      out += ch; i++; lastKind = 'operator';
    } else if (ch === ')') {
      const control = parenStack.pop() || false;
      out += ch; i++; lastKind = control ? 'controlClose' : 'value';
    } else if (ch === ']') {
      out += ch; i++; lastKind = 'value';
    } else if (ch === '/') {
      out += ch; i++; lastKind = 'operator'; // division (lastKind === 'value' here)
    } else {
      out += ch; i++;
      if (ch === '\n') { if (lastKind === 'value') lastKind = 'operator'; } // ASI statement boundary
      else if (!/\s/.test(ch)) lastKind = 'operator';
    }
  }
  return out;
}

/** Map a file extension to a TypeScript ScriptKind so JSX text is parsed as JSX, not JS (E-H2-02). */
function scriptKindForExt(ext) {
  return ext === '.tsx' ? ts.ScriptKind.TSX
    : ext === '.jsx' ? ts.ScriptKind.JSX
    : ['.js', '.mjs', '.cjs'].includes(ext) ? ts.ScriptKind.JS
    : ts.ScriptKind.TS;
}

/**
 * Identify TRUE comment ranges with the TypeScript parser (E-H2-01 / E-H2-02).
 *
 * The hand-rolled lexer (stripJsComments) keeps finding new paths where it drops real
 * code — regex literals inside template `${...}` interpolation, JSX text children that
 * look like `/*` or `//`, etc. — hiding genuine breaking changes as "formatting-only".
 * The parser already distinguishes comments from regex literals, string/template bodies
 * and JSX text, so we remove ONLY the ranges it reports as comment trivia.
 *
 * Comments are collected as leading trivia at every token's full start AND trailing
 * trivia at every token's end (walking getChildren so punctuation tokens are included,
 * which captures same-line trailing and inner comments). The standalone trivia scanner
 * does not know JSX context, so a trailing scan at a JSX opening tag's `>` can misread
 * the following JSX TEXT as a block comment; any collected range overlapping a JsxText
 * token span is therefore discarded (real comments never overlap JSX text). The unsafe
 * direction is dropping code, so this never removes anything the parser did not report.
 */
function collectTrueCommentRanges(text, ext) {
  const sf = ts.createSourceFile(`normalize${ext}`, text, ts.ScriptTarget.Latest, true, scriptKindForExt(ext));
  const ranges = [];
  const seen = new Set();
  const jsxTextSpans = [];
  const add = (pos, end) => {
    const key = `${pos}:${end}`;
    if (!seen.has(key)) { seen.add(key); ranges.push([pos, end]); }
  };
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.JsxText) jsxTextSpans.push([node.getStart(sf), node.getEnd()]);
    ts.forEachLeadingCommentRange(sf.text, node.getFullStart(), add);
    ts.forEachTrailingCommentRange(sf.text, node.getEnd(), add);
    for (const child of node.getChildren(sf)) visit(child);
  };
  visit(sf);
  return ranges
    .filter(([s, e]) => !jsxTextSpans.some(([js, je]) => s < je && e > js))
    .sort((a, b) => a[0] - b[0]);
}

/** Remove only true comment ranges, then collapse whitespace (AST_EXTS formatting-only path). */
function stripCommentsViaAst(text, ext) {
  const ranges = collectTrueCommentRanges(text, ext);
  let out = '';
  let last = 0;
  for (const [s, e] of ranges) {
    if (e <= last) continue; // already covered (defensive against overlaps)
    out += text.slice(last, Math.max(s, last)) + ' ';
    last = e;
  }
  out += text.slice(last);
  return out.replace(/\s+/g, ' ').trim();
}

/** Strip comments & normalize whitespace for formatting-only edit suppression. */
function normalizeCodeNoise(text, ext = '') {
  if (typeof text !== 'string') return '';
  if (ext === '.py') {
    return text
      .replace(/^[ \t]*#.*$/gm, '')
      .replace(/\s+/g, ' ')
      .trim();
  }
  // For JS/TS-family files use the parser to strip ONLY true comments (E-H2-01/E-H2-02):
  // regex literals, template interpolation and JSX text can never be mistaken for comments.
  if (AST_EXTS.has(ext)) {
    try {
      return stripCommentsViaAst(text, ext);
    } catch {
      // Unexpected parser failure: fall back to the conservative lexer below (preserves code).
    }
  }
  return stripJsComments(text)
    .replace(/\s+/g, ' ')
    .trim();
}

function getAstCache(files) {
  const cache = new Map();
  return (file) => {
    const f = clean(file);
    if (cache.has(f)) return cache.get(f);
    const text = files?.[f];
    const ext = path.posix.extname(f).toLowerCase();
    if (text === undefined || !AST_EXTS.has(ext) || f.endsWith('.d.ts')) {
      cache.set(f, null);
      return null;
    }
    const sf = ts.createSourceFile(f, String(text), ts.ScriptTarget.Latest, true, scriptKindForExt(ext));
    cache.set(f, sf);
    return sf;
  };
}

function extractJsDeclSignatureMap(graph, files) {
  const map = new Map(); // nodeId -> { params: [{ name, required, type }], returnType, exported, exportsList }
  const getSf = getAstCache(files);
  const declsByFile = new Map();
  for (const n of graph?.nodes ?? []) {
    if (!n.file || n.type === 'file') continue;
    const f = clean(n.file);
    let list = declsByFile.get(f);
    if (!list) declsByFile.set(f, (list = []));
    list.push(n);
  }

  const exportedNamesByFile = new Map();
  const importedNamesByFile = new Map(); // file -> Array<{ local, imported, source, line }>

  // I-DIFF-01: record the export/import surface for EVERY eligible source file, not just files
  // that produced a declaration node. A file whose only export is `export default <literal>`
  // yields only a `file:` node, so the old declsByFile gate skipped it — hiding removed literal
  // default exports and fabricating breaks when a function default became a literal default.
  const surfaceFiles = new Set(declsByFile.keys());
  for (const f of Object.keys(files ?? {})) surfaceFiles.add(clean(f));
  for (const file of surfaceFiles) {
    const nodes = declsByFile.get(file) ?? [];
    if (file.endsWith('.py')) {
      const pyMeta = graph?._pythonMeta?.[file] ?? graph?._fileFacts?.[file]?.py;
      const fnMap = new Map((pyMeta?.functions ?? []).map((fn) => [fn.id, fn]));
      for (const n of nodes) {
        const fn = fnMap.get(n.id);
        if (!fn) continue;
        const params = (fn.params ?? [])
          .filter((p) => p !== 'self' && p !== 'cls' && !p.startsWith('*'))
          .map((p) => ({ name: p, required: true, type: fn.paramTypes?.[p]?.[0] ?? null }));
        map.set(n.id, { params, returnType: fn.returnType ?? null, exported: true });
      }
      continue;
    }

    const sf = getSf(file);
    if (!sf) continue;
    const exported = new Set();
    const imports = [];

    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const src = stmt.moduleSpecifier.text;
        const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
        const clause = stmt.importClause;
        if (clause?.name) imports.push({ local: clause.name.text, imported: 'default', source: src, line });
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            imports.push({ local: el.name.text, imported: el.propertyName?.text ?? el.name.text, source: src, line });
          }
        }
      }
      if (stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
        // H-DIFF-01/H-DIFF-02: the PUBLIC name of a default export is 'default', not the
        // local binding name. Recording the local name hid removed default exports (the
        // import side records imported:'default') and — after G-DIFF-01 made the named-export
        // side record 'default' for `export { impl as default }` — fabricated breaks on benign
        // rewrites between `export default function impl` and `export { impl as default }`.
        const isDefault = stmt.modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
        if (isDefault) {
          exported.add('default');
        } else {
          if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) exported.add(stmt.name.text);
          if (ts.isVariableStatement(stmt)) {
            for (const d of stmt.declarationList.declarations) {
              if (ts.isIdentifier(d.name)) exported.add(d.name.text);
            }
          }
        }
      }
      // H-DIFF-01: `export default <expr>` (ExportAssignment, not `export =`) also exports 'default'.
      if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
        exported.add('default');
      }
      if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        // G-DIFF-01: the PUBLIC export name is el.name (for `export { local as exported }`,
        // propertyName=local, name=exported). Recording propertyName hid removed aliased
        // exports and fabricated breaks on benign backward-compat aliases.
        for (const el of stmt.exportClause.elements) exported.add(el.name.text);
      }
    }
    exportedNamesByFile.set(file, exported);
    importedNamesByFile.set(file, imports);

    const byLineName = new Map(nodes.map((n) => [`${n.line}\0${n.name}`, n]));
    const visit = (nd) => {
      if (ts.isFunctionDeclaration(nd) || ts.isMethodDeclaration(nd) || ts.isArrowFunction(nd) || ts.isFunctionExpression(nd)) {
        let nm = nd.name && (ts.isIdentifier(nd.name) || ts.isStringLiteral(nd.name)) ? nd.name.text : null;
        let ln = sf.getLineAndCharacterOfPosition(nd.getStart(sf)).line + 1;
        if (!nm && ts.isVariableDeclaration(nd.parent) && ts.isIdentifier(nd.parent.name)) {
          nm = nd.parent.name.text;
          ln = sf.getLineAndCharacterOfPosition(nd.parent.getStart(sf)).line + 1;
        }
        const gNode = nm ? (byLineName.get(`${ln}\0${nm}`) ?? nodes.find((x) => x.name === nm && Math.abs((x.line ?? 0) - ln) <= 1)) : null;
        if (gNode && !map.has(gNode.id)) {
          const params = (nd.parameters ?? []).map((p) => ({
            name: ts.isIdentifier(p.name) ? p.name.text : p.name.getText(sf),
            required: !p.questionToken && !p.initializer && !p.dotDotDotToken,
            type: p.type ? p.type.getText(sf).trim() : null,
          }));
          const returnType = nd.type ? nd.type.getText(sf).trim() : null;
          map.set(gNode.id, { params, returnType, exported: exported.has(gNode.name) });
        }
      }
      ts.forEachChild(nd, visit);
    };
    visit(sf);
  }

  return { signatures: map, exportedNamesByFile, importedNamesByFile, getSf };
}

function summarizeNodeBrief(node, graph) {
  if (!node) return null;
  const appId = node.file && graph?._apps ? ownerOf(graph._apps, node.file) : null;
  const ctx = node.file ? (contextOf(graph, node.file)?.category ?? 'production') : null;
  return {
    id: node.id,
    name: node.name ?? node.id,
    type: canonicalLabel(node.type),
    file: node.file ?? null,
    line: node.line ?? null,
    endLine: node.endLine ?? null,
    application: appId,
    context: ctx,
    summary: node.summary ?? null,
  };
}

function countCallArgumentsAtLine(sf, line, calleeName) {
  if (!sf || !line) return null;
  let argCount = null;
  const visit = (node) => {
    if (argCount !== null) return;
    if (ts.isCallExpression(node)) {
      const ln = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      const callee = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : null;
      if (Math.abs(ln - line) <= 1 && (!calleeName || callee === calleeName)) {
        argCount = node.arguments.length;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return argCount;
}

/**
 * E-DIFF-01: true if an Identifier DECLARES a binding rather than referencing one.
 * Used so an unrelated declaration that happens to share a renamed-away old name is
 * not mistaken for an un-migrated reference to the renamed symbol.
 */
function isBindingDeclarationName(id) {
  const p = id.parent;
  if (!p) return false;
  if ((ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassDeclaration(p) || ts.isClassExpression(p)) && p.name === id) return true;
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && p.name === id) return true;
  if ((ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isExportSpecifier(p)) && p.name === id) return true;
  if ((ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isPropertyAssignment(p)) && p.name === id) return true;
  if ((ts.isEnumMember(p) || ts.isTypeAliasDeclaration(p) || ts.isInterfaceDeclaration(p) || ts.isEnumDeclaration(p) || ts.isModuleDeclaration(p) || ts.isTypeParameterDeclaration(p)) && p.name === id) return true;
  return false;
}

/**
 * F-DIFF-01: true if an Identifier sits in a NON-reference position — a member name,
 * property key, label, or import/export binding — rather than a genuine use of a binding.
 *
 * The E-DIFF-01 scan flagged ANY identifier equal to the old name, so unrelated symbols
 * that merely share it (obj.oldName reads/writes, svc.oldName() method calls, <Comp oldName=…>
 * JSX props, A.oldName qualified type names, labels) fabricated HIGH removed-used breaks and
 * the strict guard rejected legitimate migrated renames. These positions name a MEMBER of some
 * other object/type, not the renamed binding, so they are excluded. Genuine references — bare
 * identifiers, call targets, arguments, shorthand property values ({ oldName }), computed keys
 * (obj[oldName]), the object side of a member access (oldName.foo), and JSX tag names — are kept.
 * Import/export specifiers are excluded here because export removal is covered by the
 * removed-export check (avoids both fabrication for unrelated modules and double-counting).
 */
function isNonReferencePosition(id) {
  const p = id.parent;
  if (!p) return false;
  // Member-access name: obj.oldName, svc.oldName(), obj.oldName = …, obj?.oldName
  if (ts.isPropertyAccessExpression(p) && p.name === id) return true;
  // Qualified type name right side: A.oldName
  if (ts.isQualifiedName(p) && p.right === id) return true;
  // JSX attribute/prop name: <Comp oldName=…>
  if (ts.isJsxAttribute(p) && p.name === id) return true;
  // Labels: oldName: … / break oldName / continue oldName
  if (ts.isLabeledStatement(p) && p.label === id) return true;
  if ((ts.isBreakStatement(p) || ts.isContinueStatement(p)) && p.label === id) return true;
  // Accessor member names: get oldName() / set oldName()
  if ((ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) && p.name === id) return true;
  // Import/export specifier bindings (name and propertyName); export removal handled elsewhere.
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportEqualsDeclaration(p)) return true;
  return false;
}

/**
 * F-DIFF-01: true if a file binds `name` as a LOCAL import (default, namespace, or named
 * specifier local name). In such a file, references to `name` resolve to that import — not
 * to the renamed-away symbol — so they must not be blamed as un-migrated rename callers.
 * An un-migrated importer of the renamed EXPORT is still reported by the removed-export
 * check, so skipping it here neither hides a real break nor double-counts it.
 */
function importsBindingNamed(sf, name) {
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause) continue;
    const clause = stmt.importClause;
    if (clause.name && clause.name.text === name) return true;
    const bindings = clause.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings) && bindings.name.text === name) return true;
    if (ts.isNamedImports(bindings) && bindings.elements.some((el) => el.name.text === name)) return true;
  }
  return false;
}

/**
 * F-DIFF-01: true if a file declares `name` as a top-level binding (function/class/variable).
 * References to `name` in that file resolve to this local declaration, not the renamed-away
 * symbol, so they must not be blamed as un-migrated rename callers (an unrelated same-named
 * function elsewhere is a different symbol).
 */
function declaresTopLevelBindingNamed(sf, name) {
  for (const stmt of sf.statements) {
    if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name?.text === name) return true;
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === name) return true;
      }
    }
  }
  return false;
}

/** Innermost surviving declaration node covering file:line (for rename consumer attribution). */
function enclosingDeclarationNode(graph, file, line, declarationTypes) {
  let best = null;
  let bestSpan = Infinity;
  for (const n of graph?.nodes ?? []) {
    if (clean(n.file) !== file || !declarationTypes.has(canonicalLabel(n.type))) continue;
    const start = n.line ?? 1;
    const end = n.endLine ?? start;
    if (line >= start && line <= end && end - start < bestSpan) { best = n; bestSpan = end - start; }
  }
  return best;
}

/**
 * J-2: resolve a Python import entry to the file it targets, so an un-migrated
 * rename consumer is only blamed when it imports the OLD name FROM the renamed
 * module (import binding/ownership), never an unrelated same-named symbol in a
 * different module. Handles absolute (`from mod import x`, `from pkg.mod import x`)
 * and relative (`from .mod import x`, `from ..pkg.mod import x`) imports.
 */
function pyImportTargetsFile(imp, importerFile, targetFile) {
  const targetNoExt = String(targetFile).replace(/\.py$/i, '');
  const level = imp.level ?? 0;
  const modPath = String(imp.module ?? '').replace(/\./g, '/');
  let baseDir;
  if (level === 0) {
    baseDir = '';
  } else {
    const impDir = path.posix.dirname(importerFile);
    baseDir = impDir === '.' ? '' : impDir;
    for (let i = 1; i < level; i++) {
      baseDir = baseDir ? path.posix.dirname(baseDir) : '';
      if (baseDir === '.') baseDir = '';
    }
  }
  const resolved = path.posix.normalize(path.posix.join(baseDir, modPath));
  return resolved === targetNoExt;
}

// N-ST-02 / O-ST-01: does a Python module STILL provide `name` via a top-level assignment alias
// (`load = fetch` / `load = other.fetch`) whose RHS RESOLVES TO A SURVIVING NAME in the AFTER state?
// A bare assignment is not enough: `load = fetch` with fetch deleted (or a typo) raises NameError at
// import, so it must NOT suppress removed-used. Ground truth: _pythonMeta[file].varAssignments
// (target===name, top-level scope; last assignment wins at runtime) with callableAliases as a legacy
// fallback. The RHS chain is followed transitively (local def/class, import binding, or another
// assignment) with a visited-set; an attribute chain `other.fetch` requires `other` to be a surviving
// import binding whose resolved target provides `fetch`. External imports cannot be verified, so the
// binding is assumed to survive (no fabrication). Non-Python files have no meta -> false (JS unchanged).
function pyProvidesNameViaAlias(graph, file, name) {
  const meta = graph?._pythonMeta?.[file] ?? graph?._fileFacts?.[file]?.py;
  if (!meta) return false;
  const va = meta.varAssignments;
  let chain = null;
  if (Array.isArray(va)) {
    // varAssignments is authoritative and scoped: a nested-scope alias does NOT provide a module name.
    const assigns = va.filter((a) => a.target === name && !a.scope);
    if (assigns.length) chain = assigns[assigns.length - 1].value?.chain ?? null;
  } else if (meta.callableAliases != null && Object.hasOwn(meta.callableAliases, name)) {
    chain = String(meta.callableAliases[name]).split('.');
  }
  if (!Array.isArray(chain) || !chain.length) return false;
  return pyChainResolves(graph, file, chain, new Set());
}

// Resolve an alias RHS chain to a surviving name. chain=['fetch'] -> a local binding; chain=
// ['other','fetch',…] -> head must be a surviving import module binding, then follow into its target.
function pyChainResolves(graph, file, chain, visited) {
  if (!Array.isArray(chain) || !chain.length) return false;
  const key = `${file}:${chain.join('.')}`;
  if (visited.has(key)) return false;                  // cyclic alias -> broken
  visited.add(key);
  const meta = graph?._pythonMeta?.[file] ?? graph?._fileFacts?.[file]?.py;
  if (chain.length === 1) return pyNameSurvives(graph, file, meta, chain[0], visited);
  const binding = pyImportBinding(meta, chain[0]);
  if (!binding) return false;                          // head not a surviving import binding
  if (!binding.resolved) return true;                  // external module: cannot verify the attribute
  if (!pyFileSurvives(graph, binding.resolved)) return false;
  return pyChainResolves(graph, binding.resolved, chain.slice(1), visited);
}

// The import binding for a local name (handles `import other`, `import other as o`, `from m import x`).
function pyImportBinding(meta, localName) {
  for (const imp of meta?.imports ?? []) {
    for (const n of imp.names ?? []) {
      if ((n.asname ?? n.name) === localName) {
        return { kind: imp.kind, name: n.name, resolved: n.resolvedFile ?? imp.resolvedFile ?? null };
      }
    }
  }
  return null;
}

function pyFileSurvives(graph, file) {
  // O-1: compare the INTACT node.file, not the sanitizable node id (auth-path segments redact ids).
  return (graph?.nodes ?? []).some((n) => n.file === file);
}

// Is `name` a surviving top-level binding in `file` (def/class, import binding, or transitive alias)?
function pyNameSurvives(graph, file, meta, name, visited) {
  const key = `${file}:#${name}`;
  if (visited.has(key)) return false;
  visited.add(key);
  if ((meta?.functions ?? []).some((f) => f.name === name)) return true;
  if ((meta?.classes ?? []).some((c) => c.name === name)) return true;
  if ((graph?.nodes ?? []).some((n) => n.id === `function:${file}:${name}` || n.id === `class:${file}:${name}`)) return true;
  const binding = pyImportBinding(meta, name);
  if (binding) {
    if (!binding.resolved) return true;                // external import binding
    if (!pyFileSurvives(graph, binding.resolved)) return false;
    if (binding.kind === 'import') return true;        // a module binding survives with its file
    const tMeta = graph?._pythonMeta?.[binding.resolved] ?? graph?._fileFacts?.[binding.resolved]?.py;
    return pyNameSurvives(graph, binding.resolved, tMeta, binding.name, visited);
  }
  const a = (meta?.varAssignments ?? []).find((x) => x.target === name && !x.scope);
  if (a) return pyChainResolves(graph, file, a.value?.chain ?? [], visited);
  return false;
}

/**
 * E-DIFF-01: find surviving consumers that still reference a renamed-away OLD name.
 *
 * A confident rename (diff.mjs detectRenames) was previously treated as fully benign:
 * the old node is filtered out of `removed`, so the removed-used break check never ran
 * and callers still using the old name were silently left broken (ReferenceError at
 * runtime). Cross-file internal references have no graph `calls` edge, so we scan the
 * surviving AFTER source with the parser for identifier references to the old name
 * (comments/strings/JSX text are excluded by the AST; binding declarations are excluded
 * so an unrelated same-named symbol is not blamed, and F-DIFF-01 non-reference member
 * positions — obj.oldName, svc.oldName(), JSX props, qualified type names, labels — are
 * excluded so unrelated member accesses do not fabricate breaks). A genuinely migrated
 * rename has no surviving reference to the old name and yields no consumers (stays benign).
 * Files that bind the old name as a local import are skipped (references resolve to that
 * import; export-removal breaks are covered by removed-export).
 * Files that declare the old name as a top-level binding are skipped likewise (references
 * resolve to that local declaration, a different symbol).
 */
function findUnmigratedRenameConsumers(rename, afterGraph, afterFiles, getSf, declarationTypes) {
  const oldName = rename.fromName;
  if (!oldName || oldName === rename.toName) return [];
  const renamedFile = clean(rename.file);
  // M-ST-02 / O-ST-01: a renamed PYTHON module that still provides oldName via a top-level assignment
  // alias WHOSE RHS RESOLVES to a surviving name is a valid compat migration. Shared validated helper
  // (pyProvidesNameViaAlias) so a broken alias (target deleted/typo) does not hide the rename break.
  // Used only by the .py arms below; the JS rename path is unaffected (a .js file has no Python meta).
  const renamedProvidesOldNameAlias = pyProvidesNameViaAlias(afterGraph, renamedFile, oldName);
  const consumers = [];
  const seen = new Set();
  const pushConsumer = (file, line) => {
    const owner = enclosingDeclarationNode(afterGraph, file, line, declarationTypes);
    const consumer = owner
      ? { id: owner.id, name: owner.name ?? owner.id, file, line: owner.line ?? line }
      : { id: `file:${file}`, name: file, file, line };
    if (!seen.has(consumer.id)) { seen.add(consumer.id); consumers.push(consumer); }
  };
  for (const [file, text] of Object.entries(afterFiles ?? {})) {
    if (typeof text !== 'string' || !text.includes(oldName)) continue; // cheap pre-filter; AST confirms exact identifiers
    const ext = path.posix.extname(file).toLowerCase();
    if (file.endsWith('.d.ts')) continue;
    if (AST_EXTS.has(ext)) {
      const sf = getSf(file);
      if (!sf) continue;
      // Skip files where the old name is a LOCAL binding (import or top-level declaration):
      // references there resolve to that binding, not to the renamed-away symbol.
      if (importsBindingNamed(sf, oldName) || declaresTopLevelBindingNamed(sf, oldName)) continue;
      const visit = (node) => {
        if (ts.isIdentifier(node) && node.text === oldName && !isBindingDeclarationName(node) && !isNonReferencePosition(node)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          pushConsumer(file, line);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    } else if (ext === '.py' && file !== renamedFile) {
      // J-2 / L-2: a confident Python rename pairs the old function out of `removed`, so the
      // removed-used check never runs. A surviving module that still imports/calls the OLD
      // name FROM the renamed module is an un-migrated consumer (ImportError / AttributeError).
      // Drive targeting from the analyzer's RESOLVED import ground truth: `_pythonMeta` imports
      // carry resolvedFile on the entry AND on names-as-modules (`from pkg import mod`), unlike
      // the raw `_fileFacts.py` parse. No heuristic imp.module re-resolution / base-name match.
      const meta = afterGraph?._pythonMeta?.[file];
      const pyFacts = afterGraph?._fileFacts?.[file]?.py;
      const imports = meta?.imports ?? pyFacts?.imports ?? [];
      const calls = pyFacts?.calls ?? meta?.calls ?? [];
      const funcs = meta?.functions ?? pyFacts?.functions ?? [];
      const classes = meta?.classes ?? pyFacts?.classes ?? [];
      // A file declaring its OWN top-level oldName is a different symbol, not a consumer.
      if (funcs.some((fn) => fn.name === oldName && !fn.scope) || classes.some((cl) => cl.name === oldName)) continue;
      // Ownership gate: the file must actually import the renamed module (analyzer-resolved edge).
      const importsRenamed = (afterGraph?.edges ?? []).some((e) =>
        canonicalLabel(e.label) === 'imports' && e.source === `file:${file}` && e.target === `file:${renamedFile}`);
      if (!importsRenamed) continue;
      // M-ST-02: oldName still provided by the renamed module via a top-level assignment alias →
      // benign compat migration (covers from-of-module AND from-of-symbol; root cause is one item).
      if (renamedProvidesOldNameAlias) continue;
      // Ground-truth entry targeting; full module-path resolution only as an unresolved fallback.
      const entryTargets = (imp) => imp.resolvedFile ? imp.resolvedFile === renamedFile : pyImportTargetsFile(imp, file, renamedFile);
      // (1) `from <renamed> import <oldName>` — the imported SYMBOL no longer exists.
      // K-1: only n.name (imported symbol) matters, not n.asname (local alias); a name carrying
      // resolvedFile is a MODULE binding (handled in (2)), not the renamed-away symbol.
      const fromSymbol = imports.find((imp) => imp.kind === 'from' && entryTargets(imp) &&
        (imp.names ?? []).some((n) => n.name === oldName && !n.resolvedFile));
      if (fromSymbol) { pushConsumer(file, fromSymbol.line ?? 1); continue; }
      // (2) L-2: `from <pkg> import <renamedModule> [as alias]` — a from-import-of-MODULE.
      // names[].resolvedFile === renamed module identifies the module binding; flag attribute
      // calls alias.oldName() using the real local alias (ground truth, not a base-name guess).
      const moduleBinding = imports.flatMap((imp) => (imp.names ?? []).map((n) => ({ n, line: imp.line })))
        .find(({ n }) => n.resolvedFile === renamedFile);
      if (moduleBinding) {
        const alias = moduleBinding.n.asname ?? moduleBinding.n.name;
        const attrCall = calls.find((c) => Array.isArray(c.callee) && c.callee[0] === alias && c.callee[1] === oldName);
        if (attrCall) { pushConsumer(file, attrCall.line ?? moduleBinding.line ?? 1); continue; }
      }
      // (3) `import <renamed>` (optionally aliased) + `alias.oldName()` attribute call.
      const moduleImport = imports.find((imp) => imp.kind === 'import' && entryTargets(imp));
      if (moduleImport) {
        const localAlias = (moduleImport.names ?? [])[0]?.asname || String(moduleImport.module ?? '').split('.')[0];
        const attrCall = calls.find((c) => Array.isArray(c.callee) && c.callee[0] === localAlias && c.callee[1] === oldName);
        if (attrCall) pushConsumer(file, attrCall.line ?? 1);
      }
    }
  }
  return consumers;
}

/**
 * Compute deterministic unified Change Intelligence Report v1 comparing two repository states.
 * This is the CANONICAL live change-analysis path (buildChangeReport + impact.mjs); the orphaned
 * legacy change-impact.mjs module was removed (GG-10) — nothing outside its own test imported it.
 */
export function buildChangeReport({
  beforeGraph,
  afterGraph,
  beforeFiles = {},
  afterFiles = {},
  base = 'HEAD',
  target = 'WORKTREE',
  renames = [],
  diagnostics = [],
} = {}) {
  if (!beforeGraph && !afterGraph) {
    throw new Error('At least one graph snapshot is required to compute a change report');
  }

  const cleanBefore = Object.create(null);
  const cleanAfter = Object.create(null);
  for (const [k, v] of Object.entries(beforeFiles ?? {})) cleanBefore[clean(k)] = String(v ?? '');
  for (const [k, v] of Object.entries(afterFiles ?? {})) cleanAfter[clean(k)] = String(v ?? '');

  const older = new Map((beforeGraph?.nodes ?? []).map((n) => [n.id, n]));
  const newer = new Map((afterGraph?.nodes ?? []).map((n) => [n.id, n]));
  const beforeFileMap = beforeGraph?.files ?? {};
  const afterFileMap = afterGraph?.files ?? {};
  const allFilePaths = new Set([...Object.keys(beforeFileMap), ...Object.keys(afterFileMap)]);

  const renamedByNew = new Map(renames.map((r) => [clean(r.to), clean(r.from)]));
  const renamedByOld = new Map(renames.map((r) => [clean(r.from), clean(r.to)]));

  const fileChanges = [];
  const formattingOnlyFiles = new Set();

  for (const f of [...allFilePaths].sort()) {
    const inBefore = Object.hasOwn(beforeFileMap, f);
    const inAfter = Object.hasOwn(afterFileMap, f);
    if (!inBefore && inAfter) {
      if (renamedByNew.has(f)) {
        fileChanges.push({ status: 'renamed', file: f, previousFile: renamedByNew.get(f) });
      } else {
        fileChanges.push({ status: 'added', file: f });
      }
    } else if (inBefore && !inAfter) {
      if (!renamedByOld.has(f)) fileChanges.push({ status: 'removed', file: f });
    } else if ((typeof beforeFileMap[f] === 'object' ? (beforeFileMap[f]?.hash ?? JSON.stringify(beforeFileMap[f])) : beforeFileMap[f]) !==
               (typeof afterFileMap[f] === 'object' ? (afterFileMap[f]?.hash ?? JSON.stringify(afterFileMap[f])) : afterFileMap[f])) {
      const ext = path.posix.extname(f).toLowerCase();
      const rawA = cleanBefore[f];
      const rawB = cleanAfter[f];
      if (rawA !== undefined && rawB !== undefined && rawA === rawB) continue;
      if (rawA !== undefined && rawB !== undefined && normalizeCodeNoise(rawA, ext) === normalizeCodeNoise(rawB, ext)) {
        formattingOnlyFiles.add(f);
        fileChanges.push({ status: 'modified', file: f, formattingOnly: true });
      } else {
        fileChanges.push({ status: 'modified', file: f, formattingOnly: false });
      }
    }
  }

  const changedFileSet = new Set(fileChanges.map((c) => c.file));
  const diff = (beforeGraph && afterGraph)
    ? diffGraphs(beforeGraph, afterGraph, { includeFiles: true })
    : { addedNodes: [], removedNodes: [], changedNodes: [], renamedNodes: [], addedEdges: [], removedEdges: [] };

  const beforeSigs = extractJsDeclSignatureMap(beforeGraph, cleanBefore);
  const afterSigs = extractJsDeclSignatureMap(afterGraph, cleanAfter);

  const symbolChanges = [];
  const findings = [];
  const affectedNodesMap = new Map();
  const affectedServicesSet = new Set();
  const collectedPaths = [];
  const pathKeys = new Set();

  const fallbackFileOwners = new Map();
  for (const g of [beforeGraph, afterGraph]) {
    if (!g || g._apps) continue;
    const nt = new Map((g.nodes ?? []).map((n) => [n.id, canonicalLabel(n.type)]));
    const parentOf = new Map();
    for (const e of g.edges ?? []) {
      if (canonicalLabel(e.label) === 'belongs_to') parentOf.set(e.target, e.source);
    }
    const fMap = new Map();
    for (const [child] of parentOf) {
      if (!child.startsWith('file:')) continue;
      let cur = child;
      const seen = new Set();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const t = nt.get(cur);
        if (t === 'application' || t === 'service') { fMap.set(child.slice(5), cur); break; }
        cur = parentOf.get(cur);
      }
    }
    fallbackFileOwners.set(g, fMap);
  }

  const recordServiceFromNode = (node, graphRef) => {
    if (!node) return null;
    if (canonicalLabel(node.type) === 'application' || canonicalLabel(node.type) === 'service') {
      affectedServicesSet.add(JSON.stringify({ id: node.id, name: node.name ?? node.id }));
      return node.id;
    }
    let appId = node.file && graphRef?._apps ? ownerOf(graphRef._apps, node.file) : null;
    if (!appId && node.file && graphRef && fallbackFileOwners.has(graphRef)) {
      appId = fallbackFileOwners.get(graphRef).get(clean(node.file)) ?? null;
    }
    if (appId) {
      const appNode = (graphRef?.nodes ?? []).find((x) => x.id === appId);
      affectedServicesSet.add(JSON.stringify({ id: appId, name: appNode?.name ?? appId }));
    }
    return appId;
  };

  const DECLARATION_TYPES = new Set([
    'function', 'method', 'class', 'component', 'hook', 'server_action',
    'route', 'endpoint', 'webhook', 'controller', 'middleware', 'guard',
    'interface', 'type_alias', 'enum', 'exported_constant', 'table', 'column', 'model',
  ]);

  const renamedOldIds = new Set(diff.renamedNodes.map((r) => r.fromId));
  const renamedNewIds = new Set(diff.renamedNodes.map((r) => r.toId));

  for (const r of diff.renamedNodes) {
    if (!DECLARATION_TYPES.has(canonicalLabel(older.get(r.fromId)?.type))) continue;
    symbolChanges.push({
      status: 'renamed',
      nodeId: r.toId,
      previousId: r.fromId,
      name: r.toName,
      previousName: r.fromName,
      type: canonicalLabel(newer.get(r.toId)?.type),
      file: r.file,
      line: newer.get(r.toId)?.line ?? null,
    });
  }

  for (const n of diff.addedNodes) {
    if (!DECLARATION_TYPES.has(canonicalLabel(n.type))) continue;
    if (renamedNewIds.has(n.id)) continue;
    symbolChanges.push({
      status: 'added',
      nodeId: n.id,
      name: n.name ?? n.id,
      type: canonicalLabel(n.type),
      file: n.file ?? null,
      line: n.line ?? null,
    });
  }

  for (const n of diff.removedNodes) {
    if (!DECLARATION_TYPES.has(canonicalLabel(n.type))) continue;
    if (renamedOldIds.has(n.id)) continue;
    symbolChanges.push({
      status: 'removed',
      nodeId: n.id,
      name: n.name ?? n.id,
      type: canonicalLabel(n.type),
      file: n.file ?? null,
      line: n.line ?? null,
    });
  }

  // Detect body modifications (via symbolHash) and signature diffs for surviving symbols
  for (const n of newer.values()) {
    if (!n.file || !DECLARATION_TYPES.has(canonicalLabel(n.type)) || renamedNewIds.has(n.id)) continue;
    const prev = older.get(n.id);
    if (!prev) continue;
    if (formattingOnlyFiles.has(clean(n.file))) continue;

    const hashChanged = typeof prev.symbolHash === 'string' && typeof n.symbolHash === 'string' && prev.symbolHash !== n.symbolHash;
    const propChanged = ['name', 'type', 'path', 'method', 'signature'].some((k) => prev[k] !== n[k]);
    const bSig = beforeSigs.signatures.get(n.id);
    const aSig = afterSigs.signatures.get(n.id);
    const sigChanged = bSig && aSig && (
      JSON.stringify(bSig.params) !== JSON.stringify(aSig.params) ||
      bSig.returnType !== aSig.returnType
    );

    if (hashChanged || propChanged || sigChanged) {
      let snippetSame = false;
      if (hashChanged && !propChanged && !sigChanged && cleanBefore[clean(n.file)] && cleanAfter[clean(n.file)] && prev.line && n.line) {
        const prevLines = cleanBefore[clean(n.file)].split(/\r?\n/).slice(prev.line - 1, prev.endLine ?? prev.line).join('\n');
        const nextLines = cleanAfter[clean(n.file)].split(/\r?\n/).slice(n.line - 1, n.endLine ?? n.line).join('\n');
        const ext = path.posix.extname(n.file).toLowerCase();
        if (normalizeCodeNoise(prevLines, ext) === normalizeCodeNoise(nextLines, ext)) {
          snippetSame = true;
        }
      }
      if (snippetSame) continue;

      symbolChanges.push({
        status: 'modified',
        nodeId: n.id,
        name: n.name ?? n.id,
        type: canonicalLabel(n.type),
        file: n.file ?? null,
        line: n.line ?? null,
        signatureChanged: Boolean(sigChanged),
        beforeSignature: bSig ?? null,
        afterSignature: aSig ?? null,
      });
    }
  }

  // Dual-graph impact traversal: removed in BEFORE (filtered against surviving AFTER nodes), modified/added in AFTER.
  // Iterate EVERY symbol change (GG-08): the former slice(0, 24) silently dropped breaking
  // findings beyond the cap. Output size stays bounded by MAX_AFFECTED_NODES / MAX_PATHS.
  const changedSymbolIds = symbolChanges.map((s) => s.nodeId);
  for (const ch of symbolChanges) {
    const isRemoved = ch.status === 'removed';
    const refGraph = isRemoved ? beforeGraph : afterGraph;
    const originNode = (isRemoved ? older : newer).get(ch.nodeId);
    if (!originNode || !refGraph) continue;
    recordServiceFromNode(originNode, refGraph);

    let hits = [];
    try {
      hits = impact(refGraph, originNode.id, { maxDepth: 6, scope: 'all' });
    } catch {
      hits = [];
    }

    const validHits = isRemoved
      ? hits.filter((h) => !h.node.file || Object.hasOwn(afterFileMap, clean(h.node.file)) || newer.has(h.node.id))
      : hits;

    for (const h of validHits) {
      if (affectedNodesMap.size < MAX_AFFECTED_NODES) {
        affectedNodesMap.set(h.node.id, {
          ...summarizeNodeBrief(h.node, refGraph),
          hops: h.hops,
          crossService: h.crossService,
          confidence: h.confidence,
        });
      }
      recordServiceFromNode(h.node, refGraph);
      if (collectedPaths.length < MAX_PATHS && h.path?.length >= 2) {
        const pk = `${isRemoved ? 'before' : 'after'}:${h.path.join('->')}`;
        if (!pathKeys.has(pk)) {
          pathKeys.add(pk);
          collectedPaths.push({
            revision: isRemoved ? base : target,
            originId: originNode.id,
            targetId: h.node.id,
            crossService: h.crossService,
            path: h.path,
            nodes: h.path.map((id) => summarizeNodeBrief((isRemoved ? older : newer).get(id), refGraph)).filter(Boolean),
          });
        }
      }
    }

    // Check added required parameters against surviving callers
    if (ch.status === 'modified' && ch.beforeSignature && ch.afterSignature) {
      const prevReq = ch.beforeSignature.params.filter((p) => p.required).length;
      const nextReq = ch.afterSignature.params.filter((p) => p.required).length;
      if (nextReq > prevReq) {
        const directCallers = validHits.filter((h) => h.hops === 1 && h.relations.some((r) => r.label === 'calls'));
        const incompatible = [];
        for (const dc of directCallers) {
          const sf = dc.node.file ? afterSigs.getSf(dc.node.file) : null;
          const callLine = dc.relations[0]?.evidence?.line ?? dc.node.line;
          const argsPassed = countCallArgumentsAtLine(sf, callLine, ch.name);
          if (argsPassed === null || argsPassed < nextReq) {
            incompatible.push({
              id: dc.node.id,
              name: dc.node.name,
              file: dc.node.file,
              line: callLine,
              argsPassed,
              requiredArgs: nextReq,
              context: dc.context,
            });
          }
        }
        if (incompatible.length) {
          findings.push({
            id: `signature:required-param:${ch.nodeId}`,
            category: 'signature-breaking',
            severity: incompatible.some((c) => (c.context?.category ?? c.context) === 'production') ? 'HIGH' : 'MEDIUM',
            confidence: 'confirmed',
            title: `Added required parameter on ${ch.name}() (${prevReq} → ${nextReq} required)`,
            explanation: `${ch.name} now requires ${nextReq} parameter(s) (previously ${prevReq}); ${incompatible.length} caller(s) pass fewer arguments.`,
            file: ch.file,
            line: ch.line,
            before: { requiredParams: prevReq, params: ch.beforeSignature.params },
            after: { requiredParams: nextReq, params: ch.afterSignature.params },
            nodeIds: [ch.nodeId, ...incompatible.map((c) => c.id)],
            consumers: incompatible,
            remediation: `Make the new parameter optional or update ${incompatible.length} caller(s).`,
          });
        }
      }
    }

    // Check removed declaration with surviving consumers
    if (isRemoved && canonicalLabel(originNode.type) !== 'route') {
      // N-ST-02: a removed PYTHON function whose name is still provided via a top-level assignment
      // alias is a valid compat migration (consumers still resolve) — NOT a removed-used break.
      // Python only: a .js file has no Python meta, so JS removed-used is byte-for-byte unchanged.
      const removedFile = clean(originNode.file);
      const providedViaAlias = path.posix.extname(removedFile).toLowerCase() === '.py' &&
        pyProvidesNameViaAlias(afterGraph, removedFile, originNode.name);
      const prodHits = validHits.filter((h) => h.hops <= 2 && ((h.context?.category ?? h.context) === 'production'));
      if (prodHits.length && !providedViaAlias) {
        findings.push({
          id: `symbol:removed-used:${originNode.id}`,
          category: 'removed-used-symbol',
          severity: 'HIGH',
          confidence: 'confirmed',
          title: `Removed ${canonicalLabel(originNode.type)} "${originNode.name}" still has surviving consumers`,
          explanation: `${originNode.name} (${originNode.file}:${originNode.line ?? 1}) was removed while ${prodHits.length} consumer(s) in ${target} still depend on it.`,
          file: originNode.file,
          line: originNode.line,
          before: summarizeNodeBrief(originNode, beforeGraph),
          after: null,
          nodeIds: [originNode.id, ...prodHits.map((h) => h.node.id)],
          consumers: prodHits.map((h) => ({
            id: h.node.id,
            name: h.node.name,
            file: h.node.file,
            line: h.node.line,
            context: h.context,
          })),
          remediation: `Restore ${originNode.name} or update surviving callers.`,
        });
      }
    }
  }

  // Intact file sets (hoisted so the removed-export check below resolves specifiers immune to
  // node-id/edge-target redaction, O-1). Built from the unsanitized file-map keys.
  const beforeFileSet = new Set(Object.keys(beforeFileMap).map(clean));
  const afterFileSet = new Set(Object.keys(afterFileMap).map(clean));
  // Check removed exports with surviving imports in afterFiles
  for (const [file, bExp] of beforeSigs.exportedNamesByFile) {
    if (!Object.hasOwn(afterFileMap, file)) continue;
    const aExp = afterSigs.exportedNamesByFile.get(file) ?? new Set();
    for (const sym of bExp) {
      if (aExp.has(sym)) continue;
      const importers = [];
      for (const [impFile, impList] of afterSigs.importedNamesByFile) {
        if (impFile === file) continue;
        for (const item of impList) {
          if (item.imported !== sym) continue;
          // O-1: match on the INTACT resolved specifier, not a sanitizable edge target (an
          // auth-header-like path segment redacts edge endpoints, which would hide the break).
          if (resolveJsModuleTarget(impFile, item.source, afterFileSet) !== file) continue;
          importers.push({ id: `file:${impFile}`, name: impFile, file: impFile, line: item.line, context: contextOf(afterGraph, impFile)?.category ?? 'production' });
        }
      }
      if (importers.length) {
        const fid = `export:removed:${file}:${sym}`;
        if (!findings.some((x) => x.id === fid)) {
          findings.push({
            id: fid,
            category: 'removed-export',
            severity: importers.some((i) => i.context === 'production') ? 'HIGH' : 'MEDIUM',
            confidence: 'confirmed',
            title: `Removed export "${sym}" from ${file} with surviving import(s)`,
            explanation: `Export \`${sym}\` was removed from \`${file}\` while ${importers.length} file(s) still import it.`,
            file,
            line: null,
            before: { export: sym, file },
            after: null,
            nodeIds: [`file:${file}`, ...importers.map((i) => i.id)],
            consumers: importers,
            remediation: `Re-export \`${sym}\` from \`${file}\` or update its importers.`,
          });
        }
      }
    }
  }

  // J-3 / K-3 / K-4: whole-module deletion — even a declaration-less module (only a `file:`
  // node, e.g. `export default {…}` or a constants-only .py) breaks surviving importers
  // (runtime module-not-found / ModuleNotFoundError). The removed-export check above requires
  // the file to SURVIVE and relies on AFTER import edges, which vanish once the target is
  // deleted. Discover importers of the deleted module and fire ONLY when the import no longer
  // resolves to a SURVIVING file in AFTER:
  //   K-3: a .js->.ts or dir-index alternative still satisfies the specifier -> NO break.
  //   K-4: Python importers are discovered via INTACT resolvedFile ground truth (O-1).
  const survives = (f) => f != null && Object.hasOwn(afterFileMap, f);
  // L-1 / M-ST-01: a surviving alternative satisfies the import ONLY if it PROVIDES the imported
  // binding. Consult BOTH analyzer export surfaces: the ESM-syntax surface (exportedNamesByFile,
  // which covers literal `export default {…}` and re-exports) AND the resolved `_fileFacts.js.exports`
  // (which covers CJS `module.exports`/`exports.x` AND ESM declarations). A CJS survivor has a
  // DEFINED-BUT-EMPTY ESM-syntax Set yet a populated js.exports; consulting only the former fabricated
  // HIGH on valid ESM->CJS migrations. CJS interop always binds module.exports as the default import.
  const survivorProvides = (target, imported) => {
    if (imported === '*') return true;                 // namespace import valid if the module exists
    const exp = afterSigs.exportedNamesByFile.get(target);
    if (exp?.has(imported)) return true;               // ESM syntax surface (literal default / re-exports)
    const js = afterGraph?._fileFacts?.[target]?.js;
    if (js?.exports && Object.hasOwn(js.exports, imported)) return true;   // resolved surface (CJS-aware)
    if (imported === 'default' && js?.cjsSurface) return true;             // CJS default === module.exports
    if (!exp && !js?.exports) return true;             // no surface info at all: do not fabricate
    return false;
  };
  for (const rawFile of Object.keys(beforeFileMap)) {
    const file = clean(rawFile);
    if (Object.hasOwn(afterFileMap, file)) continue;   // module survives
    if (renamedByOld.has(file)) continue;              // file rename, not a deletion
    const importers = [];
    const seenImporters = new Set();
    const addImporter = (impFile, line, imported) => {
      if (impFile === file || !Object.hasOwn(afterFileMap, impFile) || seenImporters.has(impFile)) return;
      seenImporters.add(impFile);
      importers.push({ id: `file:${impFile}`, name: impFile, file: impFile, line, imported, context: contextOf(afterGraph, impFile)?.category ?? 'production' });
    };
    // JS/TS importers: AFTER import surface (migration-safe). The specifier must have targeted
    // the deleted module in BEFORE and must NOT resolve to a surviving alternative in AFTER (K-3).
    for (const [impFile, impList] of afterSigs.importedNamesByFile) {
      if (impFile === file || !Object.hasOwn(afterFileMap, impFile)) continue;
      for (const item of impList) {
        if (resolveJsModuleTarget(impFile, item.source, beforeFileSet) !== file) continue;
        const afterTarget = resolveJsModuleTarget(impFile, item.source, afterFileSet);
        // K-3 / L-1: benign only if a surviving alternative resolves AND provides the binding.
        if (survives(afterTarget) && survivorProvides(afterTarget, item.imported)) continue;
        addImporter(impFile, item.line, item.imported);
        break;
      }
    }
    // N-ST-01 / O-ST-02 / O-1: CJS require() importers, FORM-AGNOSTIC and SANITIZATION-ROBUST. Drive
    // from each surviving importer's INTACT require specifier (js.imports cjs / js.reexports /
    // facts.imports) resolved against the BEFORE file set — NOT from sanitizable `file:${file}` edge
    // targets: an auth-header-like path segment ('Basic Auth/') redacts node ids/edge endpoints, which
    // would otherwise hide the break. Mirrors the robust ESM J-3 approach. require() binds the whole
    // module.exports, so a surviving alternative module satisfies it (existence). addImporter dedups.
    for (const impFile of Object.keys(afterFileMap)) {
      if (!AST_EXTS.has(path.posix.extname(impFile).toLowerCase())) continue;
      const facts = afterGraph?._fileFacts?.[impFile];
      const cjsSources = [];
      for (const imp of facts?.js?.imports ?? []) if (imp.cjs && typeof imp.source === 'string') cjsSources.push({ source: imp.source, line: imp.line, imported: imp.imported ?? 'default' });
      for (const re of facts?.js?.reexports ?? []) if (typeof re.source === 'string') cjsSources.push({ source: re.source, line: re.line, imported: '*' });
      for (const imp of facts?.imports ?? []) if (imp.python === false && typeof imp.specifier === 'string') cjsSources.push({ source: imp.specifier, line: imp.line, imported: 'default' });
      for (const cand of cjsSources) {
        if (resolveJsModuleTarget(impFile, cand.source, beforeFileSet) !== file) continue;
        const afterTarget = resolveJsModuleTarget(impFile, cand.source, afterFileSet);
        if (survives(afterTarget)) continue;            // require() resolves to a survivor -> benign
        addImporter(impFile, cand.line ?? null, cand.imported);
        break;
      }
    }
    // K-4 / L-3 / O-1: Python importers via INTACT resolvedFile ground truth (not sanitizable edge
    // targets, which an auth-header-like path segment would redact). Confirm the BEFORE import targeted
    // the deleted module via resolvedFile on the entry / names-as-modules, then check the matching AFTER
    // import still resolves to a SURVIVING file. Covers `import cfg`, `from cfg import X`, AND
    // from-import-of-module `from pkg import cfg` / `from . import cfg` (names[].resolvedFile).
    for (const impFile of Object.keys(afterFileMap)) {
      if (path.posix.extname(impFile).toLowerCase() !== '.py') continue;
      const beforeImports = beforeGraph?._pythonMeta?.[impFile]?.imports ?? [];
      const afterImports = afterGraph?._pythonMeta?.[impFile]?.imports ?? [];
      for (const bImp of beforeImports) {
        const entryHit = bImp.resolvedFile === file;
        const nameHits = (bImp.names ?? []).filter((n) => n.resolvedFile === file);
        if (!entryHit && !nameHits.length) continue;
        const aImp = afterImports.find((a) => a.kind === bImp.kind && (a.module ?? '') === (bImp.module ?? '') && (a.level ?? 0) === (bImp.level ?? 0));
        if (!aImp) continue;                            // import removed in AFTER -> migrated
        const entryOk = !entryHit || (aImp.resolvedFile && Object.hasOwn(afterFileMap, aImp.resolvedFile));
        const namesOk = nameHits.every((n) => {
          const aName = (aImp.names ?? []).find((x) => x.name === n.name);
          return aName?.resolvedFile && Object.hasOwn(afterFileMap, aName.resolvedFile);
        });
        if (entryOk && namesOk) continue;               // still resolves to a survivor -> benign
        addImporter(impFile, bImp.line, nameHits[0]?.name ?? (bImp.names ?? [])[0]?.name);
        break;
      }
    }
    if (!importers.length) continue;                   // nobody imports it: benign deletion
    // Modules WITH declarations already break via removed-used/removed-export; don't double-count.
    if (findings.some((f) => f.file === file || (f.nodeIds ?? []).includes(`file:${file}`))) continue;
    const fid = `module:removed:${file}`;
    if (findings.some((f) => f.id === fid)) continue;
    findings.push({
      id: fid,
      category: 'removed-export',
      severity: importers.some((i) => i.context === 'production') ? 'HIGH' : 'MEDIUM',
      confidence: 'confirmed',
      title: `Removed module "${file}" still has surviving import(s)`,
      explanation: `Module \`${file}\` was deleted while ${importers.length} surviving file(s) still import it (runtime module-not-found).`,
      file,
      line: null,
      before: { file, exports: [...(beforeSigs.exportedNamesByFile.get(file) ?? [])] },
      after: null,
      nodeIds: [`file:${file}`, ...importers.map((i) => i.id)],
      consumers: importers,
      remediation: `Restore \`${file}\` or migrate its importers to a replacement module.`,
    });
  }

  // E-DIFF-01: a confident rename must NOT hide un-migrated callers still referencing the OLD name.
  // detectRenames pairs an in-place replacement as a rename, which filters the old node out of
  // `removed` so the removed-used check above never fires. Report the break here instead of a
  // benign LOW rename. A genuinely migrated rename has no surviving old-name reference (no finding).
  for (const r of diff.renamedNodes) {
    const oldNode = older.get(r.fromId);
    if (!oldNode || !DECLARATION_TYPES.has(canonicalLabel(oldNode.type))) continue;
    if (canonicalLabel(oldNode.type) === 'route') continue; // route renames are covered by contract diffs
    const oldFile = clean(oldNode.file);
    // Skip if a removed-export finding already reports this old name in the same file (avoid double-counting).
    if (findings.some((f) => f.category === 'removed-export' && f.before?.export === r.fromName && f.before?.file === oldFile)) continue;
    const consumers = findUnmigratedRenameConsumers(r, afterGraph, cleanAfter, afterSigs.getSf, DECLARATION_TYPES)
      .map((c) => ({ ...c, context: contextOf(afterGraph, c.file) ?? null }));
    if (!consumers.length) continue;
    const fid = `symbol:removed-used:${r.fromId}`;
    if (findings.some((f) => f.id === fid)) continue;
    const prodConsumers = consumers.filter((c) => (c.context?.category ?? 'production') === 'production');
    findings.push({
      id: fid,
      category: 'removed-used-symbol',
      severity: prodConsumers.length ? 'HIGH' : 'MEDIUM',
      confidence: 'confirmed',
      title: `Renamed ${canonicalLabel(oldNode.type)} "${r.fromName}" → "${r.toName}" still has surviving consumers using the old name`,
      explanation: `${r.fromName} (${oldNode.file}:${oldNode.line ?? 1}) was renamed to ${r.toName}, but ${consumers.length} surviving consumer(s) in ${target} still reference ${r.fromName}, which no longer exists.`,
      file: oldNode.file,
      line: oldNode.line,
      before: summarizeNodeBrief(oldNode, beforeGraph),
      after: summarizeNodeBrief(newer.get(r.toId), afterGraph),
      nodeIds: [r.fromId, ...consumers.map((c) => c.id)],
      consumers,
      remediation: `Update surviving callers to use ${r.toName}, or restore ${r.fromName}.`,
    });
  }

  // Flag API Contract diffs (Express, Next.js, FastAPI <-> fetch/Axios/components)
  const { contractDiffs, findings: contractFindings } = diffApiContracts({
    beforeGraph,
    beforeFiles: cleanBefore,
    afterGraph,
    afterFiles: cleanAfter,
  });
  for (const cf of contractFindings) {
    findings.push(cf);
    for (const c of cf.consumers ?? []) {
      const node = newer.get(c.id) ?? older.get(c.id);
      if (node) {
        recordServiceFromNode(node, newer.has(c.id) ? afterGraph : beforeGraph);
        if (!affectedNodesMap.has(node.id) && affectedNodesMap.size < MAX_AFFECTED_NODES) {
          affectedNodesMap.set(node.id, { ...summarizeNodeBrief(node, afterGraph), hops: 1, crossService: true, confidence: 'confirmed' });
        }
      }
    }
  }

  // Shared multi-service modification severity check
  const affectedServices = [...affectedServicesSet]
    .map((s) => JSON.parse(s))
    .sort((a, b) => a.name.localeCompare(b.name));

  if (affectedServices.length >= 2 && !findings.some((f) => f.severity === 'CRITICAL' || f.severity === 'HIGH')) {
    const sharedMod = symbolChanges.find((c) => c.status === 'modified');
    if (sharedMod) {
      findings.push({
        id: `cross-service:modified:${sharedMod.nodeId}`,
        category: 'cross-service-change',
        severity: 'MEDIUM',
        confidence: 'inferred',
        title: `Modified "${sharedMod.name}" impacts ${affectedServices.length} services`,
        explanation: `Changes to \`${sharedMod.name}\` propagate across ${affectedServices.map((s) => s.name).join(', ')}.`,
        file: sharedMod.file,
        line: sharedMod.line,
        before: null,
        after: null,
        nodeIds: [sharedMod.nodeId, ...affectedNodesMap.keys()].slice(0, 20),
        consumers: [],
      });
    }
  }

  // Ensure every non-formatting behavioral change still emits at least a LOW/INFO informational finding if no higher finding exists for it
  if (!findings.length && symbolChanges.length) {
    const top = symbolChanges[0];
    findings.push({
      id: `change:localized:${top.nodeId}`,
      category: top.status === 'added' ? 'symbol-added' : 'localized-change',
      severity: top.status === 'added' ? 'INFO' : 'LOW',
      confidence: 'confirmed',
      title: `${top.status[0].toUpperCase()}${top.status.slice(1)} ${top.type} "${top.name}"`,
      explanation: affectedNodesMap.size
        ? `Localized change with ${affectedNodesMap.size} downstream node(s) and no detected breaking contracts.`
        : `Localized change with no identified downstream incompatibilities.`,
      file: top.file,
      line: top.line,
      before: null,
      after: null,
      nodeIds: [top.nodeId],
      consumers: [],
    });
  }

  findings.sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9) || a.id.localeCompare(b.id));

  // Select affected tests
  const affectedTests = selectAffectedTests({
    beforeGraph,
    afterGraph,
    changedNodeIds: [...new Set([...changedSymbolIds, ...affectedNodesMap.keys()])],
    changedFiles: [...changedFileSet],
    files: Object.keys(cleanAfter).length ? cleanAfter : cleanBefore,
  });

  const normalizedFindings = findings.map((f) => {
    const rawConsumers = f.affectedConsumers ?? f.consumers ?? [];
    return {
      ...f,
      location: f.location ? { ...f.location } : (f.file ? { file: f.file, line: f.line ?? null } : null),
      affectedConsumers: rawConsumers.map((c) => ({ ...c })),
      consumers: rawConsumers.map((c) => ({ ...c })),
      suggestedRemediation: f.suggestedRemediation ?? f.remediation ?? null,
      paths: Array.isArray(f.paths) ? f.paths.map((p) => (Array.isArray(p) ? [...p] : p)) : [],
    };
  });

  const breakingChanges = normalizedFindings.filter((f) => f.severity === 'CRITICAL' || f.severity === 'HIGH').length;
  const potentialBreakages = normalizedFindings.filter((f) => f.severity === 'MEDIUM').length;
  const affectedNodes = [...affectedNodesMap.values()];

  return {
    version: 1,
    base,
    target,
    summary: {
      filesChanged: fileChanges.length,
      filesAdded: fileChanges.filter((c) => c.status === 'added').length,
      filesRemoved: fileChanges.filter((c) => c.status === 'removed').length,
      filesModified: fileChanges.filter((c) => c.status === 'modified').length,
      filesRenamed: fileChanges.filter((c) => c.status === 'renamed').length,
      symbolsChanged: symbolChanges.length,
      symbolsAdded: symbolChanges.filter((c) => c.status === 'added').length,
      symbolsRemoved: symbolChanges.filter((c) => c.status === 'removed').length,
      symbolsModified: symbolChanges.filter((c) => c.status === 'modified').length,
      symbolsRenamed: symbolChanges.filter((c) => c.status === 'renamed').length,
      affectedNodes: affectedNodes.length,
      affectedServices: affectedServices.length,
      breakingChanges,
      potentialBreakages,
      affectedTests: affectedTests.totalFiles,
    },
    fileChanges,
    changes: symbolChanges,
    contractDiffs,
    findings: normalizedFindings,
    affectedNodes,
    affectedServices,
    affectedTests,
    paths: collectedPaths,
    graphDiff: {
      addedNodeIds: diff.addedNodes.map((n) => n.id),
      removedNodeIds: diff.removedNodes.map((n) => n.id),
      modifiedNodeIds: symbolChanges.filter((c) => c.status === 'modified').map((c) => c.nodeId),
      renamedNodes: diff.renamedNodes,
      removedNodes: diff.removedNodes.slice(0, 60).map((n) => summarizeNodeBrief(n, beforeGraph)),
    },
    diagnostics,
  };
}

/**
 * Load & analyze two repository states (`HEAD -> WORKTREE`, `HEAD -> INDEX`, or `COMMIT A -> COMMIT B`)
 * without modifying `.weavex`'s `WORKTREE` row or the user's working directory.
 */
export async function analyzeChangeReport({
  root,
  store = null,
  base = 'HEAD',
  target = 'WORKTREE',
  analysisMode = undefined,
  pythonBin = undefined,
} = {}) {
  const absRoot = path.resolve(root);
  const resolvedHead = headRevision(absRoot);
  const actualBase = base === 'HEAD' ? (resolvedHead === 'UNBORN' ? null : resolvedHead) : base;

  const loadSnapshot = async (rev) => {
    if (!rev) {
      return {
        graph: { nodes: [], edges: [], files: {}, unresolved: [], diagnostics: [] },
        files: Object.create(null),
        diagnostics: [],
      };
    }
    if (rev === 'WORKTREE') {
      // Read-only WORKTREE snapshot resolution: reuse store cache only if compatible and never mutate WORKTREE row or watcher cache.
      const files = readEligibleWorktreeFiles(absRoot);
      const head = headRevision(absRoot);
      const key = fingerprintTree(head, files);
      const saved = store?.load('WORKTREE') ?? null;
      const cap = computeAnalysisCapability(files, {
        analysisMode: analysisMode ?? analyze.analysisMode,
        pythonBin: pythonBin ?? analyze.pythonBin,
        pipelineVersion: analyze.pipelineVersion,
        bypassCache: true,
      });
      const compatible = Boolean(
        saved &&
        saved.worktreeKey === key &&
        saved.pipelineVersion === analyze.pipelineVersion &&
        (!analyze.supportsAnalysisCapability || (
          saved.analysis?.mode === cap.mode &&
          saved.analysis?.capabilityKey === cap.capabilityKey
        )),
      );
      const graph = compatible
        ? saved
        : await analyze(files, saved, null, {
            analysisMode: cap.mode,
            ...(pythonBin !== undefined ? { pythonBin } : {}),
          });
      if (!graph.worktreeKey) graph.worktreeKey = key;
      return { graph, files, diagnostics: [] };
    }
    if (rev === 'INDEX') {
      // Never write INDEX into `store` WORKTREE slot!
      const staged = readStagedFiles(absRoot);
      const diagnostics = [];
      if (staged.unmerged.length) {
        diagnostics.push({ kind: 'unmerged-index', files: staged.unmerged, message: `${staged.unmerged.length} unmerged index path(s)` });
      }
      const graph = await analyze(staged.files, null, null, { analysisMode, pythonBin });
      return { graph, files: staged.files, diagnostics, renames: staged.renames };
    }
    // Git commit SHA or ref
    const files = treeFiles(absRoot, rev);
    const saved = store?.load(rev);
    let graph;
    if (saved && saved.pipelineVersion === analyze.pipelineVersion && (!analysisMode || saved.analysis?.mode === analysisMode)) {
      graph = saved;
    } else {
      graph = await analyze(files, null, null, { analysisMode, pythonBin });
      if (store && /^[0-9a-f]{40}$/i.test(rev)) {
        try { store.save(rev, graph); } catch {}
      }
    }
    return { graph, files, diagnostics: [] };
  };

  const beforeState = await loadSnapshot(actualBase);
  const afterState = await loadSnapshot(target);
  const renames = afterState.renames ?? (actualBase ? detectGitRenames(absRoot, actualBase, target) : []);

  return buildChangeReport({
    beforeGraph: beforeState.graph,
    afterGraph: afterState.graph,
    beforeFiles: beforeState.files,
    afterFiles: afterState.files,
    base: base === 'HEAD' ? (resolvedHead === 'UNBORN' ? 'EMPTY' : 'HEAD') : base,
    target,
    renames,
    diagnostics: [...(beforeState.diagnostics ?? []), ...(afterState.diagnostics ?? [])],
  });
}

const DEFAULT_CONSUMER_PREVIEW = 3;
const EXPLAIN_CONSUMER_LIMIT = 25;

function formatRevisionLabel(rev) {
  if (typeof rev === 'string' && /^[0-9a-f]{40}$/i.test(rev)) return rev.slice(0, 7);
  return String(rev ?? '');
}

function selectConsumerPreview(consumers, limit) {
  if (!Array.isArray(consumers) || consumers.length <= limit) return consumers ?? [];
  const chosen = [];
  const seenFiles = new Set();
  for (const c of consumers) {
    if (chosen.length >= limit) break;
    const key = c.file ?? c.name ?? '';
    if (key && !seenFiles.has(key)) {
      seenFiles.add(key);
      chosen.push(c);
    }
  }
  if (chosen.length < limit) {
    const pickedSet = new Set(chosen);
    for (const c of consumers) {
      if (chosen.length >= limit) break;
      if (!pickedSet.has(c)) chosen.push(c);
    }
  }
  return chosen;
}

/**
 * Format ChangeReport into readable terminal output for `weavex check`.
 */
export function formatChangeReportText(report, { explain = false, strict = false, color = false, unicode } = {}) {
  const fmt = createFormatter({ color, unicode });
  const s = report.summary;
  const breakingCount = s.breakingChanges ?? 0;
  const hasBreaking = breakingCount > 0;
  const lines = [];

  const statusBadge = hasBreaking && strict
    ? fmt.failBold(`${fmt.sym.fail} BLOCKED (${formatCount(breakingCount)} breaking finding${breakingCount === 1 ? '' : 's'})`)
    : hasBreaking
      ? fmt.warnBold(`${fmt.sym.warn} BREAKING CHANGES (${formatCount(breakingCount)} finding${breakingCount === 1 ? '' : 's'}, advisory)`)
      : fmt.okBold(`${fmt.sym.ok} PASSED`);

  lines.push(`${fmt.heading(`${fmt.sym.diamond} WEAVEX CHECK`)}  ${statusBadge}`);
  lines.push('');
  lines.push(...fmt.kv([
    ['Comparing', `${formatRevisionLabel(report.base)} ${fmt.sym.arrow} ${formatRevisionLabel(report.target)}`],
    ['Scope', `${formatCount(s.filesChanged)} file${s.filesChanged === 1 ? '' : 's'} changed ${fmt.sym.dot} ${formatCount(s.symbolsChanged)} symbol${s.symbolsChanged === 1 ? '' : 's'} changed ${fmt.sym.dot} ${formatCount(s.affectedServices)} service${s.affectedServices === 1 ? '' : 's'} affected`],
  ], { indent: 2, minWidth: 10 }));
  lines.push('');

  const actionable = report.findings.filter((f) => f.severity !== 'INFO');
  if (!actionable.length && !hasBreaking) {
    lines.push(`  ${fmt.ok(fmt.sym.ok)} No breaking changes detected.`);
    lines.push('');
  }

  const visibleFindings = report.findings.filter((f) => explain || f.severity !== 'INFO' || !actionable.length);
  const findingLimit = explain ? 25 : 8;
  const shownFindings = visibleFindings.slice(0, findingLimit);

  for (const f of shownFindings) {
    const tag = f.severity === 'CRITICAL' ? 'CRITICAL RISK'
      : f.severity === 'HIGH' ? 'HIGH RISK'
      : f.severity === 'MEDIUM' ? 'MEDIUM RISK'
      : f.severity;
    const styledTag = f.severity === 'CRITICAL' || f.severity === 'HIGH'
      ? fmt.failBold(tag)
      : f.severity === 'MEDIUM'
        ? fmt.warnBold(tag)
        : fmt.cmd(tag);

    lines.push(`  ${styledTag}  ${fmt.bold(f.title)}`);
    if (explain && f.explanation) lines.push(`    ${fmt.dim(f.explanation)}`);
    if (f.consumers?.length) {
      const limit = explain ? EXPLAIN_CONSUMER_LIMIT : DEFAULT_CONSUMER_PREVIEW;
      const preview = selectConsumerPreview(f.consumers, limit);
      const hiddenCount = f.consumers.length - preview.length;
      lines.push(`    ${fmt.dim(`Affected consumers (${formatCount(f.consumers.length)})`)}`);
      preview.forEach((c, idx) => {
        const isLast = idx === preview.length - 1 && hiddenCount <= 0;
        const branch = isLast ? fmt.sym.lastBranch : fmt.sym.branch;
        const loc = `${c.file ?? c.name}${c.line ? `:${c.line}` : ''}`;
        const fieldNote = c.field ? fmt.dim(` (reads ${c.field})`) : '';
        lines.push(`      ${fmt.dim(branch)} ${loc}${fieldNote}`);
      });
      if (hiddenCount > 0) {
        const hint = explain ? '' : ' (--explain for full list)';
        lines.push(`      ${fmt.dim(fmt.sym.lastBranch)} ${fmt.dim(`+${formatCount(hiddenCount)} more affected reference${hiddenCount === 1 ? '' : 's'}${hint}`)}`);
      }
    }
    if (explain && f.remediation) lines.push(`    ${fmt.cmd('Remediation:')} ${f.remediation}`);
    lines.push('');
  }

  if (visibleFindings.length > shownFindings.length) {
    lines.push(`  ${fmt.dim(`+${formatCount(visibleFindings.length - shownFindings.length)} more finding(s) omitted.`)}`);
    lines.push('');
  }

  if (report.affectedTests?.tests?.length) {
    const totalTests = report.affectedTests.totalFiles ?? report.affectedTests.tests.length;
    const shownTests = report.affectedTests.tests.slice(0, explain ? 8 : 4);
    lines.push(`  ${fmt.bold(`Suggested tests (${formatCount(totalTests)})`)}`);
    for (const t of shownTests) {
      lines.push(`    ${fmt.ok(fmt.sym.check)} ${t.file}`);
    }
    if (report.affectedTests.tests.length > shownTests.length) {
      lines.push(`    ${fmt.dim(`+${formatCount(report.affectedTests.tests.length - shownTests.length)} more test file(s)`)}`);
    }
    if (report.affectedTests.commands?.length) {
      lines.push(`    ${fmt.dim('Run:')} ${fmt.cmd(report.affectedTests.commands.map((c) => c.command).join(' && '))}`);
    }
    lines.push('');
  } else {
    lines.push(`  ${fmt.dim('Suggested tests:')} ${fmt.dim('No statically linked tests identified.')}`);
  }

  if (hasBreaking && strict) {
    lines.push(`  ${fmt.failBold(`${fmt.sym.fail} Result:`)} Strict guard blocked this change (${formatCount(breakingCount)} breaking finding${breakingCount === 1 ? '' : 's'}, exit 1).`);
  } else if (hasBreaking) {
    lines.push(`  ${fmt.warnBold(`${fmt.sym.warn} Result:`)} ${formatCount(breakingCount)} breaking finding${breakingCount === 1 ? '' : 's'} detected (advisory mode).`);
  }

  if (!explain && report.findings.length) {
    lines.push(`  ${fmt.dim('Tip:')} Run ${fmt.cmd('weavex check --explain')} for full consumer paths and remediation.`);
  }
  return lines.join('\n').trimEnd();
}
