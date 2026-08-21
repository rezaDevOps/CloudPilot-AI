import type { ReportRendererPort } from '../application/ports.js';
import {
  largestIncreases,
  topServices,
  type CostDelta,
  type CostReport,
  type RankedServiceCost,
} from '../domain/cost-report.js';

export interface MarkdownRendererOptions {
  /** Services listed in the table. The tail is folded into an "other" row. */
  readonly topN?: number;
  /** Increases called out in the movement section. */
  readonly increasesShown?: number;
  readonly locale?: string;
}

const DEFAULT_TOP_N = 10;
const DEFAULT_INCREASES = 5;

/**
 * Renders a report as Markdown.
 *
 * Markdown because it serves three audiences from one artifact: an operator
 * reading a terminal, a browser rendering the Reports page, and the model that
 * writes the summary. Producing three formats would let them drift, and the
 * model would end up narrating something the human never saw.
 */
export class MarkdownReportRenderer implements ReportRendererPort {
  readonly #options: MarkdownRendererOptions;

  public constructor(options: MarkdownRendererOptions = {}) {
    this.#options = options;
  }

  public render(report: CostReport): string {
    const locale = this.#options.locale ?? 'en-US';
    const topN = this.#options.topN ?? DEFAULT_TOP_N;

    const sections = [
      this.#heading(report),
      this.#totals(report, locale),
      this.#servicesTable(report, topN, locale),
    ];

    if (report.deltas.length > 0) {
      sections.push(this.#movement(report, locale));
    }

    return `${sections.filter((section) => section.length > 0).join('\n\n')}\n`;
  }

  #heading(report: CostReport): string {
    // The end is exclusive, so the last day *covered* is the day before it —
    // a heading reading "28 Jul to 4 Aug" for a seven-day period would be
    // eight days by any reader's arithmetic.
    const lastDay = previousDay(report.period.end);
    return `# AWS Cost Report\n\n**${report.period.start} to ${lastDay}** (${String(report.period.lengthInDays)} days)`;
  }

  #totals(report: CostReport, locale: string): string {
    const lines = [
      '## Total spend',
      '',
      `**${report.total.toFormattedString(locale)}** across ${String(report.services.length)} service${report.services.length === 1 ? '' : 's'}`,
    ];

    if (report.containsEstimates) {
      // Worth stating plainly: a reader comparing this against an invoice needs
      // to know some figures are not final.
      lines.push('', '> Some figures are provider estimates and may still change.');
    }

    return lines.join('\n');
  }

  #servicesTable(report: CostReport, topN: number, locale: string): string {
    if (report.services.length === 0) {
      return '## Spend by service\n\nNo spend recorded for this period.';
    }

    const shown = topServices(report, topN);
    const rows = shown.map((service) => this.#serviceRow(service, locale));

    const remainder = report.services.slice(shown.length);
    if (remainder.length > 0) {
      // Folded rather than truncated: a table whose rows do not sum to the
      // stated total invites the reader to think the total is wrong.
      const other = remainder.reduce(
        (sum, service) => sum.add(service.amount),
        report.total.subtract(report.total),
      );

      rows.push(
        `| — | ${String(remainder.length)} other services | ${other.toFormattedString(locale)} | ${formatShare(other.ratioTo(report.total))} |`,
      );
    }

    return [
      '## Spend by service',
      '',
      '| # | Service | Cost | Share |',
      '| --: | --- | --: | --: |',
      ...rows,
    ].join('\n');
  }

  #serviceRow(service: RankedServiceCost, locale: string): string {
    return `| ${String(service.rank)} | ${service.service} | ${service.amount.toFormattedString(locale)} | ${formatShare(service.shareOfTotal)} |`;
  }

  #movement(report: CostReport, locale: string): string {
    const increases = largestIncreases(report, this.#options.increasesShown ?? DEFAULT_INCREASES);

    if (increases.length === 0) {
      return '## Week-over-week movement\n\nNo service increased its spend this period.';
    }

    return [
      '## Week-over-week movement',
      '',
      '| Service | Previous | Current | Change |',
      '| --- | --: | --: | --: |',
      ...increases.map((delta) => this.#deltaRow(delta, locale)),
    ].join('\n');
  }

  #deltaRow(delta: CostDelta, locale: string): string {
    const change = delta.isNew
      ? `${delta.absoluteChange.toFormattedString(locale)} (new)`
      : `${delta.absoluteChange.toFormattedString(locale)} (${formatShare(delta.relativeChange ?? 0, true)})`;

    return `| ${delta.service} | ${delta.previous.toFormattedString(locale)} | ${delta.current.toFormattedString(locale)} | ${change} |`;
  }
}

function formatShare(ratio: number, signed = false): string {
  const percent = ratio * 100;
  const sign = signed && percent > 0 ? '+' : '';
  return `${sign}${percent.toFixed(1)}%`;
}

/** The inclusive last day of a half-open range. */
function previousDay(exclusiveEnd: string): string {
  const parsed = Date.parse(`${exclusiveEnd}T00:00:00.000Z`);
  return new Date(parsed - 86_400_000).toISOString().slice(0, 10);
}
