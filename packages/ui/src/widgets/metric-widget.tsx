import type { MetricDelta, MetricView } from '@cloudpilot/types';
import clsx from 'clsx';
import type { ReactElement } from 'react';

import { SENTIMENT_TEXT } from '../theme/tokens.js';

/**
 * A single headline figure.
 *
 * `value` is painted exactly as received. The component neither formats it nor
 * knows what currency it is in — a locale is configuration, and configuration is
 * resolved server-side.
 */
export function MetricWidget({ view }: { readonly view: MetricView }): ReactElement {
  return (
    <div className="flex h-full flex-col justify-center">
      <p className="text-text-subtle text-xs">{view.label}</p>
      <p className="text-text mt-1 text-3xl font-semibold tracking-tight tabular-nums">
        {view.value}
      </p>
      {view.delta !== undefined && <Delta delta={view.delta} />}
      {view.caption !== undefined && (
        <p className="text-text-subtle mt-1 text-xs">{view.caption}</p>
      )}
    </div>
  );
}

/**
 * The change indicator.
 *
 * Direction and sentiment are separate fields on purpose, and the colour comes
 * from **sentiment**, never from direction. Cost rising is bad news; savings
 * rising is good news; the arrow points the same way in both cases. Only the
 * plugin knows which it is looking at, so only the plugin decides.
 */
function Delta({ delta }: { readonly delta: MetricDelta }): ReactElement {
  const arrow = delta.direction === 'up' ? '▲' : delta.direction === 'down' ? '▼' : '—';

  return (
    <p className={clsx('mt-1 flex items-baseline gap-1 text-sm', SENTIMENT_TEXT[delta.sentiment])}>
      <span aria-hidden="true">{arrow}</span>
      <span className="font-medium tabular-nums">{delta.value}</span>
      {delta.comparedTo !== undefined && (
        <span className="text-text-subtle text-xs">{delta.comparedTo}</span>
      )}
    </p>
  );
}
