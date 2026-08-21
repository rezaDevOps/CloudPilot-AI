import {
  metricViewSchema,
  narrativeViewSchema,
  tableViewSchema,
  widgetContentSchema,
  chartViewSchema,
  documentViewSchema,
} from '@cloudpilot/kernel';
import { DateRange, Money } from '@cloudpilot/shared';
import { describe, expect, it } from 'vitest';

import { buildCostReport, type CostReport, type ServiceCost } from '../domain/cost-report.js';
import {
  parseSummaryBlocks,
  toChartView,
  toDeltaTableView,
  toDocumentView,
  toMetricView,
  toNarrativeView,
  toTableView,
} from './projection.js';

/**
 * The projection, checked against real domain output.
 *
 * These tests are the proof that the view-model contract is adequate: every
 * fixture starts from `buildCostReport`, the domain's real entry point, and every
 * result is validated by the kernel's schema — the same schema the BFF will use
 * before serialising to a browser.
 *
 * The recurring assertion is the important one: **nothing numeric reaches the
 * view except a chart coordinate.** If a `Money` ever leaked through as a number,
 * `@cloudpilot/ui` would have to format it, and the design system would need to
 * know what a currency is.
 */

function usd(amount: string): Money {
  const money = Money.fromDecimalString(amount, 'USD');
  if (!money.ok) throw new Error(`bad fixture: ${amount}`);
  return money.value;
}

function cost(service: string, amount: string): ServiceCost {
  return { service, amount: usd(amount) };
}

function report(options: { readonly withPrevious?: boolean } = {}): CostReport {
  const range = DateRange.create('2026-08-02', '2026-08-09');
  if (!range.ok) throw new Error('bad range');

  const built = buildCostReport({
    period: range.value,
    currency: 'USD',
    services: [
      cost('Amazon EC2', '412.60'),
      cost('Amazon RDS', '198.30'),
      cost('Amazon S3', '78.04'),
      cost('Amazon CloudFront', '54.22'),
      cost('Amazon CloudWatch', '31.45'),
      cost('AWS Lambda', '8.90'),
      cost('AWS KMS', '4.03'),
    ],
    ...(options.withPrevious === true
      ? {
          previousServices: [
            cost('Amazon EC2', '326.40'),
            cost('Amazon RDS', '198.30'),
            cost('Amazon S3', '65.64'),
          ],
        }
      : {}),
    containsEstimates: false,
  });

  if (!built.ok) throw new Error(`bad report: ${built.error.message}`);
  return built.value;
}

describe('every projection satisfies the contract the browser is validated against', () => {
  it.each([
    ['metric', () => toMetricView(report({ withPrevious: true }))],
    ['table', () => toTableView(report())],
    ['chart', () => toChartView(report())],
    ['narrative', () => toNarrativeView('## Heading\n\nText.', 'model v1', report())],
    ['document', () => toDocumentView(report(), '# Report\n\nText.')],
  ])('%s', (_name, build) => {
    const parsed = widgetContentSchema.safeParse(build());
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  });
});

describe('the metric', () => {
  it('formats the total rather than shipping a Money', () => {
    const view = toMetricView(report());

    expect(metricViewSchema.safeParse(view).success).toBe(true);
    expect(view.value).toBe('$787.54');
  });

  it('reads rising spend as bad news', () => {
    // The decision the design system must never make: the arrow points up in
    // both a cost rise and a savings rise, and only this layer knows which.
    const view = toMetricView(report({ withPrevious: true }));

    expect(view.delta?.direction).toBe('up');
    expect(view.delta?.sentiment).toBe('negative');
    expect(view.delta?.value.startsWith('+')).toBe(true);
  });

  it('reads falling spend as good news', () => {
    const range = DateRange.create('2026-08-02', '2026-08-09');
    if (!range.ok) throw new Error('bad range');

    const built = buildCostReport({
      period: range.value,
      currency: 'USD',
      services: [cost('Amazon EC2', '100.00')],
      previousServices: [cost('Amazon EC2', '200.00')],
      containsEstimates: false,
    });
    if (!built.ok) throw new Error('bad report');

    const view = toMetricView(built.value);

    expect(view.delta?.direction).toBe('down');
    expect(view.delta?.sentiment).toBe('positive');
  });

  it('omits the delta when there is nothing to compare against', () => {
    // Better no indicator than one computed against zero.
    expect(toMetricView(report()).delta).toBeUndefined();
  });

  it('says so when the figures include estimates', () => {
    const range = DateRange.create('2026-08-02', '2026-08-09');
    if (!range.ok) throw new Error('bad range');

    const built = buildCostReport({
      period: range.value,
      currency: 'USD',
      services: [cost('Amazon EC2', '10.00')],
      containsEstimates: true,
    });
    if (!built.ok) throw new Error('bad report');

    expect(toMetricView(built.value).caption).toContain('estimates');
  });
});

describe('the table', () => {
  it('sends every cell as a display-ready string', () => {
    const view = toTableView(report());

    expect(tableViewSchema.safeParse(view).success).toBe(true);
    for (const row of view.rows) {
      for (const value of Object.values(row.cells)) {
        expect(typeof value).toBe('string');
      }
    }
  });

  it('aggregates the remainder so the rows still add up to the headline', () => {
    // A table whose numbers do not reconcile with the total invites a ticket
    // every single time.
    const view = toTableView(report(), { limit: 3 });
    const other = view.rows.at(-1);

    expect(view.rows).toHaveLength(4);
    expect(other?.muted).toBe(true);
    expect(other?.cells['service']).toBe('4 other services');
    expect(other?.cells['cost']).toBe('$98.60');
  });

  it('adds no aggregate row when nothing was left out', () => {
    const view = toTableView(report(), { limit: 50 });
    expect(view.rows.every((row) => row.muted !== true)).toBe(true);
  });

  it('reports a new service as "new" rather than an infinite percentage', () => {
    const view = toDeltaTableView(report({ withPrevious: true }).deltas);
    const cells = view.rows.map((row) => row.cells['change']);

    expect(cells).toContain('new');
    expect(cells.join(' ')).not.toMatch(/Infinity|∞|NaN/);
  });
});

describe('the chart', () => {
  it('ships axis ticks as text, so the browser never formats a currency', () => {
    const view = toChartView(report());

    expect(chartViewSchema.safeParse(view).success).toBe(true);
    expect(view.yTicks.map((tick) => tick.label)).toContain('$412.60');
    expect(view.yTicks.every((tick) => typeof tick.label === 'string')).toBe(true);
  });

  it('gives every point a formatted label beside its coordinate', () => {
    const view = toChartView(report(), { limit: 2 });
    const point = view.series[0]?.points[0];

    expect(point?.x).toBe('Amazon EC2');
    expect(point?.label).toBe('$412.60');
    expect(typeof point?.y).toBe('number');
  });

  it('emits no ticks when there is nothing to scale against', () => {
    const range = DateRange.create('2026-08-02', '2026-08-09');
    if (!range.ok) throw new Error('bad range');

    const built = buildCostReport({
      period: range.value,
      currency: 'USD',
      services: [],
      containsEstimates: false,
    });
    if (!built.ok) throw new Error('bad report');

    expect(toChartView(built.value).yTicks).toEqual([]);
  });

  it('names a tone rather than a colour', () => {
    // A hex value here would be a design decision made inside a business
    // capability, and a rebrand would mean editing every plugin.
    const view = toChartView(report());
    expect(view.series[0]?.tone).toBe('primary');
  });
});

describe('markdown becomes blocks on the server', () => {
  it('turns headings, paragraphs and bullets into structured blocks', () => {
    const blocks = parseSummaryBlocks(
      [
        '## Biggest spending',
        '',
        'EC2 dominates.',
        '',
        '- Check idle instances',
        '- Buy a plan',
      ].join('\n'),
    );

    expect(blocks).toEqual([
      { kind: 'heading', level: 2, text: 'Biggest spending' },
      { kind: 'paragraph', text: 'EC2 dominates.' },
      { kind: 'list', ordered: false, items: ['Check idle instances', 'Buy a plan'] },
    ]);
  });

  it('demotes a deep heading rather than inventing a level the UI cannot draw', () => {
    const blocks = parseSummaryBlocks('#### Deeply nested');
    expect(blocks[0]).toEqual({ kind: 'heading', level: 3, text: 'Deeply nested' });
  });

  it('strips emphasis markers instead of leaving asterisks on screen', () => {
    const blocks = parseSummaryBlocks('This is **important** and _subtle_.');
    expect(blocks[0]).toEqual({ kind: 'paragraph', text: 'This is important and subtle.' });
  });

  it('keeps HTML from the model as literal text', () => {
    // The reason this conversion exists. A general Markdown parser would accept
    // inline HTML, which is a path from model output straight into the DOM.
    const blocks = parseSummaryBlocks('The model wrote <script>alert(1)</script> here.');

    expect(blocks[0]).toEqual({
      kind: 'paragraph',
      text: 'The model wrote <script>alert(1)</script> here.',
    });
  });

  it('drops no text it does not recognise', () => {
    const blocks = parseSummaryBlocks('| a | b |\n| --- | --- |');
    expect(blocks.map((block) => ('text' in block ? block.text : '')).join(' ')).toContain(
      '| a | b |',
    );
  });

  it('produces nothing for empty input rather than a blank block', () => {
    expect(parseSummaryBlocks('   \n\n  ')).toEqual([]);
  });
});

describe('narrative and document', () => {
  it('leads with a callout summarising the movement', () => {
    const view = toNarrativeView('Text.', 'model v1', report({ withPrevious: true }));

    expect(narrativeViewSchema.safeParse(view).success).toBe(true);
    expect(view.blocks[0]?.kind).toBe('callout');
  });

  it('omits the callout when there is no movement to report', () => {
    const view = toNarrativeView('Text.', undefined, report());

    expect(view.blocks[0]?.kind).toBe('paragraph');
    expect(view.attribution).toBeUndefined();
  });

  it('attributes model-generated prose when told who wrote it', () => {
    const view = toNarrativeView('Text.', 'claude-sonnet · v1', report());
    expect(view.attribution).toBe('claude-sonnet · v1');
  });

  it('titles a document with its period and total', () => {
    const view = toDocumentView(report(), '# Report\n\nBody.');

    expect(documentViewSchema.safeParse(view).success).toBe(true);
    expect(view.subtitle).toContain('2026-08-02');
    expect(view.subtitle).toContain('$787.54');
  });

  it('offers a download only when the host supplied a link', () => {
    // Building a URL here would mean the plugin knowing an API route.
    expect(toDocumentView(report(), '#x').downloads).toBeUndefined();
    expect(
      toDocumentView(report(), '#x', { downloadHref: '/reports/weekly.md' }).downloads,
    ).toHaveLength(1);
  });
});

describe('nothing raw crosses the boundary', () => {
  it('emits no Money, bigint or unformatted number outside chart coordinates', () => {
    const views = [
      toMetricView(report({ withPrevious: true })),
      toTableView(report()),
      toNarrativeView('## H\n\nText.', 'v1', report({ withPrevious: true })),
      toDocumentView(report(), '# R\n\nText.'),
      toDeltaTableView(report({ withPrevious: true }).deltas),
    ];

    // `JSON.stringify` throws on a bigint, which is exactly the leak to catch.
    for (const view of views) {
      const serialised = JSON.stringify(view);
      expect(serialised).not.toContain('"amount"');
      expect(serialised).not.toMatch(/\d+n[,}]/);
    }
  });
});
