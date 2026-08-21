import { ConflictError, NotFoundError, ValidationError, err, ok } from '@cloudpilot/shared';
import type { CloudPilotError } from '@cloudpilot/shared';
import type {
  Assert,
  Equals,
  OperationId,
  PluginId,
  Result,
  WidgetCategory,
  WidgetDescriptor,
  WidgetLayout,
  WidgetSlot,
  WidgetTheme,
} from '@cloudpilot/types';
import { z } from 'zod';

/**
 * The widget runtime.
 *
 * A widget is **pure data**: a declaration of what should appear, where, for
 * whom, and where its data comes from. It contains no component, no markup and
 * no framework reference. `@cloudpilot/ui` owns every rendering decision and
 * binds a component per `category`.
 *
 * The *types* live in `@cloudpilot/types` so the design system can name a
 * category without depending on the plugin runtime. What lives here is the part
 * that needs a runtime: the value lists and the validation.
 */

// Re-exported so sibling modules have one place to import the vocabulary from,
// whether they need the type or the value list.
export type {
  WidgetCategory,
  WidgetDescriptor,
  WidgetLayout,
  WidgetSlot,
  WidgetTheme,
} from '@cloudpilot/types';

export const WIDGET_CATEGORIES = [
  'metric',
  'table',
  'chart',
  'narrative',
  'document',
  'timeline',
] as const;

export const WIDGET_LAYOUTS = ['compact', 'standard', 'wide', 'full'] as const;

export const WIDGET_THEMES = ['light', 'dark'] as const;

export const WIDGET_SLOTS = ['dashboard', 'reports', 'settings', 'chat'] as const;

/**
 * Pins each list to the union it enumerates.
 *
 * A member added to one and not the other is a compile error here, at the
 * definition, rather than a widget that validates in the kernel and has no
 * component in the design system.
 */
type _CategoriesMatch = Assert<Equals<WidgetCategory, (typeof WIDGET_CATEGORIES)[number]>>;
type _LayoutsMatch = Assert<Equals<WidgetLayout, (typeof WIDGET_LAYOUTS)[number]>>;
type _ThemesMatch = Assert<Equals<WidgetTheme, (typeof WIDGET_THEMES)[number]>>;
type _SlotsMatch = Assert<Equals<WidgetSlot, (typeof WIDGET_SLOTS)[number]>>;

export const widgetDescriptorSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/, 'Widget ids are lowercase and dot/dash separated'),
  version: z.number().int().positive(),
  title: z.string().min(1),
  description: z.string().min(1, 'A widget picker shows this; it cannot be empty'),
  category: z.enum(WIDGET_CATEGORIES),
  permissions: z.array(z.string()),
  supportedLayouts: z.array(z.enum(WIDGET_LAYOUTS)).min(1, 'A widget must support a layout'),
  supportedThemes: z.array(z.enum(WIDGET_THEMES)).min(1, 'A widget must support a theme'),
  slot: z.enum(WIDGET_SLOTS),
  operationId: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
  order: z.number().int().optional(),
  refreshIntervalSeconds: z.number().int().positive().optional(),
});

export interface RegisteredWidget {
  readonly pluginId: PluginId;
  readonly descriptor: WidgetDescriptor;
}

/** What a host is asking to render for. */
export interface WidgetQuery {
  readonly slot: WidgetSlot;
  readonly layout: WidgetLayout;
  readonly theme: WidgetTheme;
  /** Permissions the current viewer holds. */
  readonly grantedPermissions: readonly string[];
}

/**
 * The metadata-driven widget registry.
 *
 * Holds **no components and no rendering logic** — it answers "which widgets
 * apply here, for this viewer, at this size, in this theme?" from declared
 * metadata alone. `packages/ui` consumes the answer and binds a component per
 * category.
 *
 * Keeping it here rather than in the design system means the same filtering runs
 * server-side in the BFF and client-side in the browser. Filtering only in the
 * browser would ship a widget's existence — and its operation id — to a viewer
 * not permitted to see it.
 */
export class WidgetRegistry {
  readonly #widgets = new Map<string, RegisteredWidget>();

  public get size(): number {
    return this.#widgets.size;
  }

  /**
   * Registers a widget after validating its metadata.
   *
   * A duplicate id fails rather than overwriting: widget ids appear in
   * persisted user layouts, so letting a later plugin shadow an earlier one
   * would silently change what an existing dashboard displays.
   */
  public register(pluginId: PluginId, descriptor: WidgetDescriptor): Result<void, CloudPilotError> {
    const parsed = widgetDescriptorSchema.safeParse(descriptor);
    if (!parsed.success) {
      return err(
        new ValidationError('Widget metadata is invalid', {
          context: {
            widget: descriptor.id,
            plugin: pluginId,
            issues: parsed.error.issues.map(
              (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
            ),
          },
        }),
      );
    }

    const existing = this.#widgets.get(descriptor.id);
    if (existing !== undefined) {
      return err(
        new ConflictError('A widget with this id is already registered', {
          context: {
            widget: descriptor.id,
            existingPlugin: existing.pluginId,
            attemptedPlugin: pluginId,
          },
        }),
      );
    }

    this.#widgets.set(descriptor.id, { pluginId, descriptor });
    return ok(undefined);
  }

  public registerAll(
    pluginId: PluginId,
    descriptors: readonly WidgetDescriptor[],
  ): Result<void, CloudPilotError> {
    for (const descriptor of descriptors) {
      const result = this.register(pluginId, descriptor);
      if (!result.ok) return result;
    }
    return ok(undefined);
  }

  public get(id: string): Result<RegisteredWidget, CloudPilotError> {
    const found = this.#widgets.get(id);
    if (found === undefined) {
      return err(new NotFoundError('Unknown widget', { context: { widget: id } }));
    }
    return ok(found);
  }

  public all(): readonly RegisteredWidget[] {
    return [...this.#widgets.values()];
  }

  /**
   * The widgets that apply to a query, in display order.
   *
   * Every exclusion is driven by declared metadata: slot, granted permissions,
   * supported layout and supported theme. A widget that cannot render well at
   * the requested size is omitted rather than rendered badly.
   */
  public resolve(query: WidgetQuery): readonly RegisteredWidget[] {
    const granted = new Set(query.grantedPermissions);

    return this.all()
      .filter(({ descriptor }) => descriptor.slot === query.slot)
      .filter(({ descriptor }) =>
        descriptor.permissions.every((permission) => granted.has(permission)),
      )
      .filter(({ descriptor }) => descriptor.supportedLayouts.includes(query.layout))
      .filter(({ descriptor }) => descriptor.supportedThemes.includes(query.theme))
      .sort(
        (a, b) =>
          (a.descriptor.order ?? Number.MAX_SAFE_INTEGER) -
            (b.descriptor.order ?? Number.MAX_SAFE_INTEGER) ||
          a.descriptor.id.localeCompare(b.descriptor.id),
      );
  }

  /**
   * Every permission any registered widget requires.
   *
   * Lets a host resolve a viewer's grants once per request rather than per
   * widget, and lets an operator see what a dashboard would need.
   */
  public requiredPermissions(): readonly string[] {
    return [...new Set(this.all().flatMap(({ descriptor }) => descriptor.permissions))].sort();
  }

  /** Operations the resolved widgets will call, so a host can prefetch them. */
  public operationsFor(query: WidgetQuery): readonly OperationId[] {
    return [...new Set(this.resolve(query).map(({ descriptor }) => descriptor.operationId))];
  }
}
