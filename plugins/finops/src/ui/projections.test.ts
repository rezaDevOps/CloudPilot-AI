import { WidgetProjectionRegistry, widgetContentSchema } from '@cloudpilot/kernel';
import { DateRange, Money } from '@cloudpilot/shared';
import type { PluginId } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';

import { buildCostReport, type ServiceCost } from '../domain/cost-report.js';
import type { WeeklyReportOutput } from '../contracts.js';
import { dashboardContributions } from './contributions.js';
import { toCostReport } from './from-output.js';
import { dashboardProjections } from './projections.js';

/**
 * Projections, driven by the DTO that actually crosses the operation boundary.
 *
 * The M7 projection tests started from a `CostReport` — the domain object. These
 * start from the serialised output a BFF receives, which is the shape the
 * browser's data really travels in, and is therefore the one that has to work.
 */

function usd(amount: string): Money {
  const money = Money.fromDecimalString(amount, 'USD');
  if (!money.ok) throw new Error(`bad fixture: ${amount}`);
  return money.value;
}

function cost(service: string, amount: string): ServiceCost {
  return { service, amount: usd(amount) };
}

/** Builds the DTO exactly as the operation handler does. */
function output(
  options: { readonly withPrevious?: boolean; readonly summary?: boolean } = {},
): WeeklyReportOutput {
  const period = DateRange.create('2026-08-02', '2026-08-09');
  if (!period.ok) throw new Error('bad range');

  const built = buildCostReport({
    period: period.value,
    currency: 'USD',
    services: [
      cost('Amazon EC2', '412.60'),
      cost('Amazon RDS', '198.30'),
      cost('Amazon S3', '78.04'),
      cost('AWS Lambda', '8.90'),
    ],
    ...(options.withPrevious === true
      ? { previousServices: [cost('Amazon EC2', '326.40'), cost('Amazon RDS', '198.30')] }
      : {}),
    containsEstimates: false,
  });
  if (!built.ok) throw new Error('bad report');

  const report = built.value;

  return {
    period: { start: report.period.start, end: report.period.end },
    currency: report.currency,
    total: report.total.toDecimalString(),
    serviceCount: report.services.length,
    containsEstimates: report.containsEstimates,
    services: report.services.map((service) => ({
      service: service.service,
      amount: service.amount.toDecimalString(),
      rank: service.rank,
      shareOfTotal: service.shareOfTotal,
    })),
    deltas: report.deltas.map((delta) => ({
      service: delta.service,
      previous: delta.previous.toDecimalString(),
      current: delta.current.toDecimalString(),
      absoluteChange: delta.absoluteChange.toDecimalString(),
      relativeChange: delta.relativeChange,
      isNew: delta.isNew,
    })),
    markdown: '# AWS Cost Report\n\nTotal spend was $697.84.',
    ...(options.summary === true
      ? { summary: '## Biggest spending\n\nEC2 dominates.', promptVersion: 1 }
      : {}),
  };
}

describe('every widget has a projection, and every projection has a widget', () => {
  it('matches the two lists exactly', () => {
    // A widget with no projection renders an empty card forever; a projection
    // with no widget is dead code that looks like a feature.
    const widgets = dashboardContributions()
      .map((descriptor) => descriptor.id)
      .sort();
    const projections = dashboardProjections()
      .map((projection) => projection.widgetId)
      .sort();

    expect(projections).toEqual(widgets);
  });

  it('registers cleanly in the kernel registry', () => {
    const registry = new WidgetProjectionRegistry();
    const result = registry.registerAll('finops' as PluginId, dashboardProjections());

    expect(result.ok).toBe(true);
    expect(registry.size).toBe(5);
  });
});

describe('each projection produces valid widget content from the DTO', () => {
  it.each(dashboardProjections().map((projection) => [projection.widgetId, projection]))(
    '%s',
    (_id, projection) => {
      const result = projection.project(output({ withPrevious: true, summary: true }));
      if (!result.ok) throw new Error(`projection failed: ${result.error.message}`);

      const parsed = widgetContentSchema.safeParse(result.value);
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    },
  );

  it('formats money the browser would otherwise have to format', () => {
    const metric = dashboardProjections()[0]?.project(output({ withPrevious: true }));
    if (!metric?.ok) throw new Error('projection failed');

    expect(metric.value).toMatchObject({ category: 'metric', value: '$697.84' });
  });

  it('reads rising spend as bad news, from the DTO as from the domain', () => {
    const metric = dashboardProjections()[0]?.project(output({ withPrevious: true }));
    if (metric === undefined || !metric.ok || metric.value.category !== 'metric') {
      throw new Error('projection failed');
    }

    expect(metric.value.delta?.direction).toBe('up');
    expect(metric.value.delta?.sentiment).toBe('negative');
  });

  it('says so rather than failing when no summary was generated', () => {
    // The use case degrades when no model is bound; the tile must say that
    // rather than show a stack.
    const insights = dashboardProjections().find((p) => p.widgetId === 'finops.ai-insights');
    const result = insights?.project(output());
    if (result === undefined || !result.ok || result.value.category !== 'narrative') {
      throw new Error('projection failed');
    }

    expect(JSON.stringify(result.value.blocks)).toContain('No AI summary');
    expect(result.value.attribution).toBeUndefined();
  });

  it('attributes the summary to its prompt version when there is one', () => {
    const insights = dashboardProjections().find((p) => p.widgetId === 'finops.ai-insights');
    const result = insights?.project(output({ summary: true }));
    if (result === undefined || !result.ok || result.value.category !== 'narrative') {
      throw new Error('projection failed');
    }

    expect(result.value.attribution).toBe('weekly-cost-summary v1');
  });
});

describe('a malformed payload fails one widget, not the page', () => {
  it.each(dashboardProjections().map((projection) => [projection.widgetId, projection]))(
    '%s returns an error rather than throwing',
    (_id, projection) => {
      expect(() => projection.project({ wrong: 'shape' })).not.toThrow();
      expect(projection.project({ wrong: 'shape' }).ok).toBe(false);
    },
  );

  it('rejects a widget bound to an operation it cannot project', () => {
    const result = dashboardProjections()[0]?.project({ echoed: 'hello' });
    expect(result?.ok).toBe(false);
    expect(result?.ok === false && result.error.message).toMatch(/cannot project/i);
  });

  it('rejects a null payload', () => {
    expect(dashboardProjections()[0]?.project(null).ok).toBe(false);
  });
});

describe('the DTO round-trips through the domain without loss', () => {
  it('recomputes the same ranks and shares the operation sent', () => {
    // If these disagreed, one of the two computations would be wrong — and the
    // dashboard and the Markdown report would show different numbers.
    const payload = output({ withPrevious: true });
    const report = toCostReport(payload);
    if (!report.ok) throw new Error(report.error.message);

    expect(report.value.services.map((service) => service.rank)).toEqual(
      payload.services.map((line) => line.rank),
    );
    expect(report.value.services.map((service) => service.shareOfTotal)).toEqual(
      payload.services.map((line) => line.shareOfTotal),
    );
  });

  it('preserves exact decimal amounts', () => {
    const report = toCostReport(output());
    if (!report.ok) throw new Error('reconstruction failed');

    expect(report.value.total.toDecimalString()).toBe('697.84');
  });

  it('refuses a payload whose total disagrees with its rows', () => {
    // A tampered or half-assembled payload must not render as a confident number.
    const tampered = { ...output(), total: '999.99' };
    const report = toCostReport(tampered);

    expect(report.ok).toBe(false);
    expect(!report.ok && report.error.message).toMatch(/does not match/i);
  });

  it('treats a new service as having no previous spend', () => {
    const payload = output({ withPrevious: true });
    const report = toCostReport(payload);
    if (!report.ok) throw new Error('reconstruction failed');

    const brandNew = report.value.deltas.find((delta) => delta.service === 'Amazon S3');
    expect(brandNew?.isNew).toBe(true);
  });
});
