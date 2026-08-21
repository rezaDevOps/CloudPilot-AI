import {
  CloudWatchLogsClient,
  CreateLogStreamCommand,
  PutLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  DeleteCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createCloudWatchAuditWriter,
  createDynamoDbCacheStore,
  createS3ObjectStore,
} from './clients.js';

/**
 * The SDK seams.
 *
 * This is the only module in the package that constructs AWS clients, so it is
 * the only one whose tests need the SDK mocked. Each factory has branches that
 * would otherwise only be discovered in production: a missing object is an
 * answer rather than a failure, an already-existing log stream is normal, and a
 * bucket name must never leave in an error.
 */

const dynamo = mockClient(DynamoDBDocumentClient);
const logs = mockClient(CloudWatchLogsClient);
const s3 = mockClient(S3Client);

afterEach(() => {
  dynamo.reset();
  logs.reset();
  s3.reset();
});

const options = { region: 'us-east-1' } as const;

describe('the DynamoDB cache store', () => {
  const store = () => createDynamoDbCacheStore({ ...options, tableName: 'cache' });

  it('returns null for an absent item rather than failing', async () => {
    dynamo.on(GetCommand).resolves({});
    expect((await store().get('k')).ok).toBe(true);
    expect((await store().get('k')).ok && (await store().get('k'))).toMatchObject({ value: null });
  });

  it('reads back the stored value and expiry', async () => {
    dynamo.on(GetCommand).resolves({ Item: { key: 'k', value: '{"a":1}', expiresAt: 1700 } });

    const item = await store().get('k');
    expect(item.ok && item.value).toEqual({ key: 'k', value: '{"a":1}', expiresAt: 1700 });
  });

  it('reports a read failure rather than pretending it was a miss', async () => {
    // A miss and an outage are different: the cache degrades on both, but only
    // one of them should appear in the logs.
    dynamo.on(GetCommand).rejects(new Error('throttled'));

    const item = await store().get('k');
    expect(item.ok).toBe(false);
    expect(!item.ok && item.error.context).toMatchObject({ operation: 'cache.get' });
  });

  it('writes and deletes', async () => {
    dynamo.on(PutCommand).resolves({});
    dynamo.on(DeleteCommand).resolves({});

    expect((await store().put({ key: 'k', value: '{}', expiresAt: 1 })).ok).toBe(true);
    expect((await store().delete('k')).ok).toBe(true);
  });

  it('never scans for a prefix', async () => {
    // The IAM policy grants no `dynamodb:Scan`; a scan on a cache table is a
    // cost incident waiting to happen.
    const result = await store().keysWithPrefix('op:v1:acme:');
    expect(result.ok && result.value).toEqual([]);
  });
});

describe('the CloudWatch audit writer', () => {
  const writer = () =>
    createCloudWatchAuditWriter({
      ...options,
      logGroupName: '/audit',
      logStreamName: 'instance-1',
    });

  it('creates its stream once, then writes', async () => {
    logs.on(CreateLogStreamCommand).resolves({});
    logs.on(PutLogEventsCommand).resolves({});

    const port = writer();
    await port.write({ timestamp: 1, message: 'a' });
    await port.write({ timestamp: 2, message: 'b' });

    // One creation for two writes: a warm invocation must not pay for it twice.
    expect(logs.commandCalls(CreateLogStreamCommand)).toHaveLength(1);
    expect(logs.commandCalls(PutLogEventsCommand)).toHaveLength(2);
  });

  it('treats an existing stream as normal', async () => {
    const existing = Object.assign(new Error('exists'), {
      name: 'ResourceAlreadyExistsException',
    });
    logs.on(CreateLogStreamCommand).rejects(existing);
    logs.on(PutLogEventsCommand).resolves({});

    expect((await writer().write({ timestamp: 1, message: 'a' })).ok).toBe(true);
  });

  it('retries stream creation after a failure rather than giving up for the process', async () => {
    // A failed creation that left the flag set would skip the retry on every
    // later write in this execution environment.
    logs.on(CreateLogStreamCommand).rejectsOnce(new Error('throttled')).resolves({});
    logs.on(PutLogEventsCommand).resolves({});

    const port = writer();
    expect((await port.write({ timestamp: 1, message: 'a' })).ok).toBe(false);
    expect((await port.write({ timestamp: 2, message: 'b' })).ok).toBe(true);
  });

  it('reports a write failure with the log group, which is not sensitive', async () => {
    logs.on(CreateLogStreamCommand).resolves({});
    logs.on(PutLogEventsCommand).rejects(new Error('down'));

    const result = await writer().write({ timestamp: 1, message: 'a' });
    expect(!result.ok && result.error.context).toMatchObject({ logGroup: '/audit' });
  });
});

describe('the S3 object store', () => {
  const store = () => createS3ObjectStore({ ...options, bucket: 'cloudpilot-reports' });

  it('returns null for a missing object rather than failing', async () => {
    // A missing object is an answer.
    s3.on(GetObjectCommand).rejects(Object.assign(new Error('gone'), { name: 'NoSuchKey' }));

    const result = await store().get('reports/finops/x.json');
    expect(result.ok && result.value).toBeNull();
  });

  it('reads a body', async () => {
    s3.on(GetObjectCommand).resolves({
      Body: { transformToString: () => Promise.resolve('{"total":"1.00"}') },
    } as never);

    const result = await store().get('k');
    expect(result.ok && result.value).toBe('{"total":"1.00"}');
  });

  it('writes with encryption specified explicitly', async () => {
    // Belt and braces alongside the bucket default: an object written without
    // it would be a silent policy gap.
    s3.on(PutObjectCommand).resolves({});

    await store().put('k', '{}');

    expect(s3.commandCalls(PutObjectCommand)[0]?.args[0].input).toMatchObject({
      ServerSideEncryption: 'aws:kms',
    });
  });

  it('answers existence without downloading', async () => {
    s3.on(HeadObjectCommand).resolves({});
    expect((await store().exists('k')).ok && (await store().exists('k'))).toMatchObject({
      value: true,
    });

    s3.on(HeadObjectCommand).rejects(Object.assign(new Error('no'), { name: 'NotFound' }));
    const absent = await store().exists('k');
    expect(absent.ok && absent.value).toBe(false);
  });

  it('lists keys and carries the continuation token', async () => {
    s3.on(ListObjectsV2Command).resolves({
      Contents: [{ Key: 'reports/finops/a.json' }, { Key: undefined }],
      NextContinuationToken: 'next',
    });

    const result = await store().list('reports/finops/');
    expect(result.ok && result.value).toEqual({
      items: ['reports/finops/a.json'],
      nextToken: 'next',
    });
  });

  it('deletes', async () => {
    s3.on(DeleteObjectCommand).resolves({});
    expect((await store().delete('k')).ok).toBe(true);
  });

  it('never carries the bucket name into an error', async () => {
    // An S3 error message names the bucket, and a bucket name in a
    // client-visible failure is infrastructure disclosure.
    s3.on(PutObjectCommand).rejects(new Error('Access Denied for cloudpilot-reports'));

    const result = await store().put('reports/finops/x.json', '{}');

    expect(result.ok).toBe(false);
    expect(JSON.stringify(!result.ok ? result.error.context : {})).not.toContain(
      'cloudpilot-reports',
    );
  });
});
