import React from 'react';

export function RevealSection({
  children,
  className = '',
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return <div className={`reveal-block ${className}`}>{children}</div>;
}
