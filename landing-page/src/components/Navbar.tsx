'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { usePathname } from 'next/navigation';
import { Github, Menu, X } from 'lucide-react';
import { PRIMARY_NAV, SITE } from '@/data/site';

function isActiveRoute(pathname: string, href: string) {
  if (href === '/') return pathname === '/';
  if (href === '/docs') {
    return pathname === '/docs' || (pathname.startsWith('/docs/') && pathname !== '/docs/commands' && pathname !== '/docs/mcp-integrations');
  }
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function Navbar() {
  const pathname = usePathname() || '/';
  const [menuOpen, setMenuOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuOpen(false);
        toggleRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [menuOpen]);

  return (
    <header className="site-header">
      <div className="container nav-bar">
        <Link href="/" className="brand" aria-label="Weavex Home">
          <span className="brand-mark">
            <Image
              src="/assets/weavex-logo.png"
              alt=""
              width={28}
              height={28}
              priority
              style={{ objectFit: 'contain', display: 'block' }}
            />
          </span>
          <span>Weavex</span>
          <span className="brand-badge">v{SITE.packageVersion}</span>
        </Link>

        <nav className="nav-links" aria-label="Primary">
          {PRIMARY_NAV.map((item) => {
            const active = isActiveRoute(pathname, item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`nav-link ${active ? 'is-active' : ''}`}
                aria-current={active ? 'page' : undefined}
              >
                {item.label}
              </Link>
            );
          })}
          <a
            href={SITE.githubUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="nav-link"
          >
            GitHub
          </a>
        </nav>

        <div className="nav-actions">
          <a
            href={SITE.githubUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-sm"
            aria-label="View Weavex on GitHub"
          >
            <Github size={15} strokeWidth={2.5} aria-hidden="true" />
            <span>Source</span>
          </a>
          <Link href="/docs/getting-started" className="btn btn-cyan btn-sm">
            Get started
          </Link>
        </div>

        <button
          ref={toggleRef}
          type="button"
          className="nav-toggle"
          aria-expanded={menuOpen}
          aria-controls="mobile-nav-drawer"
          aria-label={menuOpen ? 'Close navigation menu' : 'Open navigation menu'}
          onClick={() => setMenuOpen((prev) => !prev)}
        >
          {menuOpen ? <X size={20} strokeWidth={2.5} aria-hidden="true" /> : <Menu size={20} strokeWidth={2.5} aria-hidden="true" />}
        </button>
      </div>

      {menuOpen ? (
        <nav id="mobile-nav-drawer" className="mobile-drawer" aria-label="Mobile navigation">
          {PRIMARY_NAV.map((item) => {
            const active = isActiveRoute(pathname, item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                className={active ? 'is-active' : undefined}
                aria-current={active ? 'page' : undefined}
                onClick={() => setMenuOpen(false)}
              >
                {item.label}
              </Link>
            );
          })}
          <a
            href={SITE.githubUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => setMenuOpen(false)}
          >
            GitHub repository
          </a>
          <Link
            href="/docs/getting-started"
            className="btn btn-cyan"
            style={{ marginTop: '0.35rem' }}
            onClick={() => setMenuOpen(false)}
          >
            Get started
          </Link>
        </nav>
      ) : null}
    </header>
  );
}
