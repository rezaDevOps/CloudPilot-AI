/**
 * `@cloudpilot/ui` — the CloudPilot design system.
 *
 * A **pure rendering library**. It turns a `RenderedWidget` — already resolved,
 * authorized, filtered and formatted by the server — into a React tree, and does
 * nothing else. It holds no business logic, performs no I/O, reads no
 * configuration and imports no plugin.
 *
 * Adding a capability to CloudPilot adds widgets, not components: a plugin
 * declares a widget of an existing category and this package already knows how
 * to draw it.
 *
 * The stylesheet is a separate export: `import '@cloudpilot/ui/styles.css'`.
 */

export { ThemeProvider, type ThemeProviderProps } from './theme/theme-provider.js';
export { LAYOUT_METRICS, type LayoutMetrics } from './theme/tokens.js';

export { WidgetCard, type WidgetCardProps } from './primitives/card.js';
export { DataTable, type DataTableProps } from './primitives/data-table.js';
export { NarrativeBlocks, type NarrativeBlocksProps } from './primitives/blocks.js';
export { EmptyState, ErrorState, LoadingState, type StateProps } from './primitives/states.js';

export { ChartWidget, type ChartWidgetProps } from './widgets/chart-widget.js';
export { DocumentWidget } from './widgets/document-widget.js';
export { MetricWidget } from './widgets/metric-widget.js';
export { NarrativeWidget } from './widgets/narrative-widget.js';
export { TableWidget } from './widgets/table-widget.js';
export { TimelineWidget } from './widgets/timeline-widget.js';

export { WidgetRenderer, type WidgetRendererProps } from './widget-renderer.js';
export { WidgetGrid, type WidgetGridProps } from './widget-grid.js';
