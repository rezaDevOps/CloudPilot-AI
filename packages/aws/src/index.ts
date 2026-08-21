/**
 * `@cloudpilot/aws` — the AWS Anti-Corruption Layer.
 *
 * The only package permitted to import an AWS SDK, and the only one that knows
 * AWS exists. Everything it exposes is a platform DTO from `@cloudpilot/cloud`
 * or `@cloudpilot/kernel`, or an error from the `@cloudpilot/shared` taxonomy.
 *
 * **No AWS SDK model, enum or exception crosses this boundary.** That is not a
 * convention: `src/surface.test.ts` inspects the emitted `.d.ts` files and
 * fails the build if the string `@aws-sdk` appears in any of them.
 *
 * Infrastructure concerns owned entirely by this package:
 *
 * - **Retry** — exponential backoff with full jitter, driven by an AWS-specific
 *   error classification. The SDK's own retryer is disabled so attempts are not
 *   multiplied and throttling stays visible in our metrics.
 * - **Pagination** — drained internally. A page token is an AWS concept and
 *   never reaches a caller.
 * - **Throttling** — a client-side token bucket, because a throttled Cost
 *   Explorer request is still a billable request.
 * - **Idempotency** — concurrent identical reads coalesce onto one request via
 *   the caller's idempotency key.
 * - **Correlation** — every call is logged, traced and measured against the
 *   caller's correlation id.
 *
 * A second provider implements `@cloudpilot/cloud`'s interfaces and binds at
 * the composition root, changing nothing in plugins or in the kernel.
 */

export { AwsCostExplorerGateway } from './cost-explorer/gateway.js';
export type { CostExplorerGatewayOptions } from './cost-explorer/gateway.js';

export { BedrockLLMAdapter } from './bedrock/adapter.js';
export type { BedrockLLMAdapterOptions, ModelResolver } from './bedrock/adapter.js';

export { AwsRequestExecutor } from './internal/execute.js';
export type { ExecutorDependencies, RequestBudget } from './internal/execute.js';

export { TokenBucket } from './internal/throttle.js';
export type { TokenBucketOptions } from './internal/throttle.js';

export {
  createBedrockConverse,
  createBedrockConverseStream,
  createCostExplorerSend,
} from './clients.js';
export type { AwsClientOptions } from './clients.js';

export { DynamoDbCache } from './cache/dynamodb-cache.js';
export type { DynamoDbCacheOptions } from './cache/dynamodb-cache.js';
export { createDynamoDbCacheStore } from './clients.js';
export type { CacheItem, CacheStore, DynamoDbCacheStoreOptions } from './clients.js';

export { CloudWatchAuditSink } from './audit/cloudwatch-audit.js';
export type { CloudWatchAuditSinkOptions } from './audit/cloudwatch-audit.js';
export { createCloudWatchAuditWriter } from './clients.js';
export type { AuditLogEvent, AuditLogWriter, CloudWatchAuditWriterOptions } from './clients.js';

export { S3Storage } from './storage/s3-storage.js';
export type { S3StorageOptions } from './storage/s3-storage.js';
export { createS3ObjectStore } from './clients.js';
export type { ObjectStore, S3ObjectStoreOptions } from './clients.js';
