import { ConflictError, NotFoundError, ok, err } from '@cloudpilot/shared';
import type { CloudPilotError } from '@cloudpilot/shared';
import type { PluginId, Result, WidgetContent } from '@cloudpilot/types';

/**
 * How an operation's output becomes something a browser can paint.
 *
 * A widget names an operation; the operation returns a DTO; the design system
 * renders a `WidgetContent`. Something has to bridge the last gap, and that
 * something needs domain knowledge — it decides that rising spend reads as
 * `sentiment: 'negative'`, that `"412.60"` displays as `$412.60`, and which of a
 * report's many numbers belongs on a tile.
 *
 * That knowledge cannot live anywhere the platform can see it:
 *
 * - not in `@cloudpilot/ui`, which must not know what a cost is;
 * - not in the BFF, which must not import a plugin;
 * - not in the kernel, which must not know what any capability does.
 *
 * So the plugin **delivers** it, alongside the descriptors it already
 * contributes. The registry below stores functions it cannot interpret, keyed by
 * widget id, and hands one back when asked. No compile-time edge from the
 * platform to the plugin is created, which is the same property that makes
 * operations and events work.
 */
export interface WidgetProjection {
  /** Must match a registered `WidgetDescriptor.id`. */
  readonly widgetId: string;
  /**
   * Converts one operation output into display-ready content.
   *
   * Receives `unknown` because the platform genuinely does not know the shape —
   * the operation's own output schema has already validated it, and the plugin
   * that wrote both ends is the only party that can narrow it. Returning a
   * `Result` rather than throwing keeps a malformed payload a widget-level
   * failure instead of a dashboard-level one.
   */
  project(output: unknown): Result<WidgetContent, CloudPilotError>;
}

export interface RegisteredProjection {
  readonly pluginId: PluginId;
  readonly projection: WidgetProjection;
}

/**
 * Projections, by widget id.
 *
 * Deliberately a sibling of `WidgetRegistry` rather than a field on it. A
 * descriptor is data — serialisable, loggable, comparable, and safe to send to a
 * browser. A projection is a function, and merging the two would make the
 * descriptor unserialisable and tempt someone into shipping a closure to the
 * client.
 */
export class WidgetProjectionRegistry {
  readonly #projections = new Map<string, RegisteredProjection>();

  public get size(): number {
    return this.#projections.size;
  }

  public register(pluginId: PluginId, projection: WidgetProjection): Result<void, CloudPilotError> {
    const existing = this.#projections.get(projection.widgetId);
    if (existing !== undefined) {
      return err(
        new ConflictError('A projection for this widget is already registered', {
          context: {
            widget: projection.widgetId,
            existingPlugin: existing.pluginId,
            attemptedPlugin: pluginId,
          },
        }),
      );
    }

    this.#projections.set(projection.widgetId, { pluginId, projection });
    return ok(undefined);
  }

  public registerAll(
    pluginId: PluginId,
    projections: readonly WidgetProjection[],
  ): Result<void, CloudPilotError> {
    for (const projection of projections) {
      const result = this.register(pluginId, projection);
      if (!result.ok) return result;
    }
    return ok(undefined);
  }

  public get(widgetId: string): Result<WidgetProjection, CloudPilotError> {
    const found = this.#projections.get(widgetId);
    if (found === undefined) {
      // A widget with no projection would render an empty card forever, which
      // looks like a data problem and is actually a wiring problem.
      return err(
        new NotFoundError('No projection is registered for this widget', {
          context: { widget: widgetId },
        }),
      );
    }
    return ok(found.projection);
  }

  public has(widgetId: string): boolean {
    return this.#projections.has(widgetId);
  }

  public widgetIds(): readonly string[] {
    return [...this.#projections.keys()].sort();
  }
}
