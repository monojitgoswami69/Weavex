'use client';

import React, { useState } from 'react';
import { AlertTriangle, ArrowDown, GitBranch, Layers } from 'lucide-react';

interface ConsumerNode {
  id: 'profile' | 'card' | 'worker';
  kind: string;
  name: string;
  file: string;
  detail: string;
  pathD: string;
}

const CONSUMERS: ConsumerNode[] = [
  {
    id: 'profile',
    kind: 'React Page',
    name: 'ProfilePage',
    file: 'apps/frontend/src/ProfilePage.tsx:5',
    detail: 'Reads `username` from GET /api/users/:id without a fallback.',
    pathD: 'M 0 85 C 32 85, 36 28, 74 28',
  },
  {
    id: 'card',
    kind: 'Component',
    name: 'UserCard',
    file: 'apps/frontend/src/UserCard.tsx:6',
    detail: 'Destructures `username` directly inside the card header.',
    pathD: 'M 0 85 L 74 85',
  },
  {
    id: 'worker',
    kind: 'Worker',
    name: 'notify-worker',
    file: 'apps/worker/src/notifications.ts:4',
    detail: 'Calls GET /api/users/:id from Python and indexes `username`.',
    pathD: 'M 0 85 C 32 85, 36 142, 74 142',
  },
];

export function HeroGraph() {
  const [selectedId, setSelectedId] = useState<ConsumerNode['id']>('profile');
  const selected = CONSUMERS.find((c) => c.id === selectedId) ?? CONSUMERS[0];

  return (
    <figure className="graph-card">
      <div className="graph-head">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
          <GitBranch size={15} strokeWidth={2.5} aria-hidden="true" />
          <span>users-api · GET /api/users/:id</span>
        </span>
        <span className="pill-tag">
          <AlertTriangle size={12} strokeWidth={2.8} aria-hidden="true" />
          3 consumers
        </span>
      </div>

      <div className="graph-body">
        <div className="graph-canvas">
          <div className="graph-col">
            <div className="graph-node is-source" style={{ cursor: 'default' }}>
              <span className="graph-kind">Service · Express / FastAPI</span>
              <strong className="graph-title">users-api</strong>
              <span className="graph-sub">GET /api/users/:id</span>
              <span className="graph-badge">username removed</span>
            </div>
          </div>

          <div className="graph-edges" aria-hidden="true">
            <svg className="graph-svg" viewBox="0 0 74 170">
              {CONSUMERS.map((node) => (
                <path
                  key={node.id}
                  d={node.pathD}
                  className={`graph-path ${node.id === selectedId ? 'is-active' : ''}`}
                />
              ))}
            </svg>
          </div>

          <div className="graph-mobile-connector" aria-hidden="true">
            <ArrowDown size={14} strokeWidth={2.5} />
            <span>consumers reading username</span>
          </div>

          <div className="graph-col" role="group" aria-label="Affected consumers">
            {CONSUMERS.map((node) => {
              const active = node.id === selectedId;
              return (
                <button
                  key={node.id}
                  type="button"
                  onClick={() => setSelectedId(node.id)}
                  className={`graph-node ${active ? 'is-selected' : ''}`}
                  aria-pressed={active}
                >
                  <span className="graph-kind">{node.kind}</span>
                  <strong className="graph-title">{node.name}</strong>
                  <span className="graph-sub">reads username</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="graph-detail" aria-live="polite">
          <div>
            <span className="graph-detail-label">CRITICAL</span>
            <span>{selected.file}</span>
          </div>
          <div style={{ marginTop: '0.25rem' }}>{selected.detail}</div>
        </div>
      </div>

      <figcaption className="graph-foot">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
          <Layers size={14} strokeWidth={2.4} aria-hidden="true" />
          Example contract finding (click a consumer node to inspect)
        </span>
      </figcaption>
    </figure>
  );
}
