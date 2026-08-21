import type { ReactElement } from 'react';

/**
 * The last-resort surface.
 *
 * Shows a fixed sentence and, when one is available, the correlation id. Never
 * the error's own message: by the time a throw reaches here it may have come
 * from anywhere, including an infrastructure adapter whose message names a
 * table or a bucket.
 */
export function AppError({ error }: { readonly error: unknown }): ReactElement {
  return (
    <div role="alert" className="mx-auto max-w-md py-16 text-center">
      <p className="text-negative text-sm font-medium">Something went wrong</p>
      <p className="text-text-muted mt-1 text-sm">
        This page could not be displayed. The problem has been recorded.
      </p>
      {correlationIdOf(error) !== undefined && (
        <p className="text-text-subtle mt-3 font-mono text-xs">
          Reference: {correlationIdOf(error)}
        </p>
      )}
    </div>
  );
}

/**
 * Recovers a correlation id, if the thrown value carries one.
 *
 * Deliberately narrow: it reads one field with one name and ignores everything
 * else on the error. Rendering `String(error)` here is how an internal message
 * reaches a customer's screen.
 */
function correlationIdOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;

  const candidate = (error as { correlationId?: unknown }).correlationId;
  return typeof candidate === 'string' ? candidate : undefined;
}
