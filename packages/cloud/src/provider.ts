import type { CorrelationId, Iso8601DateTime, ProviderId } from '@cloudpilot/types';

/**
 * Identifies a cloud provider implementation.
 *
 * Declared in `@cloudpilot/types` and re-exported here. The brand moved when
 * tenancy arrived: a `CloudAccountRef` names a provider, and the type-only root
 * is the one place both this package and the kernel can reach without either
 * depending on the other.
 */
export type { ProviderId } from '@cloudpilot/types';

export const AWS: ProviderId = 'aws' as ProviderId;
export const AZURE: ProviderId = 'azure' as ProviderId;
export const GCP: ProviderId = 'gcp' as ProviderId;

/**
 * Per-call context threaded through every provider gateway.
 *
 * Carries only concerns the *caller* owns. Retry policy, throttling, pagination
 * and credential resolution are deliberately absent — those belong to the
 * provider adapter, which is the component that knows the service's limits and
 * failure modes.
 */
export interface CloudRequestContext {
  /** Correlates provider calls with the request, span and audit trail that caused them. */
  readonly correlationId: CorrelationId;

  /** Wall-clock deadline. An adapter must abandon work that cannot finish in time. */
  readonly deadline?: Iso8601DateTime;

  /**
   * Deduplicates retries of the same logical operation.
   *
   * For reads it lets an adapter coalesce concurrent identical calls onto one
   * request — which matters when a provider bills per request. For future
   * mutating calls it becomes the provider's client token, so a retry after an
   * ambiguous timeout cannot apply the change twice.
   */
  readonly idempotencyKey?: string;

  /**
   * Hard ceiling on billable provider requests for this call, including
   * pagination and retries. Exceeding it fails rather than continuing to spend.
   */
  readonly maxRequests?: number;
}

/**
 * What a provider actually supports.
 *
 * Providers differ in real ways — AWS exposes blended and amortized cost, Azure
 * exposes actual and amortized, GCP models neither the same way. Rather than
 * flattening to a lowest common denominator or pretending parity, a caller can
 * ask before it queries, and an unsupported request fails explicitly instead of
 * returning quietly wrong numbers.
 */
export interface ProviderCapabilities {
  readonly provider: ProviderId;
  readonly displayName: string;
}
