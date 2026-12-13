import React from 'react';

const FEATURES = [
  {
    span: 'col-8',
    strip: 'strip-cyan',
    label: '01 · Local Graph Store',
    badge: 'SQLITE · .weavex/',
    title: 'Local structural repository graph',
    body: (
      <>
        Analysis and the SQLite graph live inside <code>.weavex/project.weavex</code>. Building the graph needs zero API keys, zero background LLM enrichment, and zero external model servers.
      </>
    ),
  },
  {
    span: 'col-4',
    strip: 'strip-green',
    label: '02 · Tree-sitter First',
    badge: 'WASM',
    title: 'Works even without Python',
    body: (
      <>
        JavaScript, TypeScript, JSX, TSX, and Python receive structural parsing through Tree-sitter WASM out of the box.
      </>
    ),
  },
  {
    span: 'col-4',
    strip: 'strip-yellow',
    label: '03 · Semantic Upgrades',
    badge: 'auto | structural | full',
    title: 'Optional compiler assistance',
    body: (
      <>
        <code>auto</code> layers bundled TypeScript Compiler API and available Python AST / Pyright passes on top of Tree-sitter without inventing results when engines are absent.
      </>
    ),
  },
  {
    span: 'col-4',
    strip: 'strip-purple',
    label: '04 · Polyglot Detectors',
    badge: 'SERVICES & DATA',
    title: 'Applications, routes, and storage',
    body: (
      <>
        Discovers root and nested services, Express / Next.js / NestJS / FastAPI / Flask / Django routes, HTTP callers, Prisma / Drizzle / SQL / MongoDB / Redis / Qdrant, and CI/infra manifests.
      </>
    ),
  },
  {
    span: 'col-4',
    strip: 'strip-pink',
    label: '05 · Contract Checks',
    badge: 'CHECK & IMPACT',
    title: 'Blast radius & breaking fields',
    body: (
      <>
        Traces removed response fields, required parameter changes, and removed exports to surviving frontend and cross-service consumers.
      </>
    ),
  },
  {
    span: 'col-6',
    strip: 'strip-orange',
    label: '06 · Git Guards & History',
    badge: 'PRE-COMMIT & PRE-PUSH',
    title: 'Commit guards and revision diffs',
    body: (
      <>
        Install advisory or strict Git hooks that compose with existing shell hooks, and walk commit snapshots with <code>weavex history</code> and <code>weavex diff</code>.
      </>
    ),
  },
  {
    span: 'col-6',
    strip: 'strip-cyan',
    label: '07 · Prebuilt Explorer',
    badge: '127.0.0.1',
    title: 'WebGL Explorer with Live Change Radar',
    body: (
      <>
        <code>weavex serve</code> streams live SSE updates over loopback so you can search symbols, isolate services, and scrub graph history visually.
      </>
    ),
  },
  {
    span: 'col-12',
    strip: 'strip-green',
    label: '08 · Coding Agents & On-Demand Chat',
    badge: 'MCP · SKILLS · LOCAL SEARCH',
    title: 'Pre-init stdio MCP + deterministic local Q&A',
    body: (
      <>
        <code>weavex mcp</code> starts cleanly in an empty repo without analyzing on connect and exposes 14 repository-scoped tools. <code>weavex ask</code> and <code>weavex chat</code> answer via deterministic local graph search unless you explicitly set <code>WEAVEX_AI_URL</code> and <code>WEAVEX_AI_MODEL</code>.
      </>
    ),
  },
] as const;

export function FeatureBento() {
  return (
    <div className="bento-grid">
      {FEATURES.map((item) => (
        <article key={item.label} className={`bento-card ${item.span}`}>
          <div className={`card-strip ${item.strip}`}>
            <span>{item.label}</span>
            <span className="pill-tag">{item.badge}</span>
          </div>
          <div className="bento-body">
            <h3>{item.title}</h3>
            <p>{item.body}</p>
          </div>
        </article>
      ))}
    </div>
  );
}
