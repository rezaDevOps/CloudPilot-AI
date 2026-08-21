import type { TimelineView } from '@cloudpilot/types';
import clsx from 'clsx';
import type { ReactElement } from 'react';

import { EmptyState } from '../primitives/states.js';
import { TONE_DOT } from '../theme/tokens.js';

/**
 * Events in the order the server sent them.
 *
 * Timestamps arrive display-ready. A component computing "3 minutes ago" would
 * be reading the browser's clock, which disagrees with the server's, drifts
 * while the tab sits open, and renders differently in a screenshot every run.
 */
export function TimelineWidget({ view }: { readonly view: TimelineView }): ReactElement {
  if (view.events.length === 0) {
    return <EmptyState message="No events recorded" />;
  }

  return (
    <ol className="flex flex-col gap-3">
      {view.events.map((event) => (
        <li key={event.id} className="flex gap-3">
          <span
            aria-hidden="true"
            className={clsx('mt-1.5 h-2 w-2 shrink-0 rounded-full', TONE_DOT[event.tone])}
          />
          <div className="min-w-0">
            <p className="text-text-subtle text-xs">{event.timestamp}</p>
            <p className="text-text text-sm font-medium">{event.title}</p>
            {event.description !== undefined && (
              <p className="text-text-muted text-sm">{event.description}</p>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}
