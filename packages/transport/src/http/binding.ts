import type { OperationDefinition, Principal } from '@cloudpilot/kernel';
import type { CorrelationId, JsonValue, TenantContext } from '@cloudpilot/types';

import type { OperationDispatcher } from '../core/dispatcher.js';
import { toProblemDetails } from '../core/problem.js';
import type { OperationRegistry } from '../core/registry.js';

/**
 * A framework-free HTTP request.
 *
 * Deliberately not `Request`, `NextRequest` or `express.Request`. Keeping the
 * binding framework-free means `apps/web` adapts a Next.js route handler to
 * *this* in a few lines, and a future Fastify or Lambda entry point does the
 * same — rather than this package being rewritten per host.
 */
export interface HttpRequest {
  readonly method: string;
  /** Path after the plugin mount point, e.g. `/reports/weekly`. */
  readonly path: string;
  readonly query: Readonly<Record<string, string | readonly string[]>>;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: unknown;
  /** Resolved by the host's auth layer before dispatch. */
  readonly principal?: Principal;
  /**
   * Resolved by the host's tenant layer before dispatch.
   *
   * Threaded, never derived: a tenant read from a header here would let a caller
   * choose the estate its query runs against.
   */
  readonly tenant?: TenantContext;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: JsonValue;
}

export interface HttpBindingOptions {
  readonly registry: OperationRegistry;
  readonly dispatcher: OperationDispatcher;
}

interface Route {
  readonly method: string;
  readonly path: string;
  readonly operation: OperationDefinition;
}

const CORRELATION_HEADER = 'x-correlation-id';

/**
 * Builds a route table from the registry.
 *
 * Paths are derived from declared exposure, falling back to the operation id
 * when none was given. `kind` supplies the verb when unstated: a `query` is
 * safe and idempotent, so it maps to GET; a `command` mutates, so it maps to
 * POST. Deriving rather than requiring these keeps the common case declaration-free
 * while still allowing a plugin to pick a specific shape.
 */
export function buildRoutes(registry: OperationRegistry): readonly Route[] {
  return registry.forTransport('rest').map(({ operation }) => {
    const exposure = operation.exposure.rest;

    return {
      method: exposure?.method ?? (operation.kind === 'query' ? 'GET' : 'POST'),
      path: normalize(exposure?.path ?? `/${operation.id.split('.').slice(1).join('/')}`),
      operation,
    };
  });
}

/**
 * Creates a request handler for one plugin's operations.
 *
 * The handler is generic across every plugin; `apps/web` mounts it once behind
 * a catch-all route, so adding a capability adds endpoints without touching the
 * web application.
 */
export function createHttpHandler(
  options: HttpBindingOptions,
): (request: HttpRequest) => Promise<HttpResponse> {
  const routes = buildRoutes(options.registry);

  return async (request: HttpRequest): Promise<HttpResponse> => {
    const path = normalize(request.path);
    const matches = routes.filter((route) => route.path === path);

    if (matches.length === 0) {
      return json(404, {
        type: 'NOT_FOUND',
        title: 'Not found',
        status: 404,
        detail: `No operation is mounted at ${path}`,
      });
    }

    const route = matches.find((candidate) => candidate.method === request.method.toUpperCase());
    if (route === undefined) {
      // 405 rather than 404, with Allow: the path exists, so telling a client
      // it does not would send them debugging the wrong thing.
      return {
        status: 405,
        headers: {
          'content-type': 'application/problem+json',
          allow: matches.map((candidate) => candidate.method).join(', '),
        },
        body: {
          type: 'VALIDATION',
          title: 'Method not allowed',
          status: 405,
          detail: `${request.method} is not supported at ${path}`,
        },
      };
    }

    const correlationId = request.headers[CORRELATION_HEADER];

    const result = await options.dispatcher.dispatch({
      operationId: route.operation.id,
      // A GET carries its input in the query string; anything else in the body.
      input: route.method === 'GET' ? decodeQuery(request.query) : (request.body ?? {}),
      principal: request.principal,
      ...(request.tenant === undefined ? {} : { tenant: request.tenant }),
      transport: 'rest',
      ...(correlationId === undefined ? {} : { correlationId: correlationId as CorrelationId }),
    });

    if (!result.ok) {
      const problem = toProblemDetails(result.error, (correlationId ?? 'unknown') as CorrelationId);

      return {
        status: problem.status,
        headers: {
          'content-type': 'application/problem+json',
          [CORRELATION_HEADER]: problem.correlationId,
        },
        body: problem as unknown as JsonValue,
      };
    }

    return {
      status: route.operation.kind === 'command' ? 201 : 200,
      headers: {
        'content-type': 'application/json',
        [CORRELATION_HEADER]: result.value.correlationId,
      },
      body: result.value.output as JsonValue,
    };
  };
}

/**
 * Decodes a query string into a candidate input object.
 *
 * Values arrive as strings, but an operation's schema may expect a number or a
 * boolean. Coercion happens here so a plugin's schema stays honest about the
 * types it wants rather than being contorted into accepting strings for the
 * benefit of one transport. Zod remains the arbiter: anything this cannot
 * confidently coerce is passed through and rejected by validation.
 */
function decodeQuery(query: Readonly<Record<string, string | readonly string[]>>): JsonValue {
  const decoded: Record<string, JsonValue> = {};

  for (const [key, raw] of Object.entries(query)) {
    if (Array.isArray(raw)) {
      decoded[key] = raw.map(coerce);
      continue;
    }
    decoded[key] = coerce(raw as string);
  }

  return decoded;
}

function coerce(value: string): JsonValue {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null') return null;

  // Only accept a numeric string that round-trips exactly. `007` and
  // `1e999` must stay strings: silently rewriting an account id or an
  // overflowing value would be worse than failing validation.
  if (value.trim() !== '' && Number.isFinite(Number(value)) && String(Number(value)) === value) {
    return Number(value);
  }

  return value;
}

function normalize(path: string): string {
  const withLeading = path.startsWith('/') ? path : `/${path}`;
  return withLeading.length > 1 && withLeading.endsWith('/')
    ? withLeading.slice(0, -1)
    : withLeading;
}

function json(status: number, body: JsonValue): HttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/problem+json' },
    body,
  };
}
