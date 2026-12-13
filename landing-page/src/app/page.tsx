import React from 'react';
import Link from 'next/link';
import { Github, ShieldCheck, Terminal, Workflow } from 'lucide-react';
import { HeroGraph } from '@/components/HeroGraph';
import { InstallTabs } from '@/components/InstallTabs';
import { DemoTerminal } from '@/components/DemoTerminal';
import { ComparisonTable } from '@/components/ComparisonTable';
import { WorkflowSection } from '@/components/WorkflowSection';
import { FeatureBento } from '@/components/FeatureBento';
import { PrivacyLimitsSection } from '@/components/PrivacyLimitsSection';
import { FaqAccordion } from '@/components/FaqAccordion';
import { RevealSection } from '@/components/RevealSection';
import { SITE } from '@/data/site';

export default function HomePage() {
  return (
    <>
      <section className="hero" aria-labelledby="hero-title">
        <div className="container">
          <div className="hero-grid">
            <div>
              <span className="kicker">
                <Workflow size={14} strokeWidth={2.5} aria-hidden="true" />
                <span>Local-first code intelligence</span>
              </span>
              <h1 id="hero-title">
                Understand your codebase.{' '}
                <span className="hl-mark">See what breaks</span> before you commit.
              </h1>
              <p className="hero-lede">
                Weavex builds a deterministic architecture graph inside your Git repository, traces cross-service API contracts and blast radius, and surfaces tests worth running—with zero mandatory API keys or background model calls.
              </p>

              <div className="hero-actions">
                <Link href="/docs/getting-started" className="btn btn-cyan">
                  Get started
                </Link>
                <Link href="/docs" className="btn">
                  Read the docs
                </Link>
                <a
                  href={SITE.githubUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-dark"
                >
                  <Github size={16} strokeWidth={2.4} aria-hidden="true" />
                  <span>GitHub</span>
                </a>
              </div>

              <div className="hero-meta">
                <span className="pill-tag">Node.js &gt;= 22.13</span>
                <span className="pill-tag">Tree-sitter WASM + TS + Python</span>
                <span className="pill-tag">14 stdio MCP tools</span>
              </div>
            </div>

            <HeroGraph />
          </div>

          <InstallTabs />
        </div>
      </section>

      <section className="section section-bordered" id="demo" aria-labelledby="demo-title">
        <div className="container">
          <RevealSection>
            <div className="section-head">
              <span className="kicker">
                <Terminal size={14} strokeWidth={2.5} aria-hidden="true" />
                <span>Labeled demo workflow</span>
              </span>
              <h2 id="demo-title">From a fresh graph to a blocked breaking commit</h2>
              <p className="section-lede">
                Synthetic demo output shaped after the real CLI. Jump between steps, inspect the full plain-text transcript, or pause playback anytime.
              </p>
            </div>
            <DemoTerminal />
          </RevealSection>
        </div>
      </section>

      <section className="section" id="compare" aria-labelledby="compare-title">
        <div className="container">
          <RevealSection>
            <div className="section-head">
              <span className="kicker">Why a structural graph</span>
              <h2 id="compare-title">Text search finds strings. Weavex follows architecture.</h2>
              <p className="section-lede">
                A rename in one backend handler can affect routes, UI components, workers, schemas, and tests. Weavex resolves the static relationships it can prove and marks uncertain paths as unresolved.
              </p>
            </div>
            <ComparisonTable />
          </RevealSection>
        </div>
      </section>

      <section className="section section-bordered" id="workflow" aria-labelledby="workflow-title">
        <div className="container">
          <RevealSection>
            <div className="section-head">
              <span className="kicker">Workflow</span>
              <h2 id="workflow-title">Initialize, inspect, check, and guard</h2>
              <p className="section-lede">
                Every stage stays local under <code>.weavex/</code>, works from the terminal or WebGL Explorer, and integrates with coding agents only when you opt in.
              </p>
            </div>
            <WorkflowSection />
          </RevealSection>
        </div>
      </section>

      <section className="section" id="features" aria-labelledby="features-title">
        <div className="container">
          <RevealSection>
            <div className="section-head">
              <span className="kicker">Capabilities</span>
              <h2 id="features-title">One local graph, deterministic checks, optional agent tools</h2>
              <p className="section-lede">
                Built honestly for real polyglot repos. Dynamic runtime dispatch and generated clients remain explicitly reported in <code>unresolved</code>.
              </p>
            </div>
            <FeatureBento />
          </RevealSection>
        </div>
      </section>

      <section className="section section-bordered" id="privacy" aria-labelledby="privacy-title">
        <div className="container">
          <RevealSection>
            <div className="section-head">
              <span className="kicker">
                <ShieldCheck size={14} strokeWidth={2.5} aria-hidden="true" />
                <span>Privacy &amp; boundaries</span>
              </span>
              <h2 id="privacy-title">Core analysis stays local. Optional features are explicit.</h2>
            </div>
            <PrivacyLimitsSection />
          </RevealSection>
        </div>
      </section>

      <section className="section" id="faq" aria-labelledby="faq-title">
        <div className="container" style={{ maxWidth: '860px' }}>
          <RevealSection>
            <div className="section-head">
              <span className="kicker">FAQ</span>
              <h2 id="faq-title">Straight answers</h2>
            </div>
            <FaqAccordion />
          </RevealSection>
        </div>
      </section>

      <section className="cta-band" aria-labelledby="cta-title">
        <div className="container">
          <h2 id="cta-title">Start on the repository you already have.</h2>
          <p style={{ color: 'var(--ink)', fontWeight: 600, maxWidth: '42rem', fontSize: '1.08rem' }}>
            Requires Node.js 22.13+ and Git on PATH. Python 3.8+ is optional.
          </p>
          <div className="hero-actions" style={{ marginBottom: 0 }}>
            <Link href="/docs/getting-started" className="btn btn-dark">
              Getting started
            </Link>
            <Link href="/docs/installation" className="btn">
              Installation
            </Link>
            <Link href="/docs/commands" className="btn btn-yellow">
              Command reference
            </Link>
          </div>
        </div>
      </section>
    </>
  );
}
