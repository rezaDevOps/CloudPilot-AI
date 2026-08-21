import type {
  ChartView,
  DocumentView,
  MetricView,
  NarrativeView,
  PublicWidgetDescriptor,
  RenderedWidget,
  TableView,
  TimelineView,
} from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';

import {
  chartViewSchema,
  publicWidgetDescriptorSchema,
  documentViewSchema,
  metricViewSchema,
  narrativeViewSchema,
  renderedWidgetSchema,
  tableViewSchema,
  timelineViewSchema,
  widgetContentSchema,
} from './widget-view.js';

/**
 * Schema-to-type agreement.
 *
 * Each fixture is annotated with the published type, so the compiler checks the
 * fixture against the type and the schema checks it at runtime. A field renamed
 * on one side and not the other fails here rather than in a browser.
 */

/**
 * The descriptor as the browser receives it.
 *
 * Narrowed: `permissions`, `operationId` and `params` describe the authorization
 * model and the call behind the tile, and the schema rejects them outright.
 */
const descriptor: PublicWidgetDescriptor = {
  id: 'finops.weekly-cost',
  version: 1,
  title: 'Weekly Cost',
  description: 'Total AWS spend across the last seven days',
  category: 'metric',
};

const metric: MetricView = {
  category: 'metric',
  value: '$814.40',
  label: 'Total spend',
  caption: '12 services',
  delta: {
    value: '+26.4%',
    direction: 'up',
    sentiment: 'negative',
    comparedTo: 'vs previous 7 days',
  },
};

const table: TableView = {
  category: 'table',
  columns: [
    { key: 'service', label: 'Service', align: 'start', emphasis: true },
    { key: 'cost', label: 'Cost', align: 'end' },
  ],
  rows: [
    { id: 'ec2', cells: { service: 'Amazon EC2', cost: '$412.60' } },
    { id: 'other', cells: { service: '2 other services', cost: '$0.34' }, muted: true },
  ],
  caption: 'Top services by spend',
};

const chart: ChartView = {
  category: 'chart',
  kind: 'line',
  series: [
    {
      id: 'total',
      label: 'Daily spend',
      tone: 'primary',
      points: [
        { x: '2 Aug', y: 112.4, label: '$112.40' },
        { x: '3 Aug', y: 128.9, label: '$128.90' },
      ],
    },
  ],
  yAxisLabel: 'USD',
  yTicks: [
    { value: 0, label: '$0' },
    { value: 150, label: '$150' },
  ],
};

const narrative: NarrativeView = {
  category: 'narrative',
  blocks: [
    { kind: 'heading', level: 2, text: 'Biggest spending' },
    { kind: 'paragraph', text: 'Amazon EC2 dominates the period.' },
    { kind: 'list', ordered: false, items: ['Check for idle instances'] },
    { kind: 'callout', tone: 'warning', text: 'Spend rose 26.4% week over week.' },
  ],
  attribution: 'claude-sonnet · prompt v1',
};

const document: DocumentView = {
  category: 'document',
  title: 'AWS Cost Report',
  subtitle: '2 Aug to 8 Aug 2026',
  blocks: [{ kind: 'paragraph', text: 'Total spend was $814.40.' }],
  downloads: [{ label: 'Markdown', href: '/reports/weekly.md', mediaType: 'text/markdown' }],
};

const timeline: TimelineView = {
  category: 'timeline',
  events: [
    { id: 'e1', timestamp: '2 Aug, 14:03', title: 'Report generated', tone: 'neutral' },
    { id: 'e2', timestamp: '3 Aug, 09:12', title: 'Spend spike', tone: 'danger' },
  ],
};

describe('view model schemas accept what their types permit', () => {
  it.each([
    ['metric', metricViewSchema, metric],
    ['table', tableViewSchema, table],
    ['chart', chartViewSchema, chart],
    ['narrative', narrativeViewSchema, narrative],
    ['document', documentViewSchema, document],
    ['timeline', timelineViewSchema, timeline],
  ])('%s', (_name, schema, fixture) => {
    const parsed = schema.safeParse(fixture);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  });

  it.each([metric, table, chart, narrative, document, timeline])(
    'discriminates $category from the union',
    (fixture) => {
      const parsed = widgetContentSchema.safeParse(fixture);
      expect(parsed.success && parsed.data.category).toBe(fixture.category);
    },
  );
});

describe('display-readiness', () => {
  it('rejects a numeric table cell, which the browser would have to format', () => {
    // The whole point of the contract: every string painted is server-authored.
    const parsed = tableViewSchema.safeParse({
      ...table,
      rows: [{ id: 'ec2', cells: { service: 'Amazon EC2', cost: 412.6 } }],
    });

    expect(parsed.success).toBe(false);
  });

  it('rejects a chart with no axis ticks field, which would invite local formatting', () => {
    const { yTicks: _omitted, ...withoutTicks } = chart;
    expect(chartViewSchema.safeParse(withoutTicks).success).toBe(false);
  });

  it('accepts an empty tick list, which is what a sparkline wants', () => {
    expect(chartViewSchema.safeParse({ ...chart, yTicks: [] }).success).toBe(true);
  });

  it('rejects a narrative block kind the design system has no component for', () => {
    const parsed = narrativeViewSchema.safeParse({
      category: 'narrative',
      blocks: [{ kind: 'html', text: '<script>alert(1)</script>' }],
    });

    // Structured blocks are the reason model-generated prose cannot carry markup.
    expect(parsed.success).toBe(false);
  });

  it('rejects a tone that is a colour rather than a role', () => {
    const parsed = timelineViewSchema.safeParse({
      category: 'timeline',
      events: [{ id: 'e1', timestamp: 'now', title: 'x', tone: '#7c3aed' }],
    });

    expect(parsed.success).toBe(false);
  });
});

describe('rendered widget invariants', () => {
  function rendered(overrides: Partial<RenderedWidget> = {}): unknown {
    return { descriptor, status: 'ready', layout: 'standard', content: metric, ...overrides };
  }

  it('accepts a complete ready widget', () => {
    expect(renderedWidgetSchema.safeParse(rendered()).success).toBe(true);
  });

  it('rejects a ready widget with no content, which renders a blank card', () => {
    expect(
      renderedWidgetSchema.safeParse({ descriptor, status: 'ready', layout: 'standard' }).success,
    ).toBe(false);
  });

  it('rejects content whose category contradicts the descriptor', () => {
    // Otherwise the host picks a component from the descriptor and hands it data
    // of a different shape.
    const parsed = renderedWidgetSchema.safeParse(rendered({ content: table }));

    expect(parsed.success).toBe(false);
    expect(!parsed.success && parsed.error.issues[0]?.message).toMatch(/must match/i);
  });

  it.each(['loading', 'empty', 'error'] as const)('allows %s to carry no content', (status) => {
    const parsed = renderedWidgetSchema.safeParse({
      descriptor,
      status,
      layout: 'standard',
      message: 'No spend recorded for this period',
    });

    expect(parsed.success).toBe(true);
  });

  it('carries no permissions field for the browser to enforce', () => {
    // A client-side permission check is a suggestion, not a control. Filtering
    // happens in `WidgetRegistry.resolve`, server-side, before this exists.
    const parsed = renderedWidgetSchema.safeParse(rendered());
    if (!parsed.success) throw new Error('fixture failed');

    expect(Object.keys(parsed.data)).not.toContain('permissions');
    expect(Object.keys(parsed.data)).not.toContain('grantedPermissions');
  });
});

describe('a failed widget carries a thread back to the logs', () => {
  it('accepts a correlation id', () => {
    const parsed = renderedWidgetSchema.safeParse({
      descriptor,
      status: 'error',
      layout: 'standard',
      message: 'This data could not be loaded.',
      correlationId: '019fe6b9-d9ef-7013-9b58-d7c7aff4b1c1',
    });

    expect(parsed.success).toBe(true);
  });

  it('still refuses to carry anything an operator would not want disclosed', () => {
    // The correlation id is safe precisely because it is meaningless without
    // server-side logs. Nothing else about the failure crosses.
    const parsed = renderedWidgetSchema.safeParse({
      descriptor,
      status: 'error',
      layout: 'standard',
      correlationId: '019f',
    });

    expect(parsed.success).toBe(true);
    expect(parsed.success && Object.keys(parsed.data)).not.toContain('stack');
    expect(parsed.success && Object.keys(parsed.data)).not.toContain('cause');
  });
});

describe('the descriptor is narrowed before it crosses to the browser', () => {
  it('rejects a full WidgetDescriptor spread into a response', () => {
    // The leak this narrowing exists to stop, and the one a security test in
    // apps/web caught: `RenderedWidget.descriptor` used to be the whole
    // descriptor, permissions included.
    const parsed = renderedWidgetSchema.safeParse({
      descriptor: {
        ...descriptor,
        permissions: ['finops.reports.read'],
        operationId: 'finops.reports.weekly.get',
        params: { days: 7 },
      },
      status: 'ready',
      layout: 'standard',
      content: metric,
    });

    expect(parsed.success).toBe(false);
    expect(!parsed.success && JSON.stringify(parsed.error.issues)).toMatch(/permissions/);
  });

  it.each(['permissions', 'operationId', 'params', 'supportedLayouts', 'slot'])(
    'rejects a descriptor carrying %s',
    (field) => {
      const parsed = publicWidgetDescriptorSchema.safeParse({ ...descriptor, [field]: 'anything' });
      expect(parsed.success).toBe(false);
    },
  );

  it('keeps what a presentation layer genuinely needs', () => {
    const parsed = publicWidgetDescriptorSchema.safeParse({
      ...descriptor,
      order: 10,
      refreshIntervalSeconds: 3600,
    });

    expect(parsed.success).toBe(true);
  });
});
