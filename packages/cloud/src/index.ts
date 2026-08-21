/**
 * `@cloudpilot/cloud` — provider-neutral cloud contracts.
 *
 * Contains no vendor code and no SDK dependency: only DTOs and gateway
 * interfaces that AWS, Azure and GCP adapters all implement.
 *
 * This package exists so that adding a provider requires writing one adapter
 * and changing nothing else. Had the cost contract lived in `@cloudpilot/aws`,
 * a second provider would have forced either duplication or plugins importing
 * an AWS package — both of which defeat the abstraction.
 */

export { AWS, AZURE, GCP } from './provider.js';
export type { CloudRequestContext, ProviderCapabilities, ProviderId } from './provider.js';

export type { CostGatewayPort } from './cost/gateway.js';
export type {
  CostCapabilities,
  CostDimension,
  CostEntry,
  CostFilter,
  CostGranularity,
  CostMetric,
  CostQuery,
  CostQueryMetadata,
  CostSeries,
} from './cost/types.js';

export {
  COST_DIMENSIONS,
  COST_GRANULARITIES,
  COST_METRICS,
  costDimensionSchema,
  costFilterSchema,
  costGranularitySchema,
  costMetricSchema,
  costQueryWireSchema,
  isTagDimension,
  tagKeyOf,
} from './cost/schemas.js';
export type { CostQueryWire } from './cost/schemas.js';

export { SampleCostGateway } from './cost/sample-gateway.js';
