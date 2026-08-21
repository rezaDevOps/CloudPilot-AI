import type { PortResult } from '@cloudpilot/kernel';

import type { CloudRequestContext, ProviderId } from '../provider.js';
import type { CostCapabilities, CostQuery, CostSeries } from './types.js';

/**
 * Provider-neutral cost data access.
 *
 * Implemented by `@cloudpilot/aws` today, and by `@cloudpilot/azure` or
 * `@cloudpilot/gcp` later **without any change to this file, to plugins, or to
 * the kernel**. That is the contract this package exists to hold.
 *
 * Deliberately absent from the interface: retry, pagination, throttling,
 * credential resolution and request budgeting. Those are infrastructure
 * concerns owned entirely by the adapter, because only the adapter knows the
 * service's rate limits, page semantics and failure taxonomy. A caller that had
 * to paginate would be coupled to whichever provider it was written against.
 */
export interface CostGatewayPort {
  readonly provider: ProviderId;

  /**
   * What this provider supports.
   *
   * Synchronous and free: it must never issue a billable request, so callers
   * can check capability before deciding whether a query is worth making.
   */
  capabilities(): CostCapabilities;

  /**
   * Returns a complete series.
   *
   * "Complete" is load-bearing: the adapter drains pagination internally, so a
   * caller never sees a page token. When a budget stops it early the result is
   * still well-formed and `metadata.truncated` says so, rather than silently
   * returning a partial total that looks authoritative.
   */
  query(query: CostQuery, context: CloudRequestContext): PortResult<CostSeries>;
}
