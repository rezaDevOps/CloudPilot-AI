import type { PrincipalContext, TenantResolverPort, AuthenticationPort } from '@cloudpilot/kernel';
import { UnauthenticatedError, type CloudPilotError } from '@cloudpilot/shared';
import type { CorrelationId, Result, TenantContext } from '@cloudpilot/types';

/**
 * Everything the BFF establishes before an operation runs.
 *
 * The lifecycle, in order, and the order is the point:
 *
 * ```
 * correlate → authenticate → resolve principal → resolve tenant
 * ```
 *
 * `PrincipalContext` and `TenantContext` stay separate all the way down. Who is
 * calling and which estate they are calling about are different questions,
 * answered by different ports, and a request that has one but not the other is
 * a state the types can express — a service account before tenant resolution,
 * for instance.
 */
export interface RequestContext {
  readonly correlationId: CorrelationId;
  readonly principal: PrincipalContext;
  readonly tenant: TenantContext;
}

export interface RequestContextDependencies {
  readonly authentication: AuthenticationPort;
  readonly tenants: TenantResolverPort;
}

export interface IncomingRequest {
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly cookies: Readonly<Record<string, string | undefined>>;
  readonly url?: string;
}

/**
 * Establishes identity and estate for one request.
 *
 * Never trusts the request for either. The headers and cookies are handed to the
 * `AuthenticationPort`, which decides what they mean; the tenant is resolved
 * *from the resulting principal*, not from anything the caller sent. A client
 * that supplies `x-tenant-id` is ignored, which is the whole reason tenant
 * resolution is a port call rather than a header read.
 */
export async function establishContext(
  deps: RequestContextDependencies,
  request: IncomingRequest,
  correlationId: CorrelationId,
): Promise<Result<RequestContext, CloudPilotError>> {
  const principal = await deps.authentication.authenticate({
    headers: request.headers,
    cookies: request.cookies,
    ...(request.url === undefined ? {} : { url: request.url }),
  });

  if (!principal.ok) {
    // Normalised so a caller cannot distinguish "no session" from "expired
    // session" from "adapter unavailable" — all three are "sign in".
    return {
      ok: false,
      error: new UnauthenticatedError('Authentication required', {
        cause: principal.error,
        context: { correlationId },
      }),
    };
  }

  const tenant = await deps.tenants.resolve(principal.value.principal);
  if (!tenant.ok) return tenant;

  return { ok: true, value: { correlationId, principal: principal.value, tenant: tenant.value } };
}
