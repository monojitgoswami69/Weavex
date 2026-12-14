import React from 'react';
import Link from 'next/link';
import { CodeBlock } from '@/components/CodeBlock';
import { SITE } from '@/data/site';

export interface DocPageSpec {
  slug: string;
  title: string;
  metaTitle: string;
  description: string;
  prev?: { href: string; label: string };
  next?: { href: string; label: string };
  render: () => React.ReactNode;
}

export const DOC_PAGES: Record<string, DocPageSpec> = {
  'getting-started': {
    slug: 'getting-started',
    title: 'Getting started',
    metaTitle: 'Getting started | Weavex Docs',
    description: 'Requirements, source install (npm/npx once published), first commands, and the change-check loop.',
    prev: { href: '/docs', label: 'Overview' },
    next: { href: '/docs/installation', label: 'Installation' },
    render: () => (
      <>
        <p className="crumbs"><Link href="/docs">Docs</Link> / Getting started</p>
        <h1>Getting started</h1>
        <p>
          Weavex maps one Git repository at a time and stores the graph locally in <code>.weavex/project.weavex</code>. Structural analysis runs through Tree-sitter WASM first, while the bundled TypeScript Compiler API and optional Python AST/Pyright upgrades run when available.
        </p>

        <h2>Requirements</h2>
        <ul>
          <li><strong>Node.js &gt;= 22.13.0</strong>: required for built-in <code>node:sqlite</code> (<code>engines.node</code> in <code>package.json</code>).</li>
          <li><strong>Git on PATH</strong>: used for revision history, diffs, Git guards, and <code>HEAD</code> comparisons.</li>
          <li><strong>Python 3.8+ (optional)</strong>: enables Python AST, <code>symtable</code>, and bundled Pyright semantic upgrades. When absent, JS, TS, JSX, TSX, and Python still receive structural Tree-sitter analysis. Run <code>weavex doctor</code> to inspect detected engines.</li>
        </ul>
        <p>
          macOS, Linux, and Windows can run the CLI. Hook installers refuse certain custom hook managers; see <Link href="/docs/architecture#guards">Git guards</Link>.
        </p>

        <h2>Shortest setup</h2>
        {SITE.npmPublished ? (
          <p>Install the published CLI globally from npm or run it with <code>npx</code>:</p>
        ) : (
          <p>Weavex is <strong>not yet published to npm</strong>. Clone and link from GitHub source (npm/npx install will be available after publication):</p>
        )}
        {SITE.npmPublished && (
          <CodeBlock
            label="npm global install"
            code={`npm install -g ${SITE.packageName}\nweavex --help\nweavex doctor`}
          />
        )}
        <p style={{ marginTop: '0.9rem' }}>Clone and link from GitHub (see <Link href="/docs/installation">Installation</Link> for details):</p>
        <CodeBlock
          label="source setup"
          code={`git clone ${SITE.githubUrl}.git\ncd Weavex\nnpm ci\nnpm --prefix explorer ci\nnpm run build:explorer\nnpm link`}
        />

        <h2>First commands</h2>
        <p>Inside the repository you want to map:</p>
        <CodeBlock
          label="first run"
          code={`weavex init\nweavex status\nweavex doctor\nweavex serve --no-open`}
        />
        <ul>
          <li><code>weavex init</code> creates <code>.weavex/project.weavex</code> and indexes the working tree, printing <code>Initialized Weavex in &lt;path&gt;</code>. There is no <code>weavex analyze</code> command.</li>
          <li><code>weavex status</code> prints revision count, Git HEAD, node/edge counts, unresolved references, service names, freshness, guard status, and active engines.</li>
          <li><code>weavex serve</code> serves the prebuilt Explorer on <code>127.0.0.1</code> using ephemeral port <code>0</code> by default until <code>Ctrl+C</code>.</li>
        </ul>

        <h2>Change-check loop</h2>
        <CodeBlock
          label="change checks"
          code={`weavex check --explain\nweavex test\nweavex guard status`}
        />
        <p>
          <code>weavex check</code> compares <code>HEAD</code> against <code>WORKTREE</code> unless you pass <code>--staged</code>, <code>--incoming</code>, <code>--pre-push</code>, or explicit <code>--base</code> / <code>--target</code>. Strict mode is opt-in and exits <code>1</code> for CRITICAL or HIGH findings, or when a <code>--pre-push</code> analysis cannot be baselined against the remote (incomplete).
        </p>
      </>
    ),
  },

  installation: {
    slug: 'installation',
    title: 'Installation',
    metaTitle: 'Installation | Weavex Docs',
    description: 'Build and link @monojitgoswami69/weavex from GitHub source (npm/npx install once published).',
    prev: { href: '/docs/getting-started', label: 'Getting started' },
    next: { href: '/docs/configuration', label: 'Configuration' },
    render: () => (
      <>
        <p className="crumbs"><Link href="/docs">Docs</Link> / Installation</p>
        <h1>Installation</h1>
        <p>
          {SITE.npmPublished ? (
            <>The published npm package is <code>{SITE.packageName}</code> (release <code>{SITE.packageVersion}</code>) with executable entry <code>bin/weavex.js</code> exposing the <code>weavex</code> command. You can install from npm or build from the GitHub source repository.</>
          ) : (
            <>The package is <code>{SITE.packageName}</code> (release <code>{SITE.packageVersion}</code>) with executable entry <code>bin/weavex.js</code> exposing the <code>weavex</code> command. It is <strong>not yet published to npm</strong>; build and link from the GitHub source repository. npm/npx install will be available after publication.</>
          )}
        </p>

        <div className="callout pink">
          <p>Do not download standalone binaries from unofficial sites. Install only by cloning <a href={SITE.githubUrl} target="_blank" rel="noopener noreferrer">{SITE.githubUrl}</a>{SITE.npmPublished ? <> or via npm (<code>{SITE.packageName}</code>)</> : null}.</p>
        </div>

        {SITE.npmPublished ? (
          <>
            <h2>Install from npm or run with npx</h2>
            <CodeBlock
              label="npm / npx"
              code={`# Global install (exposes \`weavex\` on PATH)\nnpm install -g ${SITE.packageName}\nweavex --help\n\n# Or run without global installation (outside the Weavex repo)\nnpx ${SITE.packageName} --help`}
            />
          </>
        ) : (
          <>
            <h2>npm / npx (coming soon)</h2>
            <p>The package is not yet published to npm. Once published, you will be able to run:</p>
            <CodeBlock
              label="planned npm / npx"
              code={`# Available after npm publication\nnpm install -g ${SITE.packageName}\nweavex --help\nnpx ${SITE.packageName} --help`}
            />
          </>
        )}
        <p style={{ marginTop: '0.8rem' }}>
          The package includes prebuilt <code>explorer/dist</code> assets, Tree-sitter WASMs, TypeScript, and Pyright.
        </p>

        <h2>Clone and build from source</h2>
        <CodeBlock
          label="clone & link"
          code={`git clone ${SITE.githubUrl}.git\ncd Weavex\nnpm ci\nnpm --prefix explorer ci\nnpm run build:explorer\nnpm link`}
        />
        <ul>
          <li><code>npm ci</code> installs the root lockfile (Tree-sitter, TypeScript, Pyright).</li>
          <li><code>npm --prefix explorer ci</code> installs the Explorer Vite app lockfile.</li>
          <li><code>npm run build:explorer</code> outputs <code>explorer/dist</code>. Without it, <code>weavex serve</code> still serves the HTTP API while the browser shows a build hint.</li>
          <li><code>npm link</code> links <code>weavex</code> onto your PATH (<code>weavex.cmd</code> / <code>weavex.ps1</code> on Windows).</li>
        </ul>

        <h2>Run without linking</h2>
        <CodeBlock
          label="direct node invocation"
          code={`node bin/weavex.js --help\nnode bin/weavex.js init /path/to/repo`}
        />
        <p>
          When integration setup cannot find <code>weavex</code> on <code>PATH</code>, it records the local Node executable plus <code>bin/weavex.js</code>. Linking or installing globally keeps shared project MCP configs portable across machines.
        </p>

        <h2>Operating systems</h2>
        <ul>
          <li><strong>macOS and Linux:</strong> Standard shell hooks and symlinks work out of the box. Weavex refuses to overwrite hooks with non-shell shebangs, Git-tracked hooks, or hook-manager files.</li>
          <li><strong>Windows:</strong> Requires Node.js &gt;= 22.13.0 and Git for Windows. npm creates <code>weavex.cmd</code> and <code>weavex.ps1</code> shims. If a repository’s hooks layout is incompatible with shell hooks, run <code>weavex check --staged --strict</code> directly.</li>
        </ul>

        <h2>Confirm &amp; uninstall</h2>
        <CodeBlock
          label="verify or unlink"
          code={`weavex --help\nweavex doctor\n\n# Remove global package or npm link\nnpm uninstall -g ${SITE.packageName}`}
        />
        <p>
          Uninstalling removes the CLI binary only. Delete <code>.weavex/</code> directories in analyzed repositories yourself if you want graph snapshots removed, and run <code>weavex guard uninstall</code> to remove Weavex Git hooks cleanly.
        </p>
      </>
    ),
  },

  configuration: {
    slug: 'configuration',
    title: 'Configuration',
    metaTitle: 'Configuration | Weavex Docs',
    description: 'Analysis modes, environment variables, local files, and loopback server configuration.',
    prev: { href: '/docs/installation', label: 'Installation' },
    next: { href: '/docs/commands', label: 'Commands' },
    render: () => (
      <>
        <p className="crumbs"><Link href="/docs">Docs</Link> / Configuration</p>
        <h1>Configuration</h1>
        <p>
          Weavex requires no mandatory config file. The SQLite graph, optional <code>.weavexignore</code>, and analysis mode flags cover local usage. Coding-agent MCP configs and optional skills are managed separately through <code>weavex mcp</code>.
        </p>

        <h2>Directory positional rules</h2>
        <p>Most commands accept an optional directory and default to the current working directory. Exceptions in <code>src/cli.mjs</code>:</p>
        <ul>
          <li><code>weavex history [limit] [directory]</code>: first positional must be a non-negative integer limit.</li>
          <li><code>weavex guard &lt;install|status|uninstall&gt; [directory]</code>: directory follows the action.</li>
          <li><code>weavex diff &lt;revA&gt; &lt;revB&gt; [directory]</code>: directory follows both Git revisions.</li>
          <li><code>weavex mcp [install|list|remove|skills]</code>: directory follows the subcommand when provided; bare <code>weavex mcp [directory]</code> starts the stdio MCP server.</li>
          <li><code>weavex impact</code> always operates on the current working directory.</li>
        </ul>

        <h2>Local files</h2>
        <ul>
          <li><code>.weavex/project.weavex</code>: unencrypted SQLite database with WAL mode.</li>
          <li><code>.weavexignore</code>: optional ignore patterns read from the repository root during intake.</li>
          <li>Git hooks under the resolved hooks directory after <code>weavex guard install</code>.</li>
          <li>Agent MCP and <code>SKILL.md</code> files only after explicit setup commands.</li>
        </ul>

        <h2 id="modes">Analysis modes</h2>
        <p>
          Precedence is <code>--analysis</code>, then <code>WEAVEX_ANALYSIS_MODE</code>, then <code>auto</code>. Accepted values: <code>auto</code>, <code>structural</code>, and <code>full</code>.
        </p>
        <div className="table-scroll">
          <table className="docs-table">
            <thead>
              <tr><th>Mode</th><th>Behavior</th></tr>
            </thead>
            <tbody>
              <tr><td><code>auto</code></td><td>Tree-sitter structural analysis plus TypeScript and Python semantic upgrades reported available by <code>weavex doctor</code>.</td></tr>
              <tr><td><code>structural</code></td><td>Tree-sitter WASM only. Skips TypeScript program creation and Python/Pyright processes.</td></tr>
              <tr><td><code>full</code></td><td>Attempts all supplementary semantic engines and surfaces availability diagnostics cleanly without inventing results.</td></tr>
            </tbody>
          </table>
        </div>
        <p>
          &ldquo;Semantic&rdquo; refers to compiler/AST passes, never background LLM enrichment. Commands accepting <code>--analysis</code>: <code>init</code>, <code>sync</code>, <code>watch</code>, <code>check</code>, and <code>serve</code>.
        </p>

        <h2>Environment variables</h2>
        <div className="table-scroll">
          <table className="docs-table">
            <thead>
              <tr><th>Variable</th><th>Effect</th></tr>
            </thead>
            <tbody>
              <tr><td><code>WEAVEX_ANALYSIS_MODE</code></td><td>Default analysis mode (<code>auto</code>, <code>structural</code>, or <code>full</code>); overridden by <code>--analysis</code>.</td></tr>
              <tr><td><code>WEAVEX_PYTHON_BIN</code></td><td>Explicit Python 3.8+ executable path; otherwise probes <code>python3</code> then <code>python</code>.</td></tr>
              <tr><td><code>WEAVEX_DISABLE_PYRIGHT</code></td><td>Set to <code>1</code> to skip bundled Pyright probing.</td></tr>
              <tr><td><code>WEAVEX_GUARD_RUNNING</code></td><td>Internal guard recursion marker set by generated Git hooks.</td></tr>
            </tbody>
          </table>
        </div>

        <h2 id="serve">Explorer loopback address</h2>
        <p>
          <code>weavex serve</code> binds strictly to <code>127.0.0.1</code>. Use <code>--port N</code> (0 to 65535) or omit for ephemeral port <code>0</code>. Pass <code>--no-open</code> to skip opening a browser. There is no public-bind flag.
        </p>
      </>
    ),
  },

  commands: {
    slug: 'commands',
    title: 'Commands',
    metaTitle: 'Commands | Weavex Docs',
    description: 'Complete CLI command reference verified against src/cli.mjs.',
    prev: { href: '/docs/configuration', label: 'Configuration' },
    next: { href: '/docs/architecture', label: 'Architecture' },
    render: () => (
      <>
        <p className="crumbs"><Link href="/docs">Docs</Link> / Commands</p>
        <h1>Command reference</h1>
        <p>
          Verified against <code>node bin/weavex.js --help</code> and <code>src/cli.mjs</code>. There is no <code>weavex analyze</code> command; use <code>init</code> and <code>sync</code>. Invalid options print <code>weavex: ...</code> and exit <code>1</code>, except <code>check</code>, which exits <code>2</code> on usage or analysis errors.
        </p>
        <p>
          Value flags: <code>--revision</code>, <code>--depth</code>, <code>--edges</code>, <code>--port</code>, <code>--analysis</code>, <code>--base</code>, <code>--target</code>, <code>--client</code>, and <code>--scope</code>.
        </p>

        {[
          {
            id: 'init',
            name: 'weavex init',
            syn: 'weavex init [directory] [--analysis auto|structural|full]',
            body: (
              <p>Creates <code>.weavex/project.weavex</code>, indexes the working tree, and prints <code>Initialized Weavex in &lt;path&gt;</code>. Never modifies repository source files.</p>
            ),
          },
          {
            id: 'status',
            name: 'weavex status',
            syn: 'weavex status [directory]',
            body: (
              <p>Read-only summary. Exits <code>1</code> if uninitialized; otherwise prints saved revisions, 7-char Git HEAD, node/edge counts, unresolved count, service names, last sync timestamp, freshness, Git guard state, and active engines (with node types and detailed diagnostics under <code>--verbose</code>).</p>
            ),
          },
          {
            id: 'doctor',
            name: 'weavex doctor',
            syn: 'weavex doctor [directory]',
            body: (
              <p>Read-only runtime probe reporting Tree-sitter WASM, bundled TypeScript Compiler API, Python 3.8+, Pyright availability, and <code>weavex mcp</code> readiness.</p>
            ),
          },
          {
            id: 'sync',
            name: 'weavex sync',
            syn: 'weavex sync [directory] [--analysis auto|structural|full]',
            body: (
              <p>Rebuilds the working-tree graph in an initialized database and prints <code>Indexed N nodes and M edges in &lt;path&gt;</code>.</p>
            ),
          },
          {
            id: 'watch',
            name: 'weavex watch',
            syn: 'weavex watch [directory] [--analysis auto|structural|full]',
            body: (
              <p>Continuously watches the repository and updates the graph on change until <code>SIGINT</code> or <code>SIGTERM</code>.</p>
            ),
          },
          {
            id: 'history',
            name: 'weavex history',
            syn: 'weavex history [limit] [directory]',
            body: (
              <p>Records and prints full Git commit SHAs newest-first. Default limit is <code>20</code> (must be a non-negative integer; <code>0</code> allowed).</p>
            ),
          },
          {
            id: 'impact',
            name: 'weavex impact',
            syn: 'weavex impact <symbol> [--revision SHA] [--depth N] [--edges a,b] [--tests] [--scope all|production] [--json]',
            body: (
              <p>Traces reverse/forward impact paths from <code>&lt;symbol&gt;</code> in the current working directory’s saved graph (default revision <code>WORKTREE</code>). <code>--scope production</code> excludes test, fixture, mock, and script files.</p>
            ),
          },
          {
            id: 'check',
            name: 'weavex check',
            syn: 'weavex check [directory] [--staged] [--incoming] [--pre-push] [--explain] [--json] [--strict] [--base REV] [--target REV] [--analysis auto|structural|full]',
            body: (
              <ul>
                <li>Compares <code>HEAD -&gt; WORKTREE</code> by default, or <code>--staged</code> (<code>HEAD -&gt; INDEX</code>), <code>--incoming</code>, <code>--pre-push</code>, or explicit <code>--base</code> / <code>--target</code>.</li>
                <li><code>--explain</code> adds consumer locations and remediation steps; <code>--json</code> emits v1 JSON report.</li>
                <li><code>--strict</code> exits <code>1</code> when CRITICAL or HIGH breaking findings exist, or when <code>--pre-push</code> analysis is incomplete (missing remote baseline); advisory mode exits <code>0</code>.</li>
              </ul>
            ),
          },
          {
            id: 'guard',
            name: 'weavex guard',
            syn: 'weavex guard <install|status|uninstall> [directory] [--strict] [--pre-push] [--json]',
            body: (
              <p>Installs, inspects, or cleanly uninstalls pre-commit (and optional <code>--pre-push</code>) Git hook wrappers while composing with existing shell hooks. Refuses global <code>core.hooksPath</code>, tracked hooks, hook managers, and non-shell shebangs.</p>
            ),
          },
          {
            id: 'test',
            name: 'weavex test',
            syn: 'weavex test [directory] [--affected] [--staged] [--json] [--base REV] [--target REV]',
            body: (
              <p>Lists statically linked test files and runnable commands for the selected diff without executing tests. (<code>--affected</code> is accepted in synopsis; every <code>weavex test</code> invocation reports affected tests.)</p>
            ),
          },
          {
            id: 'diff',
            name: 'weavex diff',
            syn: 'weavex diff <revA> <revB> [directory] [--explain] [--json]',
            body: (
              <p>Produces the change-intelligence report between two required Git revisions (no <code>--strict</code> exit behavior).</p>
            ),
          },
          {
            id: 'serve',
            name: 'weavex serve',
            syn: 'weavex serve [directory] [--port N] [--no-open] [--analysis auto|structural|full]',
            body: (
              <p>Starts the loopback-only HTTP + SSE Explorer server on <code>127.0.0.1</code> (default port <code>0</code>) until <code>SIGINT</code>/<code>SIGTERM</code>. Requires prior <code>weavex init</code>.</p>
            ),
          },
          {
            id: 'mcp',
            name: 'weavex mcp',
            syn: 'weavex mcp [directory]',
            body: (
              <p>Starts the newline-delimited JSON-RPC 2.0 stdio MCP server for one repository. Works before <code>weavex init</code> with zero automatic indexing on connect.</p>
            ),
          },
          {
            id: 'mcp-install',
            name: 'weavex mcp install / list / remove',
            syn: 'weavex mcp <install|list|remove> [directory] [--agent <name>] [--scope global|project|all] [--skills yes|no] [--dry-run] [--yes] [--json]',
            body: (
              <p>Interactive setup wizard (<code>install</code>), detection overview (<code>list</code>), or safe entry removal (<code>remove</code>) for <code>codex</code>, <code>claude-code</code>, <code>opencode</code>, <code>cursor</code>, <code>antigravity</code>, and <code>copilot</code> with <code>.bak</code> backups, startup checks, and explicit confirmation.</p>
            ),
          },
          {
            id: 'mcp-skills',
            name: 'weavex mcp skills',
            syn: 'weavex mcp skills [list|print|install|remove] [directory] [--agent <name>] [--scope global|project|all] [--dry-run] [--yes] [--generic] [--json]',
            body: (
              <p>Lists, prints (including portable <code>--generic</code> Markdown), installs, or removes Weavex-marked <code>SKILL.md</code> workflow files.</p>
            ),
          },
        ].map((cmd) => (
          <section key={cmd.id} id={cmd.id} className="cmd-card">
            <h2>{cmd.name}</h2>
            <pre className="cmd-synopsis"><code>{cmd.syn}</code></pre>
            {cmd.body}
          </section>
        ))}
      </>
    ),
  },

  architecture: {
    slug: 'architecture',
    title: 'Architecture',
    metaTitle: 'Architecture | Weavex Docs',
    description: 'Indexing pipeline, schema node groups, edge direction, change intelligence, Git guards, and Explorer.',
    prev: { href: '/docs/commands', label: 'Commands' },
    next: { href: '/docs/mcp-integrations', label: 'MCP & integrations' },
    render: () => (
      <>
        <p className="crumbs"><Link href="/docs">Docs</Link> / Architecture</p>
        <h1>Architecture and the graph</h1>
        <p>
          Weavex turns a Git working tree into a versioned SQLite graph consumed by the CLI, the loopback Explorer, and the stdio MCP server. Semantic passes rely on compiler and AST engines, not language models.
        </p>

        <h2>Indexing pipeline</h2>
        <ol>
          <li><strong>Intake:</strong> Lists Git-eligible files, skips secrets and lockfiles, and applies <code>.weavexignore</code>.</li>
          <li><strong>Application discovery:</strong> Groups manifests and entry points into root and nested services, workers, CLIs, and libraries.</li>
          <li><strong>Tree-sitter parse:</strong> Parses JS, TS, JSX, TSX, and Python into structural declarations and imports.</li>
          <li><strong>Semantic upgrades:</strong> In <code>auto</code>/<code>full</code>, runs bundled TypeScript Compiler API and available Python AST / symtable / Pyright resolution.</li>
          <li><strong>Domain detectors:</strong> Emits routes, middleware, HTTP calls, databases, Redis/Mongo/Qdrant storage, async queues, tests, and infra edges.</li>
          <li><strong>Validation &amp; storage:</strong> Persists snapshots atomically in <code>.weavex/project.weavex</code> while preserving unresolved references instead of guessing.</li>
          <li><strong>Incremental sync:</strong> <code>weavex sync</code> and <code>weavex watch</code> update snapshots and fingerprints.</li>
        </ol>

        <h2>Node groups (<code>src/schema.mjs</code>)</h2>
        <ul>
          <li><strong>Structure:</strong> repository, workspace, application, service, file, entry point, package.</li>
          <li><strong>Language:</strong> function, class, method, interface, type alias, enum, decorator, validation schema.</li>
          <li><strong>Frontend:</strong> component, page, layout, hook, provider, store, server action, API client.</li>
          <li><strong>Backend:</strong> route, endpoint, router, controller, middleware, proxy, guard, external API, webhook, GraphQL operation.</li>
          <li><strong>Data:</strong> database, table, collection, model, column, migration, cache, storage bucket.</li>
          <li><strong>Async &amp; infra:</strong> queue, job, worker, event, topic, env var name, container, deployment, CI pipeline.</li>
          <li><strong>Tests &amp; history:</strong> test suite, test case, fixture, mock, commit, change set.</li>
        </ul>

        <h2>Edge propagation</h2>
        <p>
          Dependency edges (<code>calls</code>, <code>imports</code>, <code>reads_from</code>, <code>fetches</code>, <code>requests</code>) propagate in reverse from target to consumer; action edges (<code>protects</code>, <code>intercepts</code>, <code>migrates</code>) propagate forward. Containment edges (<code>contains</code>, <code>belongs_to</code>) never explode blast radius across unrelated siblings.
        </p>

        <h2 id="guards">Git guards</h2>
        <p>
          <code>weavex guard install</code> adds a shell wrapper running <code>WEAVEX_GUARD_RUNNING=1 weavex check --staged</code> (with <code>--strict</code> when requested, plus optional <code>--pre-push</code>). Existing shell hooks are preserved and composed; uninstall restores the original hook.
        </p>

        <h2 id="explorer">Explorer UI</h2>
        <p>
          <code>weavex serve</code> serves the prebuilt Vite + WebGL2 Explorer on <code>127.0.0.1</code> with symbol search, service filters, Live Impact &amp; Live Changes over SSE, and Time Machine revision scrubbing.
        </p>
      </>
    ),
  },

  'mcp-integrations': {
    slug: 'mcp-integrations',
    title: 'MCP & integrations',
    metaTitle: 'MCP & integrations | Weavex Docs',
    description: 'Stdio MCP tools, pre-init behavior, and safe client configuration setup.',
    prev: { href: '/docs/architecture', label: 'Architecture' },
    next: { href: '/docs/skills', label: 'Skills' },
    render: () => (
      <>
        <p className="crumbs"><Link href="/docs">Docs</Link> / MCP &amp; integrations</p>
        <h1>MCP and coding-agent integrations</h1>
        <ul>
          <li><code>weavex mcp</code> runs the stdio JSON-RPC 2.0 server (never edits config files).</li>
          <li><code>weavex mcp install</code> runs the interactive setup wizard (or non-interactive setup with <code>--agent</code>, <code>--scope</code>, <code>--skills</code>, and <code>--yes</code>) and writes configs only after preview and confirmation.</li>
          <li><code>weavex mcp skills</code> manages optional <code>SKILL.md</code> guidance separately (see <Link href="/docs/skills">Skills</Link>).</li>
        </ul>

        <h2>Pre-init behavior</h2>
        <p>
          <code>weavex mcp</code> starts safely in an empty or uninitialized directory without indexing or calling an LLM on connect. <code>get_weavex_status</code>, <code>initialize_weavex</code>, and <code>analyze_repository</code> manage setup explicitly while read-only query tools require an indexed snapshot. All tools are scoped strictly to the target repository and never execute arbitrary shell commands.
        </p>

        <h2>14 MCP tools (<code>2024-11-05</code>)</h2>
        <div className="table-scroll">
          <table className="docs-table">
            <thead>
              <tr><th>Tool</th><th>Arguments</th><th>Purpose</th></tr>
            </thead>
            <tbody>
              <tr><td><code>get_weavex_status</code></td><td>none</td><td>Initialization, graph presence, and status without indexing.</td></tr>
              <tr><td><code>initialize_weavex</code></td><td>none</td><td>Creates <code>.weavex/project.weavex</code> without analyzing.</td></tr>
              <tr><td><code>analyze_repository</code></td><td><code>mode</code>, <code>force</code></td><td>Runs local parsers and saves the working-tree snapshot.</td></tr>
              <tr><td><code>search_symbols</code></td><td><code>query</code>, optional <code>type</code>, <code>limit</code></td><td>Substring search over names, ids, paths, and routes (cap 25).</td></tr>
              <tr><td><code>get_node</code></td><td><code>id</code>, optional <code>revision</code></td><td>Returns node details and neighborhood counts.</td></tr>
              <tr><td><code>get_dependencies</code></td><td><code>id</code>, optional <code>label</code>, <code>limit</code></td><td>Outgoing edges.</td></tr>
              <tr><td><code>get_dependents</code></td><td><code>id</code>, optional <code>label</code>, <code>limit</code></td><td>Incoming consumers.</td></tr>
              <tr><td><code>get_blast_radius</code></td><td><code>symbol</code>, optional <code>depth</code>, <code>scope</code>, <code>tests</code></td><td>Downstream impact paths.</td></tr>
              <tr><td><code>get_worktree_changes</code></td><td>optional <code>staged</code>, <code>incoming</code>, <code>base</code>, <code>target</code></td><td>Change-intelligence report.</td></tr>
              <tr><td><code>get_breaking_changes</code></td><td>optional <code>staged</code>, <code>incoming</code>, <code>base</code>, <code>target</code></td><td>CRITICAL, HIGH, and MEDIUM findings.</td></tr>
              <tr><td><code>get_affected_tests</code></td><td>optional <code>staged</code></td><td>Statically linked test files and suggested commands.</td></tr>
              <tr><td><code>compare_revisions</code></td><td><code>from</code>, <code>to</code></td><td>Compare two saved or Git revisions.</td></tr>
              <tr><td><code>get_service_map</code></td><td>none</td><td>Applications, services, workers, and cross-service edges.</td></tr>
              <tr><td><code>trace_request</code></td><td><code>routeOrSymbol</code></td><td>Callers, route handlers, and downstream services or storage nodes.</td></tr>
            </tbody>
          </table>
        </div>

        <h2>Supported MCP clients</h2>
        <div className="table-scroll">
          <table className="docs-table">
            <thead>
              <tr><th>Client</th><th>Format</th><th>User config</th><th>Project config</th></tr>
            </thead>
            <tbody>
              <tr><td><code>codex</code></td><td>TOML <code>[mcp_servers.weavex]</code></td><td><code>$CODEX_HOME/config.toml</code> or <code>~/.codex/config.toml</code></td><td><code>.codex/config.toml</code></td></tr>
              <tr><td><code>claude-code</code></td><td>JSON <code>mcpServers</code></td><td><code>$CLAUDE_CONFIG_DIR/.claude.json</code> or <code>~/.claude.json</code></td><td><code>.mcp.json</code></td></tr>
              <tr><td><code>opencode</code></td><td>JSON/JSONC <code>mcp.weavex</code></td><td><code>$XDG_CONFIG_HOME/opencode/opencode.json</code> or <code>~/.config/opencode/opencode.json</code></td><td><code>opencode.json</code> / <code>.jsonc</code></td></tr>
              <tr><td><code>cursor</code></td><td>JSON/JSONC <code>mcpServers</code></td><td><code>~/.cursor/mcp.json</code></td><td><code>.cursor/mcp.json</code></td></tr>
              <tr><td><code>antigravity</code></td><td>JSON <code>mcpServers</code></td><td><code>~/.gemini/config/mcp_config.json</code></td><td>Unsupported (use user scope)</td></tr>
              <tr><td><code>copilot</code></td><td>JSON <code>mcpServers</code> / <code>servers</code></td><td><code>$COPILOT_HOME/mcp-config.json</code> or <code>~/.copilot/mcp-config.json</code></td><td><code>.vscode/mcp.json</code></td></tr>
            </tbody>
          </table>
        </div>

        <CodeBlock
          label="mcp setup examples"
          code={`weavex mcp list\nweavex mcp install\nweavex mcp install --agent claude-code --scope project --skills no --dry-run\nweavex mcp install --agent codex --scope global --skills yes --yes\nweavex mcp remove --agent cursor --scope all`}
        />
      </>
    ),
  },

  skills: {
    slug: 'skills',
    title: 'Skills',
    metaTitle: 'Skills | Weavex Docs',
    description: 'Install, print, or remove Weavex SKILL.md workflow files across supported coding agents.',
    prev: { href: '/docs/mcp-integrations', label: 'MCP & integrations' },
    next: { href: '/docs/privacy', label: 'Privacy & limits' },
    render: () => (
      <>
        <p className="crumbs"><Link href="/docs">Docs</Link> / Skills</p>
        <h1>Skills</h1>
        <p>
          A skill is a Markdown instruction file (<code>SKILL.md</code>) teaching an agent when to call Weavex’s MCP tools and how to interpret results. Skills do not start the MCP server themselves. Weavex tags managed files with an HTML marker comment so <code>remove</code> never deletes hand-written skills.
        </p>

        <CodeBlock
          label="mcp skills commands"
          code={`weavex mcp skills list\nweavex mcp skills print\nweavex mcp skills print --generic\nweavex mcp skills install --agent codex --scope project\nweavex mcp skills remove --agent codex --scope all`}
        />

        <h2>Skill paths per client</h2>
        <div className="table-scroll">
          <table className="docs-table">
            <thead>
              <tr><th>Client</th><th>Project path</th><th>User path</th></tr>
            </thead>
            <tbody>
              <tr><td><code>codex</code></td><td><code>.agents/skills/weavex/SKILL.md</code></td><td><code>~/.agents/skills/weavex/SKILL.md</code></td></tr>
              <tr><td><code>claude-code</code></td><td><code>.claude/skills/weavex/SKILL.md</code></td><td><code>$CLAUDE_CONFIG_DIR/skills/weavex/SKILL.md</code> or <code>~/.claude/skills/weavex/SKILL.md</code></td></tr>
              <tr><td><code>opencode</code></td><td><code>.opencode/skills/weavex/SKILL.md</code></td><td><code>$XDG_CONFIG_HOME/opencode/skills/weavex/SKILL.md</code></td></tr>
              <tr><td><code>cursor</code></td><td><code>.cursor/skills/weavex/SKILL.md</code></td><td><code>~/.cursor/skills/weavex/SKILL.md</code></td></tr>
              <tr><td><code>antigravity</code></td><td><code>.agents/skills/weavex/SKILL.md</code></td><td><code>~/.gemini/config/skills/weavex/SKILL.md</code></td></tr>
              <tr><td><code>copilot</code></td><td><code>.github/skills/weavex/SKILL.md</code></td><td><code>$COPILOT_HOME/skills/weavex/SKILL.md</code> or <code>~/.copilot/skills/weavex/SKILL.md</code></td></tr>
            </tbody>
          </table>
        </div>
        <p>
          Use <code>weavex mcp skills print --generic</code> when you want a portable snippet to paste directly into <code>AGENTS.md</code> or <code>CLAUDE.md</code>.
        </p>
      </>
    ),
  },

  privacy: {
    slug: 'privacy',
    title: 'Privacy & limits',
    metaTitle: 'Privacy & limits | Weavex Docs',
    description: 'Local-first storage, secret intake exclusion, sanitization, MCP boundaries, and static analysis limits.',
    prev: { href: '/docs/skills', label: 'Skills' },
    next: { href: '/docs/troubleshooting', label: 'Troubleshooting' },
    render: () => (
      <>
        <p className="crumbs"><Link href="/docs">Docs</Link> / Privacy &amp; limits</p>
        <h1>Privacy and limitations</h1>
        <p>
          Graph indexing, contract checking, and Explorer serving run locally on your machine with no LLM calls. Connected coding agents use their own chat interface with Weavex&rsquo;s MCP server under the client&rsquo;s policy.
        </p>

        <h2>What stays local</h2>
        <ul>
          <li>Tree-sitter, TypeScript Compiler API, Python AST/symtable, and Pyright passes.</li>
          <li>The unencrypted SQLite database at <code>.weavex/project.weavex</code> (ignored via <code>.weavex/.gitignore</code>).</li>
          <li>Git guard execution and CLI impact/diff commands.</li>
          <li>The Explorer server on <code>127.0.0.1</code> only.</li>
        </ul>

        <h2>Secret exclusion &amp; sanitization</h2>
        <p>
          Intake excludes <code>.env</code> and <code>.env*</code> files (scanning only <code>.env.example</code> / <code>.env.sample</code> / <code>.env.template</code> for uppercase variable names), private keys, certificates, keystores, and credential files like <code>.npmrc</code>. Sanitization strips URL userinfo, fragments, query parameter values, Bearer/Basic headers, and connection-string passwords across snapshots, HTTP APIs, and MCP outputs.
        </p>

        <h2>MCP server boundaries</h2>
        <ul>
          <li><strong>MCP tools:</strong> Exposes structured JSON graph results for one repository to your connected coding agent so it can answer questions inside its own chat UI.</li>
          <li><strong>Read-only &amp; scoped:</strong> Never executes arbitrary shell commands or modifies repository source files.</li>
        </ul>

        <h2>Static analysis boundaries</h2>
        <ul>
          <li>Unresolved dynamic calls, reflection, and runtime-constructed URLs stay listed in <code>unresolved</code> rather than guessed.</li>
          <li>Same-file Express/Next response helpers are traced up to depth 3; imported helpers, computed calls, and dynamic spreads remain marked dynamic.</li>
          <li><code>weavex test</code> surfaces candidate test files without running your suite or claiming full behavioral coverage.</li>
          <li><code>weavex check --strict</code> blocks CRITICAL and HIGH findings only. It complements rather than replaces tests and code review.</li>
        </ul>
      </>
    ),
  },

  troubleshooting: {
    slug: 'troubleshooting',
    title: 'Troubleshooting',
    metaTitle: 'Troubleshooting | Weavex Docs',
    description: 'Resolve PATH issues, missing Git, stale snapshots, Python/Pyright probes, MCP reloads, and hook refusals.',
    prev: { href: '/docs/privacy', label: 'Privacy & limits' },
    next: { href: '/docs', label: 'Docs overview' },
    render: () => (
      <>
        <p className="crumbs"><Link href="/docs">Docs</Link> / Troubleshooting</p>
        <h1>Troubleshooting</h1>

        <h2><code>weavex</code> command not found</h2>
        <p>
          Open a new shell after <code>npm install -g {SITE.packageName}</code> or <code>npm link</code>. Verify <code>npm prefix -g</code> and confirm <code>$(npm prefix -g)/bin</code> (macOS/Linux) or <code>npm prefix -g</code> (Windows) is on <code>PATH</code>. To run directly from a source clone without <code>PATH</code>, use <code>node bin/weavex.js --help</code>.
        </p>

        <h2>Git is missing or not a repository</h2>
        <p>
          Confirm <code>git --version</code> succeeds in the same shell. History, diffs, guards, and HEAD comparisons require an initialized Git repository.
        </p>

        <h2>Not initialized or stale graph</h2>
        <CodeBlock label="refresh check" code={`weavex status\nweavex sync\nweavex doctor`} />
        <p style={{ marginTop: '0.75rem' }}>
          <code>weavex status</code> exits <code>1</code> until <code>weavex init</code> runs. If freshness reports <code>pending changes detected</code>, run <code>weavex sync</code>. If <code>weavex serve</code> shows an Explorer build hint, run <code>npm run build:explorer</code> inside the Weavex checkout.
        </p>

        <h2>Python or Pyright looks inactive</h2>
        <p>
          Run <code>weavex doctor</code>. Structural Tree-sitter mode works without Python. To enable semantic Python upgrades, install Python 3.8+ as <code>python3</code> or set <code>WEAVEX_PYTHON_BIN</code>, ensure <code>WEAVEX_DISABLE_PYRIGHT</code> is unset, and run <code>weavex sync --analysis auto</code>.
        </p>

        <h2>MCP client still uses an older config</h2>
        <p>
          Restart or reload your coding agent after running <code>weavex mcp install</code>. If setup refused an edit due to malformed JSON/TOML, fix the syntax error in that client file and preview again with <code>--dry-run</code>.
        </p>

        <h2>Guard refuses install or blocks a commit</h2>
        <CodeBlock label="inspect guard" code={`weavex guard status\nweavex check --staged --explain\nweavex guard uninstall`} />
        <p style={{ marginTop: '0.75rem' }}>
          Refusal messages name the exact blocker (global <code>core.hooksPath</code>, tracked hook file, hook manager, or non-shell shebang); run <code>weavex check --staged --strict</code> directly in those repositories.
        </p>
      </>
    ),
  },
};
