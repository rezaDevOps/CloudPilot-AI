import type { ReactElement } from 'react';

/**
 * The page-level boundary.
 *
 * Distinct from `AppError` because the shell survives: navigation still works,
 * so this offers a way back rather than only an apology.
 */
export function PageError({ correlationId }: { readonly correlationId?: string }): ReactElement {
  return (
    <div
      role="alert"
      className="border-border bg-surface-raised rounded-card border p-8 text-center"
    >
      <p className="text-negative text-sm font-medium">This page could not be loaded</p>
      <p className="text-text-muted mt-1 text-sm">Try again in a moment.</p>
      {correlationId !== undefined && (
        <p className="text-text-subtle mt-3 font-mono text-xs">Reference: {correlationId}</p>
      )}
    </div>
  );
}
