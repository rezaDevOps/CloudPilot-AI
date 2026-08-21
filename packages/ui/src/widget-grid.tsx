import type { RenderedSlot } from '@cloudpilot/types';
import clsx from 'clsx';
import type { ReactElement } from 'react';

import { LAYOUT_METRICS } from './theme/tokens.js';
import { WidgetRenderer } from './widget-renderer.js';

/**
 * A resolved slot, painted.
 *
 * The array is rendered in the order it arrives. There is no sort here and no
 * filter: `WidgetRegistry.resolve()` already ordered the widgets by their
 * declared `order`, and re-sorting in the browser would be a second opinion on a
 * question that has one answer.
 *
 * Each widget's span comes from the `layout` the host chose from that widget's
 * `supportedLayouts` — so a widget that declared it renders badly at `compact`
 * is never handed one.
 */
export interface WidgetGridProps {
  readonly slot: RenderedSlot;
  readonly className?: string | undefined;
  /** Forwarded to charts; see `WidgetRendererProps.chartWidth`. */
  readonly chartWidth?: number | undefined;
}

export function WidgetGrid({ slot, className, chartWidth }: WidgetGridProps): ReactElement {
  return (
    <div className={clsx('grid grid-cols-12 gap-4', className)}>
      {slot.widgets.map((widget) => (
        <div key={widget.descriptor.id} className={LAYOUT_METRICS[widget.layout].columnSpan}>
          <WidgetRenderer widget={widget} chartWidth={chartWidth} />
        </div>
      ))}
    </div>
  );
}
