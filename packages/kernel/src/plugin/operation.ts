import type { CorrelationId, Iso8601DateTime, OperationId, TenantContext } from '@cloudpilot/types';
import type { ZodType } from 'zod';

import type { PortResult } from '../ports/common.js';
import type { LoggerPort } from '../ports/observability.js';
import type { Principal } from '../ports/security.js';
import type { TransportKind } from './manifest.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * Declarative surface metadata — data, never transport code.
 *
 * A plugin states how it wishes to appear; `@cloudpilot/transport` performs the
 * binding. Omitting a transport means the operation is simply not exposed
 * there, which is how a tool intended for agents stays off the public REST API.
 */
export interface TransportExposure {
  readonly mcp?: {
    readonly toolName: string;
    /** Signals to the model that the tool has no side effects. */
    readonly readOnlyHint: boolean;
    readonly destructiveHint?: boolean;
  };
  /** A hint. Absent → derived from `kind`: query → GET, command → POST. */
  readonly rest?: { readonly method: HttpMethod; readonly path: string };
  readonly cli?: { readonly command: string; readonly aliases?: readonly string[] };
  readonly graphql?: { readonly operation: 'query' | 'mutation'; readonly name: string };
}

export type AuthRequirement = 'required' | 'public';

export interface PolicyRequirement {
  readonly action: string;
  readonly resourceType?: string;
}

/**
 * Everything a handler receives about its caller.
 *
 * Deliberately absent: `req`, `res`, headers, cookies, `NextRequest`, sockets.
 * That absence is what makes framework-agnosticism structural rather than
 * aspirational — there is nothing protocol-shaped for an author to reach for,
 * so the same handler runs unchanged over REST, MCP, CLI and GraphQL.
 */
export interface OperationContext {
  readonly principal: Principal;
  /**
   * The estate this call operates on.
   *
   * Optional because a CLI run or an MCP tool call may have no tenant, and
   * because a plugin that ignores it must still compile. Kept separate from
   * `principal` for the reason `PrincipalContext` and `TenantContext` are
   * separate types: who is calling and what they are calling about are
   * different questions with different lifetimes.
   */
  readonly tenant?: TenantContext;
  readonly correlationId: CorrelationId;
  readonly logger: LoggerPort;
  /** Which transport dispatched this call. For audit only — never branch on it. */
  readonly transport: TransportKind;
  readonly locale?: string;
  /** Upstream deadline. Handlers should abandon work that cannot finish in time. */
  readonly deadline?: Iso8601DateTime;
}

/**
 * A callable unit of plugin behaviour, exposed over any number of transports.
 *
 * Replaces the earlier split between MCP "tools" and HTTP "routes", which were
 * two names for the same thing.
 */
export interface OperationDefinition<TInput = unknown, TOutput = unknown> {
  /** Namespaced and stable: `finops.reports.weekly.get`. Part of the public contract. */
  readonly id: OperationId;
  /** Also serves as the MCP tool description shown to the model, so write it for both audiences. */
  readonly summary: string;
  /** `query` is safe and idempotent; `command` mutates. Drives HTTP verb and GraphQL kind. */
  readonly kind: 'query' | 'command';

  readonly input: ZodType<TInput>;
  readonly output: ZodType<TOutput>;

  readonly auth: AuthRequirement;
  readonly policy?: PolicyRequirement;
  readonly exposure: TransportExposure;
  /**
   * Opt-in result caching, honoured only for `query` operations.
   *
   * Declared by the plugin because the plugin is the only layer that knows how
   * stale its data may safely be — Cost Explorer refreshes on the order of
   * hours, a live metric on the order of seconds. The platform decides *where*
   * the cache sits in the pipeline (after authorization, always); the plugin
   * decides *whether* and *for how long*.
   */
  readonly cache?: { readonly ttlSeconds: number };

  handle(input: TInput, context: OperationContext): PortResult<TOutput>;
}

/**
 * Preserves input and output types while producing the erased form that
 * `PluginRegistration.operations` holds.
 *
 * Without this, assigning a typed operation into `readonly OperationDefinition[]`
 * widens its generics and `handle`'s parameters collapse to `unknown` — so a
 * plugin author would lose type checking on exactly the code that most needs it.
 *
 * TypeScript permits the widening itself (method signatures are bivariant); what
 * makes it *safe at runtime* is an invariant the transport layer guarantees:
 * every dispatcher validates the incoming value against `definition.input`
 * before calling `handle`, so the argument really is `TInput` by the time the
 * handler runs. Nothing else may call `handle` directly.
 */
export function defineOperation<TInput, TOutput>(
  definition: OperationDefinition<TInput, TOutput>,
): OperationDefinition {
  return definition;
}

/**
 * Superseded by `WidgetDescriptor` in `./widget.js`.
 *
 * The original contribution carried only a widget kind and a title. Widgets are
 * now metadata-driven — they declare a version, a category, the permissions a
 * viewer needs, and the layouts and themes they support — so the host can
 * decide what to show, to whom, and at what size without rendering anything
 * first.
 */
export type { WidgetDescriptor as UiContribution } from './widget.js';
