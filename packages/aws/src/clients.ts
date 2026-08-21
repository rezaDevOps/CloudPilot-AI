import {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
} from '@aws-sdk/client-bedrock-runtime';
import { CostExplorerClient, GetCostAndUsageCommand } from '@aws-sdk/client-cost-explorer';
import {
  CloudWatchLogsClient,
  CreateLogStreamCommand,
  PutLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  InfrastructureError,
  err,
  ok,
  toCloudPilotError,
  type CloudPilotError,
} from '@cloudpilot/shared';
import type { Result } from '@cloudpilot/types';

import type { BedrockConverseFn, BedrockConverseStreamFn } from './bedrock/adapter.js';
import type { CostExplorerSendFn } from './cost-explorer/gateway.js';

/**
 * The only module that constructs AWS SDK clients.
 *
 * Every SDK import in this package is here and in nothing else, and each
 * factory returns a plain function rather than a client instance — so no SDK
 * type appears in any gateway's constructor signature, and therefore none can
 * reach the package's public `.d.ts`. `surface.test.ts` asserts that
 * mechanically.
 *
 * Credentials are resolved by the SDK's default provider chain (environment →
 * shared config → SSO → container/IMDS role), which is what allows the same
 * build to run locally, in CI and on AgentCore without a code change and
 * without ever handling a long-lived key.
 */

export interface AwsClientOptions {
  readonly region: string;
  /** Per-attempt socket timeout. The executor owns retry, so this is not a total. */
  readonly requestTimeoutMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export function createCostExplorerSend(options: AwsClientOptions): CostExplorerSendFn {
  const client = new CostExplorerClient({
    region: options.region,
    // Retries are the executor's responsibility. Leaving the SDK's own retryer
    // enabled would multiply attempts (3 × 3 = 9 billable requests) and hide
    // throttling from our metrics.
    maxAttempts: 1,
    requestHandler: { requestTimeout: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS },
  });

  return async (input) => await client.send(new GetCostAndUsageCommand(input as never));
}

export function createBedrockConverse(options: AwsClientOptions): BedrockConverseFn {
  const client = new BedrockRuntimeClient({
    region: options.region,
    maxAttempts: 1,
    requestHandler: { requestTimeout: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS },
  });

  return async (input) => await client.send(new ConverseCommand(input as never));
}

export function createBedrockConverseStream(options: AwsClientOptions): BedrockConverseStreamFn {
  const client = new BedrockRuntimeClient({
    region: options.region,
    maxAttempts: 1,
    requestHandler: { requestTimeout: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS },
  });

  return async (input) => {
    const response = await client.send(new ConverseStreamCommand(input as never));
    return (response.stream ?? emptyStream()) as never;
  };
}

function emptyStream(): AsyncIterable<never> {
  // Bedrock returns an undefined stream only on an error path the executor has
  // already translated; yielding nothing lets the caller finish cleanly.
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.resolve({ done: true as const, value: undefined as never }),
    }),
  };
}

// ── Cache store ──────────────────────────────────────────────────────────────

/** One cached entry. `expiresAt` is a Unix second, which is what DynamoDB TTL reads. */
export interface CacheItem {
  readonly key: string;
  readonly value: string;
  readonly expiresAt: number;
}

/**
 * The storage seam beneath `DynamoDbCache`.
 *
 * Declared here so no DynamoDB type appears in the adapter's constructor and
 * therefore none reaches this package's public `.d.ts` — the same arrangement
 * that keeps Cost Explorer and Bedrock types out of it, and the same one
 * `surface.test.ts` enforces.
 */
export interface CacheStore {
  get(key: string): Promise<Result<CacheItem | null, CloudPilotError>>;
  put(item: CacheItem): Promise<Result<void, CloudPilotError>>;
  delete(key: string): Promise<Result<void, CloudPilotError>>;
  keysWithPrefix(prefix: string): Promise<Result<readonly string[], CloudPilotError>>;
}

export interface DynamoDbCacheStoreOptions extends AwsClientOptions {
  readonly tableName: string;
}

export function createDynamoDbCacheStore(options: DynamoDbCacheStoreOptions): CacheStore {
  const client = DynamoDBDocumentClient.from(
    new DynamoDBClient({
      region: options.region,
      // A cache must never be the slow part. One attempt, short timeout: a
      // failure degrades to calling the loader, which is cheaper than waiting.
      maxAttempts: 2,
      requestHandler: { requestTimeout: options.requestTimeoutMs ?? 2_000 },
    }),
    { marshallOptions: { removeUndefinedValues: true } },
  );

  const table = options.tableName;

  return {
    get: async (key) => {
      try {
        const response = await client.send(new GetCommand({ TableName: table, Key: { key } }));
        const item = response.Item;

        if (item === undefined) return ok(null);

        return ok({
          key,
          value: String(item['value']),
          expiresAt: Number(item['expiresAt']),
        });
      } catch (cause: unknown) {
        return err(toCloudPilotError(cause, { table, operation: 'cache.get' }));
      }
    },

    put: async (item) => {
      try {
        await client.send(
          new PutCommand({
            TableName: table,
            Item: { key: item.key, value: item.value, expiresAt: item.expiresAt },
          }),
        );
        return ok(undefined);
      } catch (cause: unknown) {
        return err(toCloudPilotError(cause, { table, operation: 'cache.put' }));
      }
    },

    delete: async (key) => {
      try {
        await client.send(new DeleteCommand({ TableName: table, Key: { key } }));
        return ok(undefined);
      } catch (cause: unknown) {
        return err(toCloudPilotError(cause, { table, operation: 'cache.delete' }));
      }
    },

    keysWithPrefix: (prefix) => {
      // `begins_with` over the partition key requires a scan, which is why the
      // IAM policy grants no `dynamodb:Scan` and this returns empty: prefix
      // invalidation is an operator action, not a request-path one, and a scan
      // on a cache table is a cost incident waiting to happen. An operator
      // invalidates by deleting the table's items out of band, or waits for TTL.
      void prefix;
      return Promise.resolve(ok([]));
    },
  };
}

// ── Audit log writer ─────────────────────────────────────────────────────────

export interface AuditLogEvent {
  /** Unix milliseconds, which is what CloudWatch Logs expects. */
  readonly timestamp: number;
  readonly message: string;
}

/**
 * The write seam beneath `CloudWatchAuditSink`.
 *
 * Declared here for the same reason as `CacheStore`: no CloudWatch Logs type
 * reaches the sink's constructor, and therefore none reaches this package's
 * public `.d.ts`.
 */
export interface AuditLogWriter {
  write(event: AuditLogEvent): Promise<Result<void, CloudPilotError>>;
}

export interface CloudWatchAuditWriterOptions extends AwsClientOptions {
  readonly logGroupName: string;
  /**
   * The stream this process writes to.
   *
   * One stream per execution environment. Sharing a stream across concurrent
   * writers is what the old sequence-token contention was about; separate
   * streams sidestep it entirely and make a single instance's activity
   * readable on its own.
   */
  readonly logStreamName: string;
}

export function createCloudWatchAuditWriter(options: CloudWatchAuditWriterOptions): AuditLogWriter {
  const client = new CloudWatchLogsClient({
    region: options.region,
    maxAttempts: 2,
    requestHandler: { requestTimeout: options.requestTimeoutMs ?? 3_000 },
  });

  let streamReady = false;

  const ensureStream = async (): Promise<void> => {
    if (streamReady) return;

    try {
      await client.send(
        new CreateLogStreamCommand({
          logGroupName: options.logGroupName,
          logStreamName: options.logStreamName,
        }),
      );
    } catch (cause: unknown) {
      // Already existing is the normal case on a warm invocation and is not an
      // error. Anything else surfaces on the write below, where it belongs.
      const name = (cause as { name?: string } | null)?.name;
      if (name !== 'ResourceAlreadyExistsException') throw cause;
    }

    streamReady = true;
  };

  return {
    write: async (event) => {
      try {
        await ensureStream();

        await client.send(
          new PutLogEventsCommand({
            logGroupName: options.logGroupName,
            logStreamName: options.logStreamName,
            logEvents: [{ timestamp: event.timestamp, message: event.message }],
          }),
        );

        return ok(undefined);
      } catch (cause: unknown) {
        // A failed stream creation must not leave the flag set, or every later
        // write in this environment would skip the retry.
        streamReady = false;
        return err(toCloudPilotError(cause, { logGroup: options.logGroupName }));
      }
    },
  };
}

// ── Object store ─────────────────────────────────────────────────────────────

/**
 * The storage seam beneath `S3Storage`.
 *
 * Declared here for the same reason as `CacheStore` and `AuditLogWriter`: no S3
 * type reaches the adapter's constructor, so none reaches this package's public
 * `.d.ts`.
 */
export interface ObjectStore {
  get(key: string): Promise<Result<string | null, CloudPilotError>>;
  put(key: string, body: string): Promise<Result<void, CloudPilotError>>;
  delete(key: string): Promise<Result<void, CloudPilotError>>;
  exists(key: string): Promise<Result<boolean, CloudPilotError>>;
  list(
    prefix: string,
    token?: string,
  ): Promise<Result<{ items: readonly string[]; nextToken?: string }, CloudPilotError>>;
}

export interface S3ObjectStoreOptions extends AwsClientOptions {
  readonly bucket: string;
}

export function createS3ObjectStore(options: S3ObjectStoreOptions): ObjectStore {
  const client = new S3Client({
    region: options.region,
    maxAttempts: 2,
    requestHandler: { requestTimeout: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS },
  });

  const bucket = options.bucket;

  /**
   * Never carries the bucket name outward.
   *
   * An S3 error message names the bucket, and a bucket name in a client-visible
   * error is infrastructure disclosure. The key is safe — the caller supplied
   * it — so the context keeps that and drops the rest.
   */
  const failure = (cause: unknown, key: string, operation: string): CloudPilotError =>
    new InfrastructureError('Object storage request failed', {
      cause,
      context: { key, operation },
    });

  const isMissing = (cause: unknown): boolean => {
    const name = (cause as { name?: string } | null)?.name;
    return name === 'NoSuchKey' || name === 'NotFound';
  };

  return {
    get: async (key) => {
      try {
        const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        const body = await response.Body?.transformToString();
        return ok(body ?? null);
      } catch (cause: unknown) {
        // A missing object is an answer, not a failure.
        if (isMissing(cause)) return ok(null);
        return err(failure(cause, key, 'storage.get'));
      }
    },

    put: async (key, body) => {
      try {
        await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: body,
            ContentType: 'application/json; charset=utf-8',
            // Belt and braces alongside the bucket's default encryption: an
            // object written without it would be a silent policy gap.
            ServerSideEncryption: 'aws:kms',
          }),
        );
        return ok(undefined);
      } catch (cause: unknown) {
        return err(failure(cause, key, 'storage.put'));
      }
    },

    delete: async (key) => {
      try {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
        return ok(undefined);
      } catch (cause: unknown) {
        return err(failure(cause, key, 'storage.delete'));
      }
    },

    exists: async (key) => {
      try {
        await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return ok(true);
      } catch (cause: unknown) {
        if (isMissing(cause)) return ok(false);
        return err(failure(cause, key, 'storage.exists'));
      }
    },

    list: async (prefix, token) => {
      try {
        const response = await client.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ...(token === undefined ? {} : { ContinuationToken: token }),
          }),
        );

        return ok({
          items: (response.Contents ?? [])
            .map((entry) => entry.Key)
            .filter((key): key is string => key !== undefined),
          ...(response.NextContinuationToken === undefined
            ? {}
            : { nextToken: response.NextContinuationToken }),
        });
      } catch (cause: unknown) {
        return err(failure(cause, prefix, 'storage.list'));
      }
    },
  };
}
