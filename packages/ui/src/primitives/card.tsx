import clsx from 'clsx';
import type { ReactElement, ReactNode } from 'react';

/**
 * The frame every widget shares.
 *
 * One frame rather than one per category, so a dashboard looks like a dashboard
 * and a new widget category inherits the chrome instead of reinventing it.
 */
export interface WidgetCardProps {
  readonly title: string;
  /** Rendered under the title. A widget's own subtitle, not a description. */
  readonly subtitle?: string | undefined;
  /** Display-ready freshness stamp, right-aligned in the header. */
  readonly updatedAt?: string | undefined;
  readonly children: ReactNode;
  readonly className?: string | undefined;
  /** Set on the root element so tests and the screenshot harness can target it. */
  readonly testId?: string | undefined;
}

export function WidgetCard({
  title,
  subtitle,
  updatedAt,
  children,
  className,
  testId,
}: WidgetCardProps): ReactElement {
  return (
    <section
      data-testid={testId}
      className={clsx(
        'bg-surface-raised border-border flex h-full flex-col rounded-card border p-4',
        className,
      )}
      // A landmark per widget, so a screen reader can jump between cards rather
      // than reading a dashboard as one undifferentiated run of text.
      aria-label={title}
    >
      <header className="mb-3 flex items-baseline justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-text truncate text-sm font-semibold">{title}</h3>
          {subtitle !== undefined && (
            <p className="text-text-subtle truncate text-xs">{subtitle}</p>
          )}
        </div>
        {updatedAt !== undefined && (
          <span className="text-text-subtle shrink-0 text-xs">{updatedAt}</span>
        )}
      </header>

      <div className="min-h-0 flex-1">{children}</div>
    </section>
  );
}
