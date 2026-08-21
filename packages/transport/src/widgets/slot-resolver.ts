import type {
  LoggerPort,
  Principal,
  WidgetProjectionRegistry,
  WidgetRegistry,
} from '@cloudpilot/kernel';
import type { CloudPilotError } from '@cloudpilot/shared';
import type {
  CorrelationId,
  JsonValue,
  OperationId,
  PublicWidgetDescriptor,
  RenderedSlot,
  RenderedWidget,
  TenantContext,
  WidgetDescriptor,
  WidgetLayout,
  WidgetSlot,
  WidgetTheme,
} from '@cloudpilot/types';

import type { OperationDispatcher } from '../core/dispatcher.js';
import { toProblemDetails } from '../core/problem.js';

/**
 * Turns "this viewer, this slot" into widgets a browser can paint.
 *
 * ```
 * resolve  →  plan  →  dispatch  →  project  →  isolate failures
 * ```
 *
 * This lives in the transport layer rather than in a BFF for two reasons. It is
 * entirely generic — nothing here knows what a cost is — and putting it in the
 * web application would make that application a second place where authorization
 * outcomes and operation results are combined. A future GraphQL or mobile BFF
 * gets it unchanged.
 *
 * It decides nothing about permissions. `WidgetRegistry.resolve()` applies the
 * grants it is given, and those grants were established upstream by
 * authentication and authorization. What this class adds is the part that
 * needs the dispatcher: calling each operation once, projecting per widget, and
 * making sure one failure costs one tile.
 */
export interface SlotResolverDependencies {
  readonly widgets: WidgetRegistry;
  readonly projections: WidgetProjectionRegistry;
  readonly dispatcher: OperationDispatcher;
  readonly logger: LoggerPort;
}

export interface SlotRequest {
  readonly slot: WidgetSlot;
  /**
   * The sizes this slot can offer, best first.
   *
   * Each widget is given the first offered layout it declares support for, so a
   * dashboard can mix a compact tile with a wide chart from one request. A
   * widget supporting none of them is omitted rather than placed badly — the
   * same rule `WidgetRegistry` already applies, generalised from one layout to
   * an ordered set.
   */
  readonly layouts: readonly WidgetLayout[];
  readonly theme: WidgetTheme;
  readonly principal: Principal;
  readonly tenant?: TenantContext;
  /**
   * Permissions the viewer holds, resolved upstream.
   *
   * Passed in rather than derived here: deciding what a principal may do is an
   * authorization concern, and this class applies decisions rather than making
   * them.
   */
  readonly grantedPermissions: readonly string[];
  readonly correlationId?: CorrelationId;
}

/** One operation call, and the widgets waiting on it. */
interface PlanEntry {
  readonly operationId: OperationId;
  readonly params: Readonly<Record<string, JsonValue>>;
  readonly widgets: readonly PlannedWidget[];
}

interface PlannedWidget {
  readonly descriptor: WidgetDescriptor;
  readonly layout: WidgetLayout;
}

export class SlotResolver {
  readonly #deps: SlotResolverDependencies;

  public constructor(deps: SlotResolverDependencies) {
    this.#deps = deps;
  }

  public async resolve(request: SlotRequest): Promise<RenderedSlot> {
    const planned = this.#plan(request);

    // Entries run concurrently: they are independent queries, and a dashboard
    // that fetched them in series would be as slow as the sum of its tiles.
    const results = await Promise.all(
      planned.map(async (entry) => ({ entry, outcome: await this.#dispatch(entry, request) })),
    );

    const widgets = results.flatMap(({ entry, outcome }) =>
      entry.widgets.map((planned) => this.#render(planned, outcome)),
    );

    // Re-sorted after the flatMap: widgets were grouped by operation to
    // deduplicate calls, and grouping is not display order.
    return { widgets: [...widgets].sort(byDisplayOrder) };
  }

  /**
   * Groups resolved widgets by the call they need.
   *
   * The FinOps dashboard is five widgets over one operation with three distinct
   * parameter sets. Dispatching per widget would bill Cost Explorer five times
   * for three answers — which is why the plan exists and why the key includes
   * the parameters rather than only the operation id.
   */
  #plan(request: SlotRequest): readonly PlanEntry[] {
    const chosen = new Map<string, PlannedWidget>();

    for (const layout of request.layouts) {
      const resolved = this.#deps.widgets.resolve({
        slot: request.slot,
        layout,
        theme: request.theme,
        grantedPermissions: request.grantedPermissions,
      });

      for (const { descriptor } of resolved) {
        // First offered layout wins: the list is in preference order, so a later
        // pass must not downgrade a widget already placed.
        if (!chosen.has(descriptor.id)) chosen.set(descriptor.id, { descriptor, layout });
      }
    }

    const entries = new Map<
      string,
      { entry: Omit<PlanEntry, 'widgets'>; widgets: PlannedWidget[] }
    >();

    for (const planned of chosen.values()) {
      const params = planned.descriptor.params ?? {};
      const key = `${planned.descriptor.operationId}:${canonicalise(params)}`;

      const existing = entries.get(key);
      if (existing === undefined) {
        entries.set(key, {
          entry: { operationId: planned.descriptor.operationId, params },
          widgets: [planned],
        });
        continue;
      }

      existing.widgets.push(planned);
    }

    return [...entries.values()].map(({ entry, widgets }) => ({ ...entry, widgets }));
  }

  async #dispatch(
    entry: PlanEntry,
    request: SlotRequest,
  ): Promise<
    | { readonly output: unknown }
    | { readonly error: CloudPilotError; readonly correlationId: CorrelationId }
  > {
    const result = await this.#deps.dispatcher.dispatch({
      operationId: entry.operationId,
      input: entry.params,
      principal: request.principal,
      transport: 'rest',
      ...(request.tenant === undefined ? {} : { tenant: request.tenant }),
      ...(request.correlationId === undefined ? {} : { correlationId: request.correlationId }),
    });

    if (result.ok) return { output: result.value.output };

    // Logged once per failed call rather than once per affected widget: four
    // tiles backed by one operation are one incident, not four.
    this.#deps.logger.warn('Widget data could not be loaded', {
      operation: entry.operationId,
      errorCode: result.error.code,
      widgets: entry.widgets.map((widget) => widget.descriptor.id),
    });

    return {
      error: result.error,
      correlationId: request.correlationId ?? ('unknown' as CorrelationId),
    };
  }

  /**
   * Builds one widget, converting any failure into a rendered failure.
   *
   * Nothing here throws. A dashboard where one broken tile blanks the page is
   * worse than one where a tile says it is unavailable, and the difference is
   * entirely in this method.
   */
  #render(
    planned: PlannedWidget,
    outcome:
      | { readonly output: unknown }
      | { readonly error: CloudPilotError; readonly correlationId: CorrelationId },
  ): RenderedWidget {
    const base = { descriptor: toPublic(planned.descriptor), layout: planned.layout } as const;

    if ('error' in outcome) {
      return { ...base, status: 'error', ...safeFailure(outcome.error, outcome.correlationId) };
    }

    const projection = this.#deps.projections.get(planned.descriptor.id);
    if (!projection.ok) {
      // A widget with no projection is a wiring mistake, not a data problem.
      // Loud in the logs, unremarkable on screen.
      this.#deps.logger.error('Widget has no registered projection', projection.error, {
        widget: planned.descriptor.id,
      });
      return { ...base, status: 'error', message: 'This widget is unavailable.' };
    }

    const content = projection.value.project(outcome.output);
    if (!content.ok) {
      this.#deps.logger.warn('Widget projection failed', {
        widget: planned.descriptor.id,
        errorCode: content.error.code,
      });
      return { ...base, status: 'error', message: 'This data could not be displayed.' };
    }

    return { ...base, status: 'ready', content: content.value };
  }
}

/**
 * The client-facing description of a failure.
 *
 * Delegates to `toProblemDetails`, which already denies error context by
 * default, substitutes a safe title for server-fault codes and never echoes an
 * upstream message. That is the component that knows which internals — an ARN, a
 * table name, a policy rule id — must not cross, and duplicating the judgement
 * here is how the two would eventually disagree.
 */
function safeFailure(
  error: CloudPilotError,
  correlationId: CorrelationId,
): { readonly message: string; readonly correlationId: string } {
  const problem = toProblemDetails(error, correlationId);

  return {
    // The title, not the detail: a detail may name the operation, and an
    // operation id is a capability disclosure to a viewer who was denied.
    message: problem.status >= 500 ? 'This data could not be loaded.' : problem.title,
    correlationId,
  };
}

/**
 * Narrows a descriptor to what the browser may know.
 *
 * Field by field, never a spread. `permissions`, `operationId` and `params`
 * describe the authorization model and the call behind a tile; none of them
 * belongs in a page a viewer can read. Copying explicitly means a field added to
 * `WidgetDescriptor` tomorrow stays server-side until someone deliberately adds
 * it here.
 */
function toPublic(descriptor: WidgetDescriptor): PublicWidgetDescriptor {
  return {
    id: descriptor.id,
    version: descriptor.version,
    title: descriptor.title,
    description: descriptor.description,
    category: descriptor.category,
    ...(descriptor.order === undefined ? {} : { order: descriptor.order }),
    ...(descriptor.refreshIntervalSeconds === undefined
      ? {}
      : { refreshIntervalSeconds: descriptor.refreshIntervalSeconds }),
  };
}

function byDisplayOrder(a: RenderedWidget, b: RenderedWidget): number {
  return (
    (a.descriptor.order ?? Number.MAX_SAFE_INTEGER) -
      (b.descriptor.order ?? Number.MAX_SAFE_INTEGER) ||
    a.descriptor.id.localeCompare(b.descriptor.id)
  );
}

/** Key-sorted serialisation, so parameter order never splits one call into two. */
function canonicalise(value: JsonValue): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalise).join(',')}]`;

  const entries = Object.entries(value)
    .filter((entry): entry is [string, JsonValue] => entry[1] !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalise(entry)}`);

  return `{${entries.join(',')}}`;
}
