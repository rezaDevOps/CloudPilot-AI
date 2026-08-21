import type { WidgetCategory, WidgetLayout } from './widget.js';

/**
 * Widget view models — what the browser is handed, and all it is handed.
 *
 * # The rule these types exist to enforce
 *
 * **The browser renders. It does not decide.** It never decides authorization,
 * visibility, capability, configuration or feature availability, and it never
 * derives a displayed value from a raw one.
 *
 * A view model is therefore **display-ready**: every string in it is exactly the
 * string that will be painted. Money arrives as `"$412.60"`, not as a scaled
 * `bigint` plus a currency code; a date arrives as `"2 Aug 2026"`, not as an
 * epoch. Formatting is a locale and configuration decision, and configuration is
 * a server concern.
 *
 * Two consequences that are easy to miss and expensive to get wrong:
 *
 * - **Sentiment is server-decided.** Whether a rise is good news depends on the
 *   domain — cost up is bad, savings up is good — and that is knowledge the
 *   design system must not contain. A widget says `sentiment: 'negative'`; the
 *   design system knows only which colour that is.
 * - **Narrative is structured, never markup.** Narrative content is largely
 *   model-generated. Handing the browser a string to interpret as Markdown or
 *   HTML would make an LLM's output an injection vector into the DOM. A block
 *   list is safe by construction: there is no syntax to escape, because there is
 *   no parser.
 *
 * The types are deliberately free of framework references: `@cloudpilot/ui`
 * binds one component per category, and nothing here knows that React exists.
 */

/** How a value should be read, once someone else has decided what it means. */
export type ViewSentiment = 'positive' | 'negative' | 'neutral';

/**
 * A semantic colour role.
 *
 * A tone, never a hex value. A plugin choosing `#7c3aed` would be making a
 * design decision from inside a business capability, and a rebrand would then
 * mean editing every plugin.
 */
export type ViewTone = 'primary' | 'accent' | 'neutral' | 'warning' | 'danger' | 'success';

export type ViewAlign = 'start' | 'end';

/* ── metric ─────────────────────────────────────────────────────────────── */

export interface MetricDelta {
  /** Display-ready, sign included: `"+26.4%"`. */
  readonly value: string;
  readonly direction: 'up' | 'down' | 'flat';
  /** Decided by the plugin, which is the only layer that knows what "up" means. */
  readonly sentiment: ViewSentiment;
  /** What the change is measured against: `"vs previous 7 days"`. */
  readonly comparedTo?: string;
}

export interface MetricView {
  readonly category: 'metric';
  /** The headline, already formatted: `"$814.40"`. */
  readonly value: string;
  readonly label: string;
  readonly caption?: string;
  readonly delta?: MetricDelta;
}

/* ── table ──────────────────────────────────────────────────────────────── */

export interface TableColumn {
  readonly key: string;
  readonly label: string;
  /** Numeric columns read better right-aligned; the server knows which are numeric. */
  readonly align: ViewAlign;
  /** Renders with more weight — typically the column the table is sorted by. */
  readonly emphasis?: boolean;
}

export interface TableRow {
  readonly id: string;
  /** Keyed by column key. Every value is a display-ready string. */
  readonly cells: Readonly<Record<string, string>>;
  /** De-emphasised — an aggregate "other services" row, for example. */
  readonly muted?: boolean;
}

export interface TableView {
  readonly category: 'table';
  readonly columns: readonly TableColumn[];
  readonly rows: readonly TableRow[];
  readonly caption?: string;
}

/* ── chart ──────────────────────────────────────────────────────────────── */

export interface ChartPoint {
  /** Category-axis value, already formatted: `"Mon"`, `"2 Aug"`. */
  readonly x: string;
  /**
   * The only raw number in the contract.
   *
   * A chart's shape *is* the numbers, so this one cannot be pre-formatted away.
   * Everything a viewer reads as text — ticks, tooltips — is supplied separately
   * and already formatted, so the browser still formats nothing.
   */
  readonly y: number;
  /** What a tooltip shows for this point: `"$412.60"`. */
  readonly label: string;
}

export interface ChartSeries {
  readonly id: string;
  readonly label: string;
  readonly tone: ViewTone;
  readonly points: readonly ChartPoint[];
}

export interface ChartAxisTick {
  readonly value: number;
  /** The text drawn at that position, already formatted: `"$400"`. */
  readonly label: string;
}

export interface ChartView {
  readonly category: 'chart';
  readonly kind: 'line' | 'bar' | 'area';
  readonly series: readonly ChartSeries[];
  readonly xAxisLabel?: string;
  readonly yAxisLabel?: string;
  /**
   * Explicit ticks, so the browser never formats an axis.
   *
   * Empty means "no value axis", which is what a sparkline wants.
   */
  readonly yTicks: readonly ChartAxisTick[];
}

/* ── narrative & document ───────────────────────────────────────────────── */

export type NarrativeBlock =
  | { readonly kind: 'heading'; readonly level: 2 | 3; readonly text: string }
  | { readonly kind: 'paragraph'; readonly text: string }
  | { readonly kind: 'list'; readonly ordered: boolean; readonly items: readonly string[] }
  | { readonly kind: 'callout'; readonly tone: ViewTone; readonly text: string }
  | {
      readonly kind: 'table';
      readonly columns: readonly TableColumn[];
      readonly rows: readonly TableRow[];
    };

export interface NarrativeView {
  readonly category: 'narrative';
  readonly blocks: readonly NarrativeBlock[];
  /** Attribution for model-generated prose: `"claude-sonnet · prompt v1"`. */
  readonly attribution?: string;
}

export interface DocumentDownload {
  readonly label: string;
  readonly href: string;
  readonly mediaType: string;
}

export interface DocumentView {
  readonly category: 'document';
  readonly title: string;
  readonly subtitle?: string;
  readonly blocks: readonly NarrativeBlock[];
  readonly downloads?: readonly DocumentDownload[];
}

/* ── timeline ───────────────────────────────────────────────────────────── */

export interface TimelineEvent {
  readonly id: string;
  /** Display-ready: `"2 Aug, 14:03"`. */
  readonly timestamp: string;
  readonly title: string;
  readonly description?: string;
  readonly tone: ViewTone;
}

export interface TimelineView {
  readonly category: 'timeline';
  readonly events: readonly TimelineEvent[];
}

/* ── the envelope ───────────────────────────────────────────────────────── */

/**
 * The union the design system switches on.
 *
 * Each member carries its own `category` discriminant, so a renderer never has
 * to trust the descriptor and agreement between the two is checked once, at the
 * seam, rather than assumed at every call site.
 */
export type WidgetContent =
  MetricView | TableView | ChartView | NarrativeView | DocumentView | TimelineView;

/**
 * Why a widget looks the way it does.
 *
 * Supplied by the host, never inferred in the browser. `loading` is the state a
 * host passes while its own request is in flight; the design system renders
 * whichever status it is handed and never computes one.
 */
export type WidgetStatus = 'ready' | 'loading' | 'empty' | 'error';

/**
 * The part of a widget's identity the browser is allowed to know.
 *
 * Deliberately **not** `WidgetDescriptor`. A descriptor carries `permissions`,
 * `operationId` and `params` — the authorization model and the shape of the
 * call behind the tile — none of which a presentation layer needs and all of
 * which describe capabilities to anyone reading the page source.
 *
 * It is an allow-list rather than an `Omit<WidgetDescriptor, …>`: a field added
 * to the descriptor tomorrow is excluded from the browser by default, and
 * including it becomes a deliberate edit here. The opposite default is how a
 * leak arrives silently.
 */
export interface PublicWidgetDescriptor {
  readonly id: string;
  readonly version: number;
  readonly title: string;
  readonly description: string;
  readonly category: WidgetCategory;
  readonly order?: number;
  /** Absent means the widget does not poll. Retained for a future refresh path. */
  readonly refreshIntervalSeconds?: number;
}

/**
 * One widget, resolved and ready to paint.
 *
 * Reaching the browser at all means the viewer is authorized to see it: the
 * kernel's `WidgetRegistry` has already filtered by permission, slot, layout and
 * theme server-side. Nothing here can express a permission — the descriptor is
 * narrowed to `PublicWidgetDescriptor` on the way out — because a client that
 * received one could be tempted to enforce it, and a client-side permission
 * check is a suggestion rather than a control.
 */
export interface RenderedWidget {
  readonly descriptor: PublicWidgetDescriptor;
  readonly status: WidgetStatus;
  /** Chosen by the host from the widget's supported layouts. */
  readonly layout: WidgetLayout;
  /** Present exactly when `status` is `ready`. */
  readonly content?: WidgetContent;
  /**
   * Shown when `status` is `error` or `empty`.
   *
   * Server-authored prose for a human. Never an error code, a stack or an
   * upstream message: a widget is a surface a customer sees.
   */
  readonly message?: string;
  /** Display-ready freshness stamp: `"updated 2 minutes ago"`. */
  readonly updatedAt?: string;
  /**
   * The request that produced this widget.
   *
   * Safe to disclose — it is a UUID the platform generated — and it is the only
   * thread between what a user can see and what an operator can find. Present on
   * failures so a support conversation starts with an identifier instead of a
   * screenshot; the diagnostic detail it points at never leaves the server.
   */
  readonly correlationId?: string;
}

/** A resolved slot: what to render, in the order to render it. */
export interface RenderedSlot {
  readonly widgets: readonly RenderedWidget[];
}
