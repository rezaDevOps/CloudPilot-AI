import type {
  ChartSeries,
  ChartView,
  DocumentView,
  MetricView,
  NarrativeView,
  OperationId,
  RenderedWidget,
  TableView,
  TimelineView,
  WidgetCategory,
  WidgetDescriptor,
  WidgetLayout,
  WidgetTheme,
} from '@cloudpilot/types';

/**
 * The story catalogue.
 *
 * A story is **pure data**: a `RenderedWidget` exactly as a server would send
 * it, plus the theme to render it in. No JSX, no framework, no decorators.
 *
 * That matters because the catalogue is the single source of truth for the whole
 * quality chain the design system is held to:
 *
 * ```
 *   widget  →  story  →  DOM test  →  screenshot test
 * ```
 *
 * The jsdom suite, the Playwright visual suite and the Storybook workbench all
 * enumerate *this array*. Adding a state to a widget adds a story, and the story
 * is immediately covered by a structural test and a pixel baseline — there is no
 * second place to remember to update, because a story that only some of the
 * three could read would defeat the point.
 *
 * Fixtures are hand-written rather than generated from a plugin. `@cloudpilot/ui`
 * must not import a plugin, and a design system whose test data came from one
 * capability would quietly acquire that capability's assumptions.
 */

export interface WidgetStory {
  /** Stable, filename-safe: it names the screenshot baseline on disk. */
  readonly id: string;
  readonly name: string;
  readonly category: WidgetCategory;
  readonly theme: WidgetTheme;
  readonly widget: RenderedWidget;
  /** Pixel width the story is rendered at, so a baseline is reproducible. */
  readonly width: number;
}

function descriptor(
  id: string,
  title: string,
  category: WidgetCategory,
  layouts: readonly WidgetLayout[],
): WidgetDescriptor {
  return {
    id,
    version: 1,
    title,
    description: `Fixture descriptor for the ${category} category`,
    category,
    permissions: ['demo.read'],
    supportedLayouts: layouts,
    supportedThemes: ['light', 'dark'],
    slot: 'dashboard',
    operationId: 'demo.read' as OperationId,
  };
}

/* ── content fixtures ───────────────────────────────────────────────────── */

const metric: MetricView = {
  category: 'metric',
  value: '$814.40',
  label: 'Total spend',
  caption: 'across 12 services',
  delta: {
    value: '+26.4%',
    direction: 'up',
    sentiment: 'negative',
    comparedTo: 'vs previous 7 days',
  },
};

/**
 * The same shape with the opposite sentiment.
 *
 * Kept as its own story because it is the one thing about a metric that a
 * component must never work out for itself: the arrow points up in both, and
 * only the colour differs.
 */
const metricPositive: MetricView = {
  category: 'metric',
  value: '$212.10',
  label: 'Savings realised',
  caption: 'from rightsizing',
  delta: { value: '+18.2%', direction: 'up', sentiment: 'positive', comparedTo: 'vs last month' },
};

const metricFlat: MetricView = {
  category: 'metric',
  value: '$0.00',
  label: 'Untagged spend',
  delta: { value: '0.0%', direction: 'flat', sentiment: 'neutral' },
};

const table: TableView = {
  category: 'table',
  columns: [
    { key: 'service', label: 'Service', align: 'start', emphasis: true },
    { key: 'cost', label: 'Cost', align: 'end' },
    { key: 'share', label: 'Share', align: 'end' },
  ],
  rows: [
    { id: 'ec2', cells: { service: 'Amazon EC2', cost: '$412.60', share: '50.7%' } },
    { id: 'rds', cells: { service: 'Amazon RDS', cost: '$198.30', share: '24.3%' } },
    { id: 's3', cells: { service: 'Amazon S3', cost: '$78.04', share: '9.6%' } },
    {
      id: 'other',
      cells: { service: '9 other services', cost: '$125.46', share: '15.4%' },
      muted: true,
    },
  ],
  caption: 'Top services by spend',
};

const emptyTable: TableView = { ...table, rows: [] };

const currentWeek: ChartSeries = {
  id: 'current',
  label: 'This week',
  tone: 'primary',
  points: [
    { x: 'Mon', y: 96.2, label: '$96.20' },
    { x: 'Tue', y: 118.4, label: '$118.40' },
    { x: 'Wed', y: 131.9, label: '$131.90' },
    { x: 'Thu', y: 108.7, label: '$108.70' },
    { x: 'Fri', y: 142.3, label: '$142.30' },
    { x: 'Sat', y: 111.5, label: '$111.50' },
    { x: 'Sun', y: 105.4, label: '$105.40' },
  ],
};

const previousWeek: ChartSeries = {
  id: 'previous',
  label: 'Previous week',
  tone: 'neutral',
  points: [
    { x: 'Mon', y: 88.1, label: '$88.10' },
    { x: 'Tue', y: 92.6, label: '$92.60' },
    { x: 'Wed', y: 101.2, label: '$101.20' },
    { x: 'Thu', y: 97.8, label: '$97.80' },
    { x: 'Fri', y: 112.4, label: '$112.40' },
    { x: 'Sat', y: 94.9, label: '$94.90' },
    { x: 'Sun', y: 89.3, label: '$89.30' },
  ],
};

const chart: ChartView = {
  category: 'chart',
  kind: 'line',
  series: [currentWeek, previousWeek],
  yAxisLabel: 'USD',
  yTicks: [
    { value: 0, label: '$0' },
    { value: 50, label: '$50' },
    { value: 100, label: '$100' },
    { value: 150, label: '$150' },
  ],
};

const barChart: ChartView = { ...chart, kind: 'bar', series: [currentWeek] };

/** No value axis at all — the sparkline case the empty tick list exists for. */
const sparkline: ChartView = { ...chart, kind: 'area', yTicks: [], series: [currentWeek] };

const narrative: NarrativeView = {
  category: 'narrative',
  blocks: [
    { kind: 'heading', level: 2, text: 'Biggest spending' },
    {
      kind: 'paragraph',
      text: 'Amazon EC2 dominates the period at $412.60, just over half of all spend. Amazon RDS follows at $198.30.',
    },
    { kind: 'heading', level: 3, text: 'Optimisation opportunities' },
    {
      kind: 'list',
      ordered: false,
      items: [
        'Check for instances launched during the period that were meant to be short-lived.',
        'Steady RDS spend of this size is a candidate for a savings plan.',
      ],
    },
    { kind: 'callout', tone: 'warning', text: 'Spend rose 26.4% week over week.' },
  ],
  attribution: 'claude-sonnet · weekly-cost-summary v1',
};

/**
 * Prose containing what would be markup if anything here parsed markup.
 *
 * The screenshot for this story is the proof that it does not: the angle
 * brackets appear as text.
 */
const narrativeWithMarkupLikeText: NarrativeView = {
  category: 'narrative',
  blocks: [
    {
      kind: 'paragraph',
      text: 'The model wrote: <script>alert(1)</script> and **bold** and <b>bold</b>.',
    },
  ],
};

const document: DocumentView = {
  category: 'document',
  title: 'AWS Cost Report',
  subtitle: '2 Aug to 8 Aug 2026',
  blocks: [
    { kind: 'paragraph', text: 'Total spend was $814.40 across 12 services.' },
    {
      kind: 'table',
      columns: [
        { key: 'service', label: 'Service', align: 'start', emphasis: true },
        { key: 'cost', label: 'Cost', align: 'end' },
      ],
      rows: [
        { id: 'ec2', cells: { service: 'Amazon EC2', cost: '$412.60' } },
        { id: 'rds', cells: { service: 'Amazon RDS', cost: '$198.30' } },
      ],
    },
  ],
  downloads: [{ label: 'Markdown', href: '/reports/weekly.md', mediaType: 'text/markdown' }],
};

const timeline: TimelineView = {
  category: 'timeline',
  events: [
    { id: 'e1', timestamp: '2 Aug, 03:00', title: 'Weekly report generated', tone: 'neutral' },
    {
      id: 'e2',
      timestamp: '4 Aug, 11:42',
      title: 'EC2 spend spike',
      description: 'Daily spend rose 31% against the trailing average.',
      tone: 'danger',
    },
    { id: 'e3', timestamp: '6 Aug, 09:15', title: 'Rightsizing applied', tone: 'success' },
  ],
};

/* ── the catalogue ──────────────────────────────────────────────────────── */

function story(
  id: string,
  name: string,
  widget: Omit<RenderedWidget, 'descriptor'> & { readonly descriptor: WidgetDescriptor },
  options: { readonly theme?: WidgetTheme; readonly width?: number } = {},
): WidgetStory {
  return {
    id,
    name,
    category: widget.descriptor.category,
    theme: options.theme ?? 'light',
    widget,
    width: options.width ?? 380,
  };
}

export const STORIES: readonly WidgetStory[] = [
  story('metric-negative', 'Metric — rise read as bad news', {
    descriptor: descriptor('demo.metric', 'Weekly Cost', 'metric', ['compact', 'standard']),
    status: 'ready',
    layout: 'standard',
    content: metric,
    updatedAt: 'updated 4 minutes ago',
  }),
  story('metric-positive', 'Metric — rise read as good news', {
    descriptor: descriptor('demo.metric', 'Savings', 'metric', ['compact', 'standard']),
    status: 'ready',
    layout: 'standard',
    content: metricPositive,
  }),
  story('metric-flat', 'Metric — no movement', {
    descriptor: descriptor('demo.metric', 'Untagged Spend', 'metric', ['compact']),
    status: 'ready',
    layout: 'compact',
    content: metricFlat,
  }),
  story(
    'metric-dark',
    'Metric — dark theme',
    {
      descriptor: descriptor('demo.metric', 'Weekly Cost', 'metric', ['standard']),
      status: 'ready',
      layout: 'standard',
      content: metric,
    },
    { theme: 'dark' },
  ),
  story('metric-loading', 'Metric — loading', {
    descriptor: descriptor('demo.metric', 'Weekly Cost', 'metric', ['standard']),
    status: 'loading',
    layout: 'standard',
  }),
  story('metric-error', 'Metric — unavailable', {
    descriptor: descriptor('demo.metric', 'Weekly Cost', 'metric', ['standard']),
    status: 'error',
    layout: 'standard',
    message: 'Cost data could not be loaded for this period.',
  }),
  story('metric-empty', 'Metric — nothing to show', {
    descriptor: descriptor('demo.metric', 'Weekly Cost', 'metric', ['standard']),
    status: 'empty',
    layout: 'standard',
    message: 'No spend recorded in this period.',
  }),

  story(
    'table-ready',
    'Table — ranked rows',
    {
      descriptor: descriptor('demo.table', 'Top Services', 'table', ['wide']),
      status: 'ready',
      layout: 'wide',
      content: table,
    },
    { width: 560 },
  ),
  story(
    'table-empty',
    'Table — no rows',
    {
      descriptor: descriptor('demo.table', 'Top Services', 'table', ['wide']),
      status: 'ready',
      layout: 'wide',
      content: emptyTable,
    },
    { width: 560 },
  ),
  story(
    'table-dark',
    'Table — dark theme',
    {
      descriptor: descriptor('demo.table', 'Top Services', 'table', ['wide']),
      status: 'ready',
      layout: 'wide',
      content: table,
    },
    { theme: 'dark', width: 560 },
  ),

  story(
    'chart-line',
    'Chart — two series with a value axis',
    {
      descriptor: descriptor('demo.chart', 'Cost Trend', 'chart', ['wide']),
      status: 'ready',
      layout: 'wide',
      content: chart,
    },
    { width: 560 },
  ),
  story(
    'chart-bar',
    'Chart — bars',
    {
      descriptor: descriptor('demo.chart', 'Daily Spend', 'chart', ['wide']),
      status: 'ready',
      layout: 'wide',
      content: barChart,
    },
    { width: 560 },
  ),
  story(
    'chart-sparkline',
    'Chart — area with no value axis',
    {
      descriptor: descriptor('demo.chart', 'Trend', 'chart', ['compact']),
      status: 'ready',
      layout: 'compact',
      content: sparkline,
    },
    { width: 320 },
  ),
  story(
    'chart-dark',
    'Chart — dark theme',
    {
      descriptor: descriptor('demo.chart', 'Cost Trend', 'chart', ['wide']),
      status: 'ready',
      layout: 'wide',
      content: chart,
    },
    { theme: 'dark', width: 560 },
  ),

  story(
    'narrative-ready',
    'Narrative — model-generated summary',
    {
      descriptor: descriptor('demo.narrative', 'AI Insights', 'narrative', ['wide']),
      status: 'ready',
      layout: 'wide',
      content: narrative,
    },
    { width: 560 },
  ),
  story(
    'narrative-markup-like-text',
    'Narrative — markup rendered as text',
    {
      descriptor: descriptor('demo.narrative', 'AI Insights', 'narrative', ['wide']),
      status: 'ready',
      layout: 'wide',
      content: narrativeWithMarkupLikeText,
    },
    { width: 560 },
  ),

  story(
    'document-ready',
    'Document — report with a download',
    {
      descriptor: descriptor('demo.document', 'Weekly Report', 'document', ['full']),
      status: 'ready',
      layout: 'full',
      content: document,
    },
    { width: 640 },
  ),

  story(
    'timeline-ready',
    'Timeline — events by tone',
    {
      descriptor: descriptor('demo.timeline', 'Activity', 'timeline', ['standard']),
      status: 'ready',
      layout: 'standard',
      content: timeline,
    },
    { width: 420 },
  ),
];

/** Every category the catalogue covers, for the completeness test. */
export const STORY_CATEGORIES: readonly WidgetCategory[] = [
  ...new Set(STORIES.map((entry) => entry.category)),
];
