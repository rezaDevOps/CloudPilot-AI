import type { JsonValue } from './json.js';
import type { OperationId } from './primitives.js';

/**
 * The widget taxonomy.
 *
 * These types live in `@cloudpilot/types` — the type-only root — rather than in
 * the kernel, because both sides of the boundary need them and only one side may
 * have runtime code. The kernel resolves widgets (permissions, layout, ordering)
 * and `@cloudpilot/ui` renders them; if the shared vocabulary lived in the
 * kernel, the design system would have to depend on the plugin runtime to name a
 * category, and a browser bundle would pull in the whole platform.
 *
 * The runtime companions — the value arrays and the Zod schemas — live in
 * `@cloudpilot/kernel`, which is where validation belongs.
 */

/**
 * What kind of thing a widget shows.
 *
 * Categories, not component names. A plugin declares intent — "this is a
 * metric" — and the design system decides how a metric looks. Naming a component
 * here would make every visual change a plugin change.
 */
export type WidgetCategory = 'metric' | 'table' | 'chart' | 'narrative' | 'document' | 'timeline';

/**
 * How much room a widget can work in.
 *
 * A widget declares what it *supports*, and the host picks from the intersection
 * with what a slot offers. A table that renders illegibly at `compact` is
 * omitted rather than placed badly.
 */
export type WidgetLayout = 'compact' | 'standard' | 'wide' | 'full';

export type WidgetTheme = 'light' | 'dark';

export type WidgetSlot = 'dashboard' | 'reports' | 'settings' | 'chat';

export interface WidgetDescriptor {
  /** Namespaced and stable: `finops.weekly-cost`. Appears in layout preferences. */
  readonly id: string;
  /**
   * Widget contract version.
   *
   * A monotonic integer, for the same reason prompts use one: a widget whose
   * params or output shape changes is a different widget, and a persisted user
   * layout referencing the old one must be recognisable as stale rather than
   * silently rendering wrong.
   */
  readonly version: number;
  readonly title: string;
  /** Shown in a widget picker and read by an operator deciding whether to add it. */
  readonly description: string;
  readonly category: WidgetCategory;
  /**
   * Permissions a viewer needs.
   *
   * Checked before the widget is offered *or* rendered, so a viewer without cost
   * access never sees a spend tile — not even an empty or errored one, which
   * would itself disclose that the capability exists.
   */
  readonly permissions: readonly string[];
  readonly supportedLayouts: readonly WidgetLayout[];
  readonly supportedThemes: readonly WidgetTheme[];
  readonly slot: WidgetSlot;
  /** Where the widget's data comes from. Always an operation, never a direct call. */
  readonly operationId: OperationId;
  readonly params?: Readonly<Record<string, JsonValue>>;
  /** Lower sorts earlier within a slot. */
  readonly order?: number;
  /** Absent means the widget does not poll. */
  readonly refreshIntervalSeconds?: number;
}
