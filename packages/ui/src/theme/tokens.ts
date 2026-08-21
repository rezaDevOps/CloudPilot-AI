import type { ViewSentiment, ViewTone, WidgetLayout } from '@cloudpilot/types';

/**
 * The only place a semantic role becomes a visual decision.
 *
 * A plugin says `tone: 'warning'` or `sentiment: 'negative'`; nothing outside
 * this file knows what those look like. A rebrand edits these maps and the CSS
 * variables in `styles.css`, and touches no component and no plugin.
 */

/** Tailwind classes per tone, by the surface the tone is applied to. */
export const TONE_TEXT: Readonly<Record<ViewTone, string>> = {
  primary: 'text-primary',
  accent: 'text-accent',
  neutral: 'text-text-muted',
  warning: 'text-warning',
  danger: 'text-negative',
  success: 'text-positive',
};

export const TONE_SOFT_SURFACE: Readonly<Record<ViewTone, string>> = {
  primary: 'bg-neutral-soft text-text',
  accent: 'bg-neutral-soft text-text',
  neutral: 'bg-neutral-soft text-text-muted',
  warning: 'bg-warning-soft text-warning',
  danger: 'bg-negative-soft text-negative',
  success: 'bg-positive-soft text-positive',
};

export const TONE_DOT: Readonly<Record<ViewTone, string>> = {
  primary: 'bg-primary',
  accent: 'bg-accent',
  neutral: 'bg-neutral',
  warning: 'bg-warning',
  danger: 'bg-negative',
  success: 'bg-positive',
};

/**
 * Chart stroke colours.
 *
 * Recharts needs a concrete colour rather than a class, so these read the same
 * CSS variables the utility classes do. One definition, two consumers — a theme
 * switch moves the chart with everything else, and there is no second palette to
 * keep in sync.
 */
export const TONE_STROKE: Readonly<Record<ViewTone, string>> = {
  primary: 'var(--cp-primary)',
  accent: 'var(--cp-accent)',
  neutral: 'var(--cp-neutral)',
  warning: 'var(--cp-warning)',
  danger: 'var(--cp-negative)',
  success: 'var(--cp-positive)',
};

export const SENTIMENT_TEXT: Readonly<Record<ViewSentiment, string>> = {
  positive: 'text-positive',
  negative: 'text-negative',
  neutral: 'text-text-muted',
};

/**
 * How much room each layout gets.
 *
 * Column spans on a twelve-column grid, plus the pixel height a chart needs —
 * Recharts must be told a number, and a number chosen per layout keeps a chart
 * proportionate instead of arbitrary.
 */
export interface LayoutMetrics {
  readonly columnSpan: string;
  readonly chartHeight: number;
  /** Rows shown before a table is truncated by the host. Advisory, not enforced. */
  readonly denseRows: number;
}

export const LAYOUT_METRICS: Readonly<Record<WidgetLayout, LayoutMetrics>> = {
  compact: {
    columnSpan: 'col-span-12 sm:col-span-6 lg:col-span-3',
    chartHeight: 120,
    denseRows: 3,
  },
  standard: {
    columnSpan: 'col-span-12 sm:col-span-6 lg:col-span-4',
    chartHeight: 180,
    denseRows: 5,
  },
  wide: { columnSpan: 'col-span-12 lg:col-span-8', chartHeight: 240, denseRows: 8 },
  full: { columnSpan: 'col-span-12', chartHeight: 300, denseRows: 12 },
};
