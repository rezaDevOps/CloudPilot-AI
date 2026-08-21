/**
 * `@cloudpilot/types` — the root of the dependency graph.
 *
 * Contains type declarations only. The compiled output is an empty ES module,
 * so any package (including browser bundles) can depend on it at zero runtime
 * cost, and it can never participate in a dependency cycle.
 *
 * Runtime helpers that operate on these types live in `@cloudpilot/shared`.
 */

export type { Brand, Unbrand } from './brand.js';
export type { Err, Ok, Result, ResultError, ResultValue } from './result.js';
export type { JsonArray, JsonObject, JsonPrimitive, JsonSchema, JsonValue } from './json.js';
export type {
  AwsAccountId,
  AwsRegion,
  CorrelationId,
  CurrencyCode,
  Iso8601Date,
  Iso8601DateTime,
  Milliseconds,
  ModelAlias,
  Namespace,
  OperationId,
  PluginId,
  Seconds,
} from './primitives.js';
export type { Page, PageRequest, PageToken } from './pagination.js';
export type { CloudAccountRef, ProviderId, TenantContext, TenantId } from './tenant.js';
export type {
  Assert,
  DeepPartial,
  DeepReadonly,
  Equals,
  NonEmptyArray,
  Prettify,
  RequireAtLeastOne,
} from './utility.js';
export type {
  WidgetCategory,
  WidgetDescriptor,
  WidgetLayout,
  WidgetSlot,
  WidgetTheme,
} from './widget.js';
export type {
  ChartAxisTick,
  ChartPoint,
  ChartSeries,
  ChartView,
  DocumentDownload,
  DocumentView,
  MetricDelta,
  MetricView,
  NarrativeBlock,
  NarrativeView,
  PublicWidgetDescriptor,
  RenderedSlot,
  RenderedWidget,
  TableColumn,
  TableRow,
  TableView,
  TimelineEvent,
  TimelineView,
  ViewAlign,
  ViewSentiment,
  ViewTone,
  WidgetContent,
  WidgetStatus,
} from './widget-view.js';
