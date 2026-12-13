import type { Metadata } from 'next';
import Link from 'next/link';
import { SITE } from '@/data/site';

export const metadata: Metadata = {
  title: 'Docs — Weavex',
  description: 'Weavex documentation: setup, installation, configuration, commands, architecture, MCP integrations, skills, privacy, and troubleshooting.',
};

export default function DocsOverviewPage() {
  return (
    <>
      <p className="crumbs">Docs</p>
      <h1>Weavex documentation</h1>
      <p>
        Weavex is a local-first code intelligence CLI. It builds a structural repository graph in <code>.weavex/project.weavex</code>, then helps you inspect services, trace blast radius, verify API contract changes, and surface affected tests. Coding agents can query the same graph over stdio MCP if you choose to connect them.
      </p>

      <div className="callout yellow">
        <p>
          <strong>Verified package &amp; source docs.</strong> This documentation matches the CLI handlers in <code>src/cli.mjs</code> and the published npm package <code>{SITE.packageName}@{SITE.packageVersion}</code>.
        </p>
      </div>

      <h2>Read in order</h2>
      <ol>
        <li><Link href="/docs/getting-started">Getting started</Link> — requirements, fastest setup, and first commands.</li>
        <li><Link href="/docs/installation">Installation</Link> — npm/npx install, source build, OS notes, and uninstall.</li>
        <li><Link href="/docs/configuration">Configuration</Link> — analysis modes, environment variables, and loopback Explorer settings.</li>
        <li><Link href="/docs/commands">Commands</Link> — complete CLI command reference and exit codes.</li>
        <li><Link href="/docs/architecture">Architecture</Link> — indexing pipeline, schema nodes, edge direction, Git guards, and Explorer.</li>
        <li><Link href="/docs/mcp-integrations">MCP &amp; integrations</Link> and <Link href="/docs/skills">Skills</Link> — optional coding-agent setup.</li>
        <li><Link href="/docs/privacy">Privacy &amp; limits</Link> and <Link href="/docs/troubleshooting">Troubleshooting</Link>.</li>
      </ol>

      <h2>What Weavex is for</h2>
      <ul>
        <li>Map services, nested applications, functions, routes, schemas, queues, and infra resources locally.</li>
        <li>Trace which frontend, worker, or API consumers a structural or contract change can reach.</li>
        <li>Suggest statically linked tests and runnable commands without executing your suite automatically.</li>
        <li>Optionally enforce strict or advisory Git pre-commit and pre-push guards.</li>
        <li>Save and compare repository graph revisions over Git history.</li>
        <li>Answer graph questions locally by default, or route explicit queries to a configured OpenAI-compatible endpoint.</li>
      </ul>

      <h2>What Weavex does not do</h2>
      <ul>
        <li>It never runs background LLM enrichment over every node in your codebase.</li>
        <li>It never requires an API key to index or check changes.</li>
        <li>It never modifies coding-agent configurations automatically on install.</li>
        <li>It does not fabricate edges for dynamic runtime dispatch—unresolved references stay explicit.</li>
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
