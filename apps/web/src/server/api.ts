import { withCorrelation } from '@cloudpilot/logging';
import { createHttpHandler, type HttpRequest, type HttpResponse } from '@cloudpilot/transport';
import type { CorrelationId } from '@cloudpilot/types';

import type { Container } from './composition/container.js';
import { getContainer } from './composition/runtime.js';
import { establishContext, type IncomingRequest } from './request-context.js';

/**
 * The HTTP adapter.
 *
 * ```
 * decode → authenticate → resolve tenant → invoke → encode
 * ```
 *
 * There is no business handler here and there is no room for one: every
 * operation is reached through `createHttpHandler`, which builds its route table
 * from the registry. Adding a capability adds endpoints without this file
 * changing, and *removing* this file would remove no behaviour that is not
 * reachable over MCP and the CLI too.
 *
 * Everything the platform guarantees — input validation, authorization, policy,
 * tracing, audit, metrics, cache semantics — happens inside `OperationDispatcher`
 * below this adapter. Repeating any of it here would create a second place for
 * the guarantees to drift apart, which is the reason the transport pipeline
 * exists at all.
 *
 * Only operations that declared a `rest` exposure are mounted. FinOps'
 * `finops.cost.get_and_usage` is MCP-only, so the web surface structurally
 * cannot reach it — the credential-holding boundary is enforced by the route
 * table, not by remembering.
 */
const CORRELATION_HEADER = 'x-correlation-id';

export interface ApiResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export type ApiRequest = IncomingRequest & {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string | readonly string[]>>;
  readonly body: unknown;
};

export async function handleApiRequest(request: ApiRequest): Promise<ApiResponse> {
  return await handleApiRequestWith(await getContainer(), request);
}

/**
 * The same work, against a container the caller supplies.
 *
 * Split for the same reason `resolveSlotFor` is: the security tests need to vary
 * the bindings — a denying authorization port, a failing dispatcher — and doing
 * that through a process-wide singleton would make them order-dependent.
 */
export async function handleApiRequestWith(
  container: Container,
  request: ApiRequest,
): Promise<ApiResponse> {
  const inbound = request.headers[CORRELATION_HEADER];
  const correlationId = (inbound ?? crypto.randomUUID()) as CorrelationId;

  return await withCorrelation({ correlationId }, async () => {
    const context = await establishContext(container, request, correlationId);

    if (!context.ok) {
      container.logger.warn('API request could not be authenticated', {
        errorCode: context.error.code,
        path: request.path,
      });

      // A fixed body. Distinguishing "no session" from "expired session" from
      // "adapter unavailable" tells an unauthenticated caller more than it tells
      // a legitimate one.
      return encode({
        status: 401,
        headers: {
          'content-type': 'application/problem+json',
          [CORRELATION_HEADER]: correlationId,
        },
        body: {
          type: 'UNAUTHENTICATED',
          title: 'Authentication required',
          status: 401,
          detail: 'This endpoint requires an authenticated caller.',
          correlationId,
        },
      });
    }

    const handler = createHttpHandler({
      registry: container.registry,
      dispatcher: container.dispatcher,
    });

    const httpRequest: HttpRequest = {
      method: request.method,
      path: request.path,
      query: request.query,
      headers: { ...request.headers, [CORRELATION_HEADER]: correlationId },
      body: request.body,
      principal: context.value.principal.principal,
      tenant: context.value.tenant,
    };

    return encode(await handler(httpRequest));
  });
}

/**
 * Serialises the transport's neutral response.
 *
 * The binding returns a status, headers and a JSON value; turning that into a
 * framework `Response` is the last framework-specific step and belongs here
 * rather than in `packages/transport`, which must stay runtime-neutral.
 */
function encode(response: HttpResponse): ApiResponse {
  return {
    status: response.status,
    headers: response.headers,
    body: JSON.stringify(response.body),
  };
}
