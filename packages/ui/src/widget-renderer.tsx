import type { RenderedWidget, WidgetContent } from '@cloudpilot/types';
import type { ReactElement } from 'react';

import { WidgetCard } from './primitives/card.js';
import { EmptyState, ErrorState, LoadingState } from './primitives/states.js';
import { LAYOUT_METRICS } from './theme/tokens.js';
import { ChartWidget } from './widgets/chart-widget.js';
import { DocumentWidget } from './widgets/document-widget.js';
import { MetricWidget } from './widgets/metric-widget.js';
import { NarrativeWidget } from './widgets/narrative-widget.js';
import { TableWidget } from './widgets/table-widget.js';
import { TimelineWidget } from './widgets/timeline-widget.js';

/**
 * The one dispatch in this package: content shape to component.
 *
 * `WidgetRenderer` is a **total function of its props**. Given the same
 * `RenderedWidget` it produces the same tree, every time, with no fetch, no
 * clock, no storage and no ambient state. Everything it needs was decided before
 * it was called:
 *
 * - **Whether to render at all** — the kernel's `WidgetRegistry.resolve()` has
 *   already dropped widgets the viewer may not see. A widget arriving here is
 *   one the viewer is authorized to see, which is why there is no permission
 *   check and nothing to check it against.
 * - **What state to show** — `status` is supplied. A component inferring
 *   "empty" from an absent field would be deciding what the data means.
 * - **What the text says** — every string is server-authored and display-ready.
 *
 * The switch is on `content.category` rather than `descriptor.category`, so the
 * data chooses its own renderer and a mismatch is impossible here. Agreement
 * between the two is enforced once, server-side, by `renderedWidgetSchema`.
 */
export interface WidgetRendererProps {
  readonly widget: RenderedWidget;
  /**
   * Fixed chart width for tests and the screenshot harness.
   *
   * jsdom has no layout, so a measured container is zero pixels wide and a chart
   * renders nothing at all.
   */
  readonly chartWidth?: number | undefined;
}

export function WidgetRenderer({ widget, chartWidth }: WidgetRendererProps): ReactElement {
  const { descriptor, status, content } = widget;

  return (
    <WidgetCard
      title={descriptor.title}
      testId={`widget-${descriptor.id}`}
      updatedAt={widget.updatedAt}
    >
      {renderBody()}
    </WidgetCard>
  );

  function renderBody(): ReactElement {
    switch (status) {
      case 'loading':
        return <LoadingState />;

      case 'error':
        return <ErrorState message={widget.message} />;

      case 'empty':
        return <EmptyState message={widget.message} />;

      case 'ready':
        // `ready` without content is rejected server-side by
        // `renderedWidgetSchema`. Rendering the error surface rather than
        // throwing keeps one malformed payload from blanking a whole dashboard.
        return content === undefined ? (
          <ErrorState message="This widget returned no content." />
        ) : (
          <WidgetContentView content={content} layout={widget.layout} chartWidth={chartWidth} />
        );
    }
  }
}

function WidgetContentView({
  content,
  layout,
  chartWidth,
}: {
  readonly content: WidgetContent;
  readonly layout: RenderedWidget['layout'];
  readonly chartWidth?: number | undefined;
}): ReactElement {
  switch (content.category) {
    case 'metric':
      return <MetricWidget view={content} />;

    case 'table':
      return <TableWidget view={content} />;

    case 'chart':
      return (
        <ChartWidget
          view={content}
          height={LAYOUT_METRICS[layout].chartHeight}
          width={chartWidth}
        />
      );

    case 'narrative':
      return <NarrativeWidget view={content} />;

    case 'document':
      return <DocumentWidget view={content} />;

    case 'timeline':
      return <TimelineWidget view={content} />;
  }
}
