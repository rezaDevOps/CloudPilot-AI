import clsx from 'clsx';
import type { ReactElement } from 'react';

/**
 * The three surfaces a widget shows when it has no content.
 *
 * All three are driven by a status the host supplied. None of them is inferred:
 * a component that decided for itself that data was "empty" would be deciding
 * what the data means.
 */

export interface StateProps {
  /** Server-authored prose. Never an error code, a stack or an upstream message. */
  readonly message?: string | undefined;
  readonly className?: string | undefined;
}

/**
 * The loading surface.
 *
 * A skeleton shaped like the content, not a spinner: the layout does not jump
 * when data arrives, which is the difference between a dashboard that feels
 * fast and one that merely is.
 */
export function LoadingState({
  className,
}: {
  readonly className?: string | undefined;
}): ReactElement {
  return (
    <div
      className={clsx('flex h-full flex-col justify-center gap-3', className)}
      role="status"
      aria-busy="true"
      aria-label="Loading"
    >
      <div className="bg-surface-sunken h-7 w-2/5 animate-pulse rounded" />
      <div className="bg-surface-sunken h-3 w-4/5 animate-pulse rounded" />
      <div className="bg-surface-sunken h-3 w-3/5 animate-pulse rounded" />
    </div>
  );
}

export function EmptyState({ message, className }: StateProps): ReactElement {
  return (
    <div
      className={clsx('flex h-full flex-col items-center justify-center gap-1 py-6', className)}
      data-state="empty"
    >
      <p className="text-text-muted text-sm">{message ?? 'Nothing to show yet'}</p>
    </div>
  );
}

/**
 * The failure surface.
 *
 * Deliberately calm and deliberately vague: a widget is a surface a customer
 * sees, and an upstream message there is at best noise and at worst a leak. The
 * detail an operator needs is in the logs, joined by the correlation id.
 */
export function ErrorState({ message, className }: StateProps): ReactElement {
  return (
    <div
      className={clsx('flex h-full flex-col items-center justify-center gap-1 py-6', className)}
      role="alert"
      data-state="error"
    >
      <p className="text-negative text-sm font-medium">Unavailable</p>
      <p className="text-text-muted max-w-[36ch] text-center text-xs">
        {message ?? 'This data could not be loaded.'}
      </p>
    </div>
  );
}
