import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import type { RevisionMeta } from '../types';

interface RevisionOption {
  value: string;
  badge: string;
  label: string;
  metaText?: string;
}

interface RevisionPickerProps {
  title: string;
  value: string;
  revisions: RevisionMeta[];
  includeNoneLabel?: string;
  prefix?: string;
  onChange: (value: string) => void;
}

function formatDateBadge(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return d.toISOString().slice(0, 10);
}

export function RevisionPicker({
  title,
  value,
  revisions,
  includeNoneLabel,
  prefix = '',
  onChange,
}: RevisionPickerProps) {
  const [open, setOpen] = useState(false);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [menuPos, setMenuPos] = useState<{ left: number; bottom: number; minWidth: number }>({
    left: 12,
    bottom: 112,
    minWidth: 280,
  });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const options: RevisionOption[] = [];
  if (includeNoneLabel) {
    options.push({ value: '', badge: 'NONE', label: includeNoneLabel });
  }
  for (const r of revisions) {
    const isWt = r.revision === 'WORKTREE';
    const shortSha = isWt ? 'WORKTREE' : (r.shortSha || r.revision.slice(0, 7));
    const dateStr = formatDateBadge(r.timestamp ?? r.updatedAt);
    const metaParts = [dateStr, typeof r.nodeCount === 'number' ? `${r.nodeCount.toLocaleString()} nodes` : ''].filter(Boolean);
    options.push({
      value: r.revision,
      badge: isWt ? 'LIVE' : shortSha,
      label: isWt ? 'WORKTREE (Live working tree)' : (r.message || shortSha),
      metaText: metaParts.join(' · '),
    });
  }

  const activeOpt = options.find((o) => o.value === value) ?? options[0];

  const updateMenuPosition = () => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const menuWidth = Math.min(420, Math.max(290, window.innerWidth - 24));
    const clampedLeft = Math.max(12, Math.min(rect.left, window.innerWidth - menuWidth - 12));
    const bottom = Math.max(12, window.innerHeight - rect.top + 8);
    setMenuPos({ left: clampedLeft, bottom, minWidth: menuWidth });
  };

  useLayoutEffect(() => {
    if (!open) return;
    updateMenuPosition();
  }, [open, value]);

  useEffect(() => {
    if (!open) return;
    const curIdx = Math.max(0, options.findIndex((o) => o.value === value));
    setFocusedIndex(curIdx);

    const onDocDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (triggerRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onResize = () => updateMenuPosition();
    window.addEventListener('mousedown', onDocDown);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('resize', onResize);
    };
  }, [open, value]);

  useEffect(() => {
    if (!open) return;
    const el = menuRef.current?.querySelector(`[data-opt-idx="${focusedIndex}"]`) as HTMLElement | null;
    el?.scrollIntoView({ block: 'nearest' });
  }, [open, focusedIndex]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        updateMenuPosition();
        setOpen(true);
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setFocusedIndex((i) => Math.min(options.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setFocusedIndex((i) => Math.max(0, i - 1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setFocusedIndex(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setFocusedIndex(options.length - 1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const opt = options[focusedIndex];
      if (opt) {
        onChange(opt.value);
        setOpen(false);
        triggerRef.current?.focus();
      }
    }
  };

  return (
    <div className="rev-picker">
      <button
        ref={triggerRef}
        type="button"
        className={`rev-picker-btn ${open ? 'open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={title}
        title={title}
        onClick={() => {
          if (!open) updateMenuPosition();
          setOpen((o) => !o);
        }}
        onKeyDown={handleKeyDown}
      >
        <span className="rev-picker-text">
          {activeOpt ? (activeOpt.value === '' ? 'Diff…' : `${prefix}${activeOpt.badge}`) : title}
        </span>
        <ChevronDown size={13} />
      </button>

      {open && createPortal(
        <div
          ref={menuRef}
          role="listbox"
          aria-label={title}
          className="rev-picker-popover"
          style={{
            left: `${menuPos.left}px`,
            bottom: `${menuPos.bottom}px`,
            width: `${menuPos.minWidth}px`,
          }}
          onKeyDown={handleKeyDown}
        >
          <div className="rev-picker-header">{title}</div>
          <div className="rev-picker-scroll">
            {options.map((opt, idx) => {
              const selected = opt.value === value;
              const focused = idx === focusedIndex;
              return (
                <button
                  key={`${opt.value || 'none'}-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-opt-idx={idx}
                  className={`rev-picker-option ${selected ? 'selected' : ''} ${focused ? 'focused' : ''}`}
                  onMouseEnter={() => setFocusedIndex(idx)}
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                >
                  <span className="rev-opt-badge">{opt.badge}</span>
                  <span className="rev-opt-main">
                    <span className="rev-opt-label">{opt.label}</span>
                    {opt.metaText && <span className="rev-opt-meta">{opt.metaText}</span>}
                  </span>
                  <span className="rev-opt-check-slot">
                    {selected && <Check size={13} className="rev-opt-check" />}
                  </span>
                </button>
              );
            })}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
