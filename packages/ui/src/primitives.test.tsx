import { cleanup, render, screen } from '@testing-library/react';
import type { ChartView, NarrativeBlock, TimelineView } from '@cloudpilot/types';
import { afterEach, describe, expect, it } from 'vitest';

import { NarrativeBlocks } from './primitives/blocks.js';
import { WidgetCard } from './primitives/card.js';
import { DataTable } from './primitives/data-table.js';
import { EmptyState, ErrorState } from './primitives/states.js';
import { ChartWidget, SeriesTooltip } from './widgets/chart-widget.js';
import { MetricWidget } from './widgets/metric-widget.js';
import { TableWidget } from './widgets/table-widget.js';
import { TimelineWidget } from './widgets/timeline-widget.js';

/**
 * The variants the story catalogue does not carry a baseline for.
 *
 * Every widget state that a viewer can reach gets a story and a screenshot. The
 * cases here are narrower — a fallback, a second arrow direction, a chart kind —
 * where a pixel baseline would add maintenance without adding signal, but the
 * branch still has to be exercised.
 */

afterEach(cleanup);

describe('states fall back to their own prose', () => {
  it('uses a default when the server sent no empty message', () => {
    render(<EmptyState />);
    expect(screen.getByText('Nothing to show yet')).not.toBeNull();
  });

  it('uses a default when the server sent no failure message', () => {
    render(<ErrorState />);
    expect(screen.getByText('This data could not be loaded.')).not.toBeNull();
  });
});

describe('the card frame', () => {
  it('shows a subtitle when given one', () => {
    render(
      <WidgetCard title="Weekly Cost" subtitle="last 7 days">
        <span>body</span>
      </WidgetCard>,
    );

    expect(screen.getByText('last 7 days')).not.toBeNull();
  });

  it('labels itself for a screen reader, so a dashboard is navigable by card', () => {
    render(
      <WidgetCard title="Weekly Cost">
        <span>body</span>
      </WidgetCard>,
    );

    expect(screen.getByLabelText('Weekly Cost')).not.toBeNull();
  });
});

describe('the table', () => {
  it('renders a blank cell for a column the server sent no value for', () => {
    // Better a gap than the string "undefined" in front of a customer.
    const { container } = render(
      <DataTable
        columns={[
          { key: 'service', label: 'Service', align: 'start' },
          { key: 'cost', label: 'Cost', align: 'end' },
        ]}
        rows={[{ id: 'a', cells: { service: 'Amazon EC2' } }]}
      />,
    );

    expect(container.textContent).not.toContain('undefined');
  });

  it('falls back to its own message when an empty table has no caption', () => {
    render(
      <TableWidget
        view={{ category: 'table', columns: [{ key: 'a', label: 'A', align: 'start' }], rows: [] }}
      />,
    );
    expect(screen.getByText('No rows for this period')).not.toBeNull();
  });
});

describe('narrative blocks', () => {
  it('renders an ordered list as an ordered list', () => {
    const blocks: readonly NarrativeBlock[] = [
      { kind: 'list', ordered: true, items: ['first', 'second'] },
    ];

    const { container } = render(<NarrativeBlocks blocks={blocks} />);

    expect(container.querySelector('ol')).not.toBeNull();
    expect(container.querySelector('ul')).toBeNull();
  });

  it('renders a table block through the same table primitive', () => {
    const blocks: readonly NarrativeBlock[] = [
      {
        kind: 'table',
        columns: [{ key: 'k', label: 'Key', align: 'start' }],
        rows: [{ id: 'r', cells: { k: 'value' } }],
      },
    ];

    render(<NarrativeBlocks blocks={blocks} />);
    expect(screen.getByRole('table')).not.toBeNull();
  });
});

describe('the metric delta', () => {
  it('points the arrow down for a fall', () => {
    render(
      <MetricWidget
        view={{
          category: 'metric',
          value: '$100.00',
          label: 'Spend',
          delta: { value: '-12.0%', direction: 'down', sentiment: 'positive' },
        }}
      />,
    );

    expect(screen.getByText('▼')).not.toBeNull();
  });
});

describe('the timeline', () => {
  it('shows the empty surface when there are no events', () => {
    const view: TimelineView = { category: 'timeline', events: [] };
    const { container } = render(<TimelineWidget view={view} />);

    expect(container.querySelector('[data-state="empty"]')).not.toBeNull();
  });
});

describe('the chart', () => {
  const view: ChartView = {
    category: 'chart',
    kind: 'area',
    xAxisLabel: 'Day',
    series: [
      {
        id: 's1',
        label: 'Spend',
        tone: 'accent',
        points: [
          { x: 'Mon', y: 10, label: '$10.00' },
          { x: 'Tue', y: 20, label: '$20.00' },
        ],
      },
    ],
    yTicks: [{ value: 20, label: '$20' }],
  };

  it('renders an area chart', () => {
    const { container } = render(<ChartWidget view={view} height={160} width={320} />);
    expect(container.querySelector('svg')).not.toBeNull();
  });

  it('measures its container when no fixed width is given', () => {
    // jsdom reports a zero-width container, so Recharts draws nothing — but the
    // responsive path must still mount without throwing, because that is the
    // path an application actually takes.
    expect(() => render(<ChartWidget view={view} height={160} />)).not.toThrow();
  });

  it('shows the server-formatted label for the hovered point, not the raw value', () => {
    render(
      <SeriesTooltip
        series={view.series}
        active
        payload={[{ dataKey: 's1', payload: { x: 'Tue' } }]}
      />,
    );

    expect(screen.getByText('Spend: $20.00')).not.toBeNull();
  });

  it('renders nothing when inactive', () => {
    const { container } = render(<SeriesTooltip series={view.series} active={false} />);
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing for a point it cannot match to a series', () => {
    const { container } = render(
      <SeriesTooltip
        series={view.series}
        active
        payload={[{ dataKey: 'gone', payload: { x: 'Tue' } }]}
      />,
    );

    expect(container.textContent).not.toContain('Spend');
  });

  it('renders nothing when the payload carries no x value', () => {
    const { container } = render(<SeriesTooltip series={view.series} active payload={[{}]} />);
    expect(container.innerHTML).toBe('');
  });
});
