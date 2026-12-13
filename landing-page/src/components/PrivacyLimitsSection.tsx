import React from 'react';
import Link from 'next/link';

export function PrivacyLimitsSection() {
  return (
    <div>
      <div className="grid-2">
        <article className="neo-card">
          <div className="card-strip strip-green">
            <span>Stays on this machine</span>
          </div>
          <div className="bento-body">
            <h3>Local graph &amp; deterministic checks</h3>
            <p style={{ marginBottom: 0 }}>
              Core Tree-sitter, TypeScript, Python AST, and Pyright passes, SQLite storage in <code>.weavex/project.weavex</code>, Git guards, the loopback Explorer server, and default <code>weavex ask</code> / <code>weavex chat</code> answers run locally without uploading your codebase.
            </p>
          </div>
        </article>

        <article className="neo-card">
          <div className="card-strip strip-pink">
            <span>Leaves only if you opt in</span>
          </div>
          <div className="bento-body">
            <h3>MCP clients &amp; optional chat URL</h3>
            <p style={{ marginBottom: 0 }}>
              When you connect an MCP client, tool responses go to that client under its own policy. When you explicitly configure <code>WEAVEX_AI_URL</code> and <code>WEAVEX_AI_MODEL</code>, questions you submit can POST sanitized graph context to that endpoint.
            </p>
          </div>
        </article>
      </div>

      <div className="grid-3" style={{ marginTop: '1rem' }}>
        <article className="limit-card">
          <h3>Unresolved stays unresolved</h3>
          <p style={{ marginBottom: 0 }}>
            Dynamic dispatch, reflection, and string-built URLs stay listed under unresolved references instead of guessed edges.
          </p>
        </article>
        <article className="limit-card">
          <h3>Candidate tests, not a runner</h3>
          <p style={{ marginBottom: 0 }}>
            <code>weavex test</code> lists statically linked tests and runnable commands; you decide when and how to run your suite.
          </p>
        </article>
        <article className="limit-card">
          <h3>Never edits your source</h3>
          <p style={{ marginBottom: 0 }}>
            Guards can reject a commit in strict mode, never rewrite source files. Agent config setup previews first and writes only on confirmation.
          </p>
        </article>
      </div>

      <div style={{ marginTop: '1.15rem' }}>
        <Link href="/docs/privacy" className="btn">
          Read privacy &amp; limitations
        </Link>
      </div>
    </div>
  );
}
