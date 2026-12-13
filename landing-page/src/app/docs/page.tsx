import type { Metadata } from 'next';
import Link from 'next/link';
import { SITE } from '@/data/site';

export const metadata: Metadata = {
  title: 'Docs | Weavex',
  description: 'Weavex documentation covering setup, installation, configuration, CLI commands, architecture, MCP integrations, skills, privacy, and troubleshooting.',
};

export default function DocsOverviewPage() {
  return (
    <>
      <p className="crumbs">Docs</p>
      <h1>Weavex documentation</h1>
      <p>
        Weavex is a local-first code intelligence CLI. It builds a structural repository graph in <code>.weavex/project.weavex</code>, then helps you inspect services, trace blast radius, catch API contract changes, and find affected tests. Coding agents can query the same graph over stdio MCP if you choose to connect them.
      </p>

      <div className="callout yellow">
        <p>
          <strong>Verified against the CLI in this repository.</strong> These docs match the command handlers in <code>src/cli.mjs</code> for package <code>{SITE.packageName}</code> (not yet published to npm).
        </p>
      </div>

      <h2>Read in order</h2>
      <ol>
        <li><Link href="/docs/getting-started">Getting started</Link>: requirements, quick setup, and first commands.</li>
        <li><Link href="/docs/installation">Installation</Link>: building from source (npm/npx once published), OS notes, and uninstall.</li>
        <li><Link href="/docs/configuration">Configuration</Link>: analysis modes, environment variables, and loopback Explorer settings.</li>
        <li><Link href="/docs/commands">Commands</Link>: full CLI command reference and exit codes.</li>
        <li><Link href="/docs/architecture">Architecture</Link>: indexing pipeline, schema nodes, edge direction, Git guards, and Explorer.</li>
        <li><Link href="/docs/mcp-integrations">MCP &amp; integrations</Link> and <Link href="/docs/skills">Skills</Link>: optional coding-agent setup.</li>
        <li><Link href="/docs/privacy">Privacy &amp; limits</Link> and <Link href="/docs/troubleshooting">Troubleshooting</Link>.</li>
      </ol>

      <h2>What Weavex does</h2>
      <ul>
        <li>Maps services, nested apps, functions, routes, schemas, queues, and infra resources locally.</li>
        <li>Traces which frontend, worker, or API consumers a structural or contract edit can reach.</li>
        <li>Lists statically linked tests and runnable commands without executing your test suite automatically.</li>
        <li>Optionally blocks critical or high breaking findings through strict Git pre-commit and pre-push hooks.</li>
        <li>Stores and diffs repository graph snapshots across Git history.</li>
        <li>Answers graph questions via local search by default, or sends explicit queries to an OpenAI-compatible endpoint you configure.</li>
      </ul>

      <h2>What Weavex avoids</h2>
      <ul>
        <li>It never runs background LLM enrichment across your codebase.</li>
        <li>It never requires an API key to index a repository or check changes.</li>
        <li>It never writes to coding-agent configs silently during install.</li>
        <li>It does not invent edges for dynamic runtime dispatch; unresolved references stay explicit.</li>
      </ul>

      <div className="docs-pager">
        <span />
        <Link href="/docs/getting-started" className="btn btn-cyan">
          Getting started →
        </Link>
      </div>
    </>
  );
}
