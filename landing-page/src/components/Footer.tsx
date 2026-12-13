import React from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { SITE } from '@/data/site';

export function Footer() {
  return (
    <footer className="site-footer">
      <div className="container">
        <div className="footer-grid">
          <div>
            <Link href="/" className="brand" style={{ marginBottom: '0.65rem', display: 'inline-flex' }}>
              <span className="brand-mark">
                <Image
                  src="/assets/weavex-logo.png"
                  alt=""
                  width={26}
                  height={26}
                  loading="eager"
                  style={{ objectFit: 'contain', display: 'block' }}
                />
              </span>
              <span>Weavex</span>
            </Link>
            <p style={{ maxWidth: '22rem', marginBottom: '0.65rem' }}>
              A local-first code intelligence CLI for repository architecture maps, change impact, and optional coding-agent context.
            </p>
            <p style={{ margin: 0, fontFamily: 'var(--font-mono)', fontSize: '0.8rem' }}>
              Package: <code>{SITE.packageName}@{SITE.packageVersion}</code>
            </p>
          </div>

          <div>
            <h2 className="footer-heading">Documentation</h2>
            <ul className="footer-links">
              <li><Link href="/docs">Overview</Link></li>
              <li><Link href="/docs/getting-started">Getting started</Link></li>
              <li><Link href="/docs/installation">Installation</Link></li>
              <li><Link href="/docs/configuration">Configuration</Link></li>
              <li><Link href="/docs/commands">Commands</Link></li>
            </ul>
          </div>

          <div>
            <h2 className="footer-heading">Engine &amp; Agents</h2>
            <ul className="footer-links">
              <li><Link href="/docs/architecture">Architecture</Link></li>
              <li><Link href="/docs/mcp-integrations">MCP &amp; integrations</Link></li>
              <li><Link href="/docs/skills">Skills</Link></li>
              <li><Link href="/docs/privacy">Privacy &amp; limits</Link></li>
              <li><Link href="/docs/troubleshooting">Troubleshooting</Link></li>
            </ul>
          </div>

          <div>
            <h2 className="footer-heading">Project</h2>
            <ul className="footer-links">
              <li>
                <a href={SITE.githubUrl} target="_blank" rel="noopener noreferrer">
                  GitHub repository
                </a>
              </li>
              <li>
                {SITE.npmPublished ? (
                  <a href={SITE.npmUrl} target="_blank" rel="noopener noreferrer">
                    npm package
                  </a>
                ) : (
                  <span title="Not yet published to npm">npm package (coming soon)</span>
                )}
              </li>
              <li>
                <a href={`${SITE.githubUrl}/issues`} target="_blank" rel="noopener noreferrer">
                  Issues
                </a>
              </li>
            </ul>
          </div>
        </div>

        <div className="footer-legal">
          <span>Weavex documentation on this site describes the CLI in this repository. Static analysis does not guarantee complete runtime detection.</span>
          <span>Node.js &gt;= 22.13.0 · Git · Optional Python 3.8+</span>
        </div>
      </div>
    </footer>
  );
}
