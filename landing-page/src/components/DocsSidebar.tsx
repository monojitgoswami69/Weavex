'use client';

import React, { useMemo, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { BookOpen, ChevronDown, Search } from 'lucide-react';
import { DOCS_NAV } from '@/data/site';

export function DocsSidebar() {
  const pathname = usePathname() || '/docs';
  const [query, setQuery] = useState('');
  const [mobileOpen, setMobileOpen] = useState(false);

  const normalized = query.trim().toLowerCase();

  const filteredGroups = useMemo(() => {
    if (!normalized) return DOCS_NAV;
    return DOCS_NAV.map((group) => ({
      ...group,
      items: group.items.filter((item) => {
        const hay = `${item.title} ${item.description} ${item.keywords.join(' ')}`.toLowerCase();
        return hay.includes(normalized);
      }),
    })).filter((g) => g.items.length > 0);
  }, [normalized]);

  const currentDoc = DOCS_NAV.flatMap((g) => g.items).find((item) => item.href === pathname);

  return (
    <div>
      <div className="docs-mobile-bar" style={{ marginBottom: '0.85rem' }}>
        <button
          type="button"
          className="btn"
          style={{ width: '100%', justifyContent: 'space-between' }}
          aria-expanded={mobileOpen}
          aria-controls="docs-sidebar-nav"
          onClick={() => setMobileOpen((o) => !o)}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}>
            <BookOpen size={16} strokeWidth={2.5} aria-hidden="true" />
            <span>Docs: {currentDoc?.title ?? 'Navigation'}</span>
          </span>
          <ChevronDown
            size={16}
            strokeWidth={2.5}
            aria-hidden="true"
            style={{ transform: mobileOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s ease' }}
          />
        </button>
      </div>

      <aside
        id="docs-sidebar-nav"
        className={`docs-sidebar ${mobileOpen ? 'is-open' : ''}`}
        aria-label="Documentation navigation"
      >
        <div className="docs-search-wrap">
          <label htmlFor="docs-search-input" className="sr-only">
            Filter documentation pages
          </label>
          <Search size={15} strokeWidth={2.5} className="docs-search-icon" aria-hidden="true" />
          <input
            id="docs-search-input"
            type="search"
            className="docs-search"
            placeholder="Filter docs..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoComplete="off"
          />
        </div>

        {filteredGroups.length === 0 ? (
          <p style={{ fontSize: '0.88rem', margin: '0.5rem 0 0' }}>No matching pages.</p>
        ) : (
          filteredGroups.map((group) => (
            <div key={group.group}>
              <h2 className="docs-group-title">{group.group}</h2>
              {group.items.map((item) => {
                const isCurrent = pathname === item.href;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    className={`docs-nav-link ${isCurrent ? 'is-current' : ''}`}
                    aria-current={isCurrent ? 'page' : undefined}
                    onClick={() => setMobileOpen(false)}
                  >
                    <span>{item.title}</span>
                  </Link>
                );
              })}
            </div>
          ))
        )}
      </aside>
    </div>
  );
}
