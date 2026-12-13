'use client';

import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { useToast } from './Toast';

interface CodeBlockProps {
  code: string;
  label?: string;
  flat?: boolean;
}

export function CodeBlock({ code, label = 'shell', flat = false }: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const { showToast } = useToast();

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      showToast('Copied to clipboard');
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      showToast('Copy failed. Select the text manually.');
    }
  }

  return (
    <div className={`code-block ${flat ? 'code-block-flat' : ''}`}>
      <div className="code-head">
        <span>{label}</span>
        <button
          type="button"
          className="btn btn-yellow btn-sm"
          onClick={handleCopy}
          aria-label={`Copy ${label} snippet`}
        >
          {copied ? <Check size={14} strokeWidth={2.8} aria-hidden="true" /> : <Copy size={14} strokeWidth={2.5} aria-hidden="true" />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <pre className="code-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}
