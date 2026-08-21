import type {
  ChartView,
  DocumentView,
  MetricView,
  NarrativeBlock,
  NarrativeView,
  TableView,
  ViewSentiment,
} from '@cloudpilot/types';

import { topServices, type CostDelta, type CostReport } from '../domain/cost-report.js';

/**
 * Cost report → widget view models.
 *
 * This is the layer that makes `@cloudpilot/ui` possible. The design system
 * renders display-ready data and decides nothing; *something* has to turn a
 * `Money` into `"$412.60"` and decide that a 26% rise in spend is bad news. That
 * something is here, in the plugin, because both are domain knowledge:
 *
 * - **Formatting** depends on the currency and locale the report was produced
 *   in, which this plugin knows and a component does not.
 * - **Sentiment** depends on what the number means. Rising cost is negative;
 *   rising savings would be positive. A design system that guessed would be
 *   wrong for half the platform's future capabilities.
 *
 * Nothing here imports `@cloudpilot/ui`, and nothing here returns markup. The
 * output is plain data typed by `@cloudpilot/types`, which is what keeps the
 * plugin renderable over a web UI, a CLI or an MCP client alike.
 */

export interface ProjectionOptions {
  /** Locale for money and percentages. Resolved from configuration, never guessed. */
  readonly locale?: string;
  /** How many services a table or chart shows before aggregating the remainder. */
  readonly limit?: number;
}

const DEFAULT_LIMIT = 5;

/** Total spend, with the week-over-week movement read as a cost signal. */
export function toMetricView(report: CostReport, options: ProjectionOptions = {}): MetricView {
  const locale = options.locale ?? 'en-US';
  const movement = totalMovement(report);

  return {
    category: 'metric',
    value: report.total.toFormattedString(locale),
    label: 'Total spend',
    caption: `${String(report.services.length)} services${report.containsEstimates ? ' · includes estimates' : ''}`,
    ...(movement === undefined ? {} : { delta: movement }),
  };
}

/**
 * The one place "up" acquires a meaning.
 *
 * Spend rising is `negative`, spend falling is `positive`. The direction and the
 * sentiment are reported separately so the design system can draw an arrow
 * without inferring a colour from it.
 */
function totalMovement(report: CostReport): MetricView['delta'] {
  if (report.deltas.length === 0) return undefined;

  const current = report.total;
  const previous = report.deltas.reduce(
    (running, delta) => running.add(delta.previous),
    report.total.subtract(report.total),
  );

  if (previous.isZero()) return undefined;

  const change = current.subtract(previous);
  const ratio = change.abs().ratioTo(previous);

  const direction = change.isZero() ? 'flat' : change.isPositive() ? 'up' : 'down';
  const sentiment: ViewSentiment =
    direction === 'flat' ? 'neutral' : direction === 'up' ? 'negative' : 'positive';

  return {
    value: `${change.isNegative() ? '-' : '+'}${formatPercent(ratio)}`,
    direction,
    sentiment,
    comparedTo: 'vs previous period',
  };
}

/** Top services by spend, with the remainder aggregated into one muted row. */
export function toTableView(report: CostReport, options: ProjectionOptions = {}): TableView {
  const locale = options.locale ?? 'en-US';
  const limit = options.limit ?? DEFAULT_LIMIT;
  const top = topServices(report, limit);
  const remainder = report.services.slice(top.length);

  const rows = top.map((service) => ({
    id: service.service,
    cells: {
      service: service.service,
      cost: service.amount.toFormattedString(locale),
      share: formatPercent(service.shareOfTotal),
    },
  }));

  // One aggregate row rather than a truncated list: a table whose numbers do not
  // add up to the headline total invites a support ticket every time.
  const other = remainder.reduce(
    (running, service) => running.add(service.amount),
    report.total.subtract(report.total),
  );

  return {
    category: 'table',
    columns: [
      { key: 'service', label: 'Service', align: 'start', emphasis: true },
      { key: 'cost', label: 'Cost', align: 'end' },
      { key: 'share', label: 'Share', align: 'end' },
    ],
    rows:
      remainder.length === 0
        ? rows
        : [
            ...rows,
            {
              id: '__other',
              cells: {
                service: `${String(remainder.length)} other services`,
                cost: other.toFormattedString(locale),
                share: formatPercent(other.ratioTo(report.total)),
              },
              muted: true,
            },
          ],
    caption: 'Top services by spend',
  };
}

/**
 * Spend per service as bars.
 *
 * The axis ticks are computed here, from the data, and shipped as text. The
 * browser is never asked what a sensible tick for $412.60 is, because answering
 * that needs the currency.
 */
export function toChartView(report: CostReport, options: ProjectionOptions = {}): ChartView {
  const locale = options.locale ?? 'en-US';
  const top = topServices(report, options.limit ?? DEFAULT_LIMIT);

  return {
    category: 'chart',
    kind: 'bar',
    series: [
      {
        id: 'spend',
        label: 'Spend',
        tone: 'primary',
        points: top.map((service) => ({
          x: service.service,
          y: service.amount.toApproximateNumber(),
          label: service.amount.toFormattedString(locale),
        })),
      },
    ],
    yTicks: ticksFor(report, locale),
  };
}

/**
 * Four evenly spaced ticks from zero to the largest bar.
 *
 * `toApproximateNumber` is safe here and only here: a tick position is a
 * coordinate, and the *text* beside it comes from `Money` with full precision.
 */
function ticksFor(report: CostReport, locale: string): ChartView['yTicks'] {
  const largest = report.services[0];
  if (largest === undefined || largest.amount.isZero()) return [];

  return [0, 0.25, 0.5, 0.75, 1].map((fraction) => {
    const scaled = largest.amount.multiplyBy(fraction);

    return {
      value: largest.amount.toApproximateNumber() * fraction,
      label: scaled.ok ? scaled.value.toFormattedString(locale) : '',
    };
  });
}

/**
 * A model-written summary as structured blocks.
 *
 * The summary arrives from the LLM as Markdown, because that is what the prompt
 * asks for and what the CLI prints. Parsing it into blocks **here** — on the
 * server, in the plugin — is what lets the browser render it without a Markdown
 * parser, and therefore without a path from model output to the DOM.
 */
export function toNarrativeView(
  summary: string,
  attribution: string | undefined,
  report: CostReport,
): NarrativeView {
  const blocks = parseSummaryBlocks(summary);
  const movement = totalMovement(report);

  return {
    category: 'narrative',
    blocks:
      movement === undefined
        ? blocks
        : [
            {
              kind: 'callout',
              tone: movement.sentiment === 'negative' ? 'warning' : 'success',
              text: `Spend moved ${movement.value} ${movement.comparedTo ?? ''}`.trim(),
            },
            ...blocks,
          ],
    ...(attribution === undefined ? {} : { attribution }),
  };
}

/** The rendered report, as a document with its Markdown attached for download. */
export function toDocumentView(
  report: CostReport,
  markdown: string,
  options: ProjectionOptions & { readonly downloadHref?: string } = {},
): DocumentView {
  const locale = options.locale ?? 'en-US';

  return {
    category: 'document',
    title: 'AWS Cost Report',
    subtitle: `${report.period.start} to ${report.period.end} · ${report.total.toFormattedString(locale)}`,
    blocks: parseSummaryBlocks(markdown),
    ...(options.downloadHref === undefined
      ? {}
      : {
          downloads: [
            { label: 'Markdown', href: options.downloadHref, mediaType: 'text/markdown' },
          ],
        }),
  };
}

/**
 * A deliberately small Markdown reader.
 *
 * It understands exactly what the weekly-cost prompt is instructed to emit —
 * headings, paragraphs and bullets — and nothing else. That is a feature: a
 * general Markdown parser would accept inline HTML, which is the one thing this
 * conversion exists to strip. Anything unrecognised becomes a paragraph, so text
 * is never silently dropped.
 */
export function parseSummaryBlocks(markdown: string): readonly NarrativeBlock[] {
  const blocks: NarrativeBlock[] = [];
  let paragraph: string[] = [];
  let bullets: string[] = [];

  const flushParagraph = (): void => {
    if (paragraph.length > 0) {
      blocks.push({ kind: 'paragraph', text: paragraph.join(' ').trim() });
      paragraph = [];
    }
  };

  const flushBullets = (): void => {
    if (bullets.length > 0) {
      blocks.push({ kind: 'list', ordered: false, items: bullets });
      bullets = [];
    }
  };

  for (const rawLine of markdown.split('\n')) {
    const line = rawLine.trim();

    if (line === '') {
      flushParagraph();
      flushBullets();
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading !== null) {
      flushParagraph();
      flushBullets();
      // Two levels only. A widget sits inside a card that already owns the
      // page's heading hierarchy, so deeper nesting has nowhere to go.
      blocks.push({
        kind: 'heading',
        level: (heading[1]?.length ?? 1) <= 2 ? 2 : 3,
        text: stripInlineMarkup(heading[2] ?? ''),
      });
      continue;
    }

    const bullet = /^[-*]\s+(.*)$/.exec(line);
    if (bullet !== null) {
      flushParagraph();
      bullets.push(stripInlineMarkup(bullet[1] ?? ''));
      continue;
    }

    // A table row from the rendered report: kept as text rather than parsed,
    // because the structured table already reaches the UI through `toTableView`.
    flushBullets();
    paragraph.push(stripInlineMarkup(line));
  }

  flushParagraph();
  flushBullets();

  return blocks;
}

/**
 * Removes emphasis markers.
 *
 * Not an escape and not a sanitiser — those would imply the output is markup.
 * The result is plain text that React renders as text, so `<script>` survives as
 * the literal characters a reader should see.
 */
function stripInlineMarkup(text: string): string {
  return text.replace(/\*\*(.+?)\*\*/g, '$1').replace(/(?<!\w)_(.+?)_(?!\w)/g, '$1');
}

/** Percentages, formatted once, here. */
function formatPercent(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

/** Movement per service, for a host that wants the deltas as their own table. */
export function toDeltaTableView(
  deltas: readonly CostDelta[],
  options: ProjectionOptions = {},
): TableView {
  const locale = options.locale ?? 'en-US';

  return {
    category: 'table',
    columns: [
      { key: 'service', label: 'Service', align: 'start', emphasis: true },
      { key: 'previous', label: 'Previous', align: 'end' },
      { key: 'current', label: 'Current', align: 'end' },
      { key: 'change', label: 'Change', align: 'end' },
    ],
    rows: deltas.map((delta) => ({
      id: delta.service,
      cells: {
        service: delta.service,
        previous: delta.previous.toFormattedString(locale),
        current: delta.current.toFormattedString(locale),
        // "new" rather than "∞%": a service that appeared this period has no
        // meaningful percentage, and the words are the actual finding.
        change: delta.isNew
          ? 'new'
          : `${delta.absoluteChange.isNegative() ? '' : '+'}${delta.absoluteChange.toFormattedString(locale)}`,
      },
    })),
    caption: 'Week-over-week movement',
  };
}
