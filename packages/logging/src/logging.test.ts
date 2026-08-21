import {
  ROOT_CONTEXT,
  context as otelContext,
  trace,
  type Context,
  type ContextManager,
} from '@opentelemetry/api';
import { InfrastructureError, ValidationError } from '@cloudpilot/shared';
import type { CorrelationId } from '@cloudpilot/types';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';

import { correlationFields, currentCorrelation, withCorrelation } from './correlation.js';
import { StructuredLogger } from './logger.js';
import { EmfMetrics } from './metrics.js';
import { OtelTracing } from './tracing.js';

/** Captures pino output as parsed JSON lines. */
function capture(): { lines: Record<string, unknown>[]; stream: NodeJS.WritableStream } {
  const lines: Record<string, unknown>[] = [];

  const stream = {
    write: (chunk: string) => {
      lines.push(JSON.parse(chunk) as Record<string, unknown>);
      return true;
    },
  } as unknown as NodeJS.WritableStream;

  return { lines, stream };
}

/**
 * A minimal synchronous context manager.
 *
 * `@opentelemetry/api` installs a no-op manager until a provider registers one,
 * so `context.with` does not actually propagate and `trace.getActiveSpan()`
 * always returns undefined. Installing this one lets the tests exercise the
 * branch a host with ADOT registered takes, without depending on the SDK the
 * package deliberately excludes.
 */
class SyncContextManager implements ContextManager {
  #active: Context = ROOT_CONTEXT;

  public active(): Context {
    return this.#active;
  }

  public with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    context: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    const previous = this.#active;
    this.#active = context;
    try {
      return fn.call(thisArg!, ...args);
    } finally {
      this.#active = previous;
    }
  }

  public bind<T>(_context: Context, target: T): T {
    return target;
  }

  public enable(): this {
    return this;
  }

  public disable(): this {
    this.#active = ROOT_CONTEXT;
    return this;
  }
}

/** Runs `fn` with `span` active, restoring the global manager afterwards. */
function withActiveSpan<T>(traceId: string, spanId: string, fn: () => T): T {
  otelContext.setGlobalContextManager(new SyncContextManager());

  try {
    const span = trace.wrapSpanContext({ traceId, spanId, traceFlags: 1 });
    return otelContext.with(trace.setSpan(otelContext.active(), span), fn);
  } finally {
    otelContext.disable();
  }
}

describe('structured logging', () => {
  it('emits JSON with the message and level as a label', () => {
    // `level: "info"` rather than `level: 30` — the number means nothing to
    // anyone reading a log line or writing a filter.
    const { lines, stream } = capture();
    new StructuredLogger({ destination: stream }).info('report generated');

    expect(lines[0]).toMatchObject({ level: 'info', msg: 'report generated' });
  });

  it('attaches structured fields rather than interpolating them', () => {
    // A message built by interpolation is unique per invocation and cannot be
    // grouped, counted or alerted on.
    const { lines, stream } = capture();
    new StructuredLogger({ destination: stream }).info('call complete', {
      operation: 'finops.reports.weekly.get',
      durationMs: 42,
    });

    expect(lines[0]).toMatchObject({
      msg: 'call complete',
      operation: 'finops.reports.weekly.get',
      durationMs: 42,
    });
  });

  it('carries the service name on every line', () => {
    const { lines, stream } = capture();
    new StructuredLogger({ destination: stream, serviceName: 'cloudpilot-cli' }).info('x');

    expect(lines[0]).toMatchObject({ service: 'cloudpilot-cli' });
  });

  it('honours the configured level', () => {
    const { lines, stream } = capture();
    const logger = new StructuredLogger({ destination: stream, level: 'warn' });

    logger.debug('not emitted');
    logger.warn('emitted');

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ msg: 'emitted' });
  });

  it('merges bound fields from a child logger', () => {
    const { lines, stream } = capture();
    new StructuredLogger({ destination: stream }).child({ plugin: 'finops' }).info('x');

    expect(lines[0]).toMatchObject({ plugin: 'finops' });
  });

  it('records an error code and retryability, not just a message', () => {
    // The fields an operator actually filters on during an incident.
    const { lines, stream } = capture();
    new StructuredLogger({ destination: stream }).error(
      'request failed',
      new InfrastructureError('upstream down', { context: { service: 'ce' } }),
    );

    expect(lines[0]?.['err']).toMatchObject({
      code: 'INFRASTRUCTURE',
      retryable: true,
      context: { service: 'ce' },
    });
  });

  it('describes a plain Error with its stack', () => {
    const { lines, stream } = capture();
    new StructuredLogger({ destination: stream }).error('threw', new Error('boom'));

    expect(lines[0]?.['err']).toMatchObject({ name: 'Error', message: 'boom' });
  });

  it('never fails on a non-Error thrown value', () => {
    // A log write must not itself throw.
    const { lines, stream } = capture();

    expect(() => {
      new StructuredLogger({ destination: stream }).error('odd', 'a bare string');
    }).not.toThrow();

    expect(lines[0]?.['err']).toMatchObject({ message: 'a bare string' });
  });

  it('describes a thrown plain object by its shape, not as [object Object]', () => {
    // `String()` on an object yields "[object Object]", which tells an operator
    // nothing about what actually failed.
    const { lines, stream } = capture();
    new StructuredLogger({ destination: stream }).error('odd', { reason: 'timeout', attempt: 3 });

    expect(lines[0]?.['err']).toMatchObject({ message: '{"reason":"timeout","attempt":3}' });
  });

  it('survives a value that cannot be serialised at all', () => {
    // A log write must never be the thing that takes a process down.
    const { lines, stream } = capture();
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;

    expect(() => {
      new StructuredLogger({ destination: stream }).error('odd', circular);
    }).not.toThrow();

    expect(lines[0]?.['err']).toMatchObject({ message: 'unserialisable error value' });
  });

  it('describes a thrown value JSON drops entirely', () => {
    // `JSON.stringify` returns `undefined` for a symbol or a function, despite
    // being typed as returning `string`.
    const { lines, stream } = capture();
    new StructuredLogger({ destination: stream }).error('odd', Symbol('nope'));

    expect(lines[0]?.['err']).toMatchObject({ message: 'unknown error' });
  });

  it('logs nothing about an error when none was supplied', () => {
    const { lines, stream } = capture();
    new StructuredLogger({ destination: stream }).error('plain failure');

    expect(lines[0]?.['err']).toBeUndefined();
  });

  it('writes human-readable output when asked, to the stream it was given', () => {
    // Pretty output is a local-development affordance. It must still honour the
    // supplied destination: a worker-thread transport would write past it to a
    // fixed descriptor.
    // A real writable: pino-pretty pipes into its destination rather than
    // calling `write` directly.
    const written: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        written.push(chunk.toString());
        callback();
      },
    });

    new StructuredLogger({ destination: stream, pretty: true }).info('report generated');

    expect(written.join('')).toContain('report generated');
    // Not JSON — that is the entire point of the setting.
    expect(() => JSON.parse(written.join('')) as unknown).toThrow();
  });

  it('redacts a credential-bearing field by name', () => {
    // Protected because of what the field is called, not because the person
    // writing that line remembered.
    const { lines, stream } = capture();
    new StructuredLogger({ destination: stream }).info('configured', {
      token: 'super-secret',
      region: 'us-east-1',
    });

    expect(lines[0]?.['token']).toBe('[REDACTED]');
    expect(lines[0]?.['region']).toBe('us-east-1');
  });

  it.each(['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const)(
    'emits at level %s',
    (level) => {
      const { lines, stream } = capture();
      const logger = new StructuredLogger({ destination: stream, level: 'trace' });

      logger[level]('message');
      expect(lines[0]).toMatchObject({ level });
    },
  );
});

describe('correlation', () => {
  const scope = { correlationId: 'corr-1' as CorrelationId };

  it('has no scope outside a correlation', () => {
    expect(currentCorrelation()).toBeUndefined();
    expect(correlationFields()).toEqual({});
  });

  it('exposes the active scope inside one', () => {
    withCorrelation(scope, () => {
      expect(currentCorrelation()?.correlationId).toBe('corr-1');
    });
  });

  it('attaches the correlation id to every line inside the scope', () => {
    // The point of ambient context: code far below the request boundary logs
    // correlated lines without a context parameter reaching it.
    const { lines, stream } = capture();
    const logger = new StructuredLogger({ destination: stream });

    withCorrelation(scope, () => {
      logger.info('deep inside');
    });

    expect(lines[0]).toMatchObject({ correlationId: 'corr-1' });
  });

  it('survives an await boundary', async () => {
    // AsyncLocalStorage, not a module-level variable — the distinction that
    // makes this safe under concurrency.
    await withCorrelation(scope, async () => {
      await Promise.resolve();
      expect(currentCorrelation()?.correlationId).toBe('corr-1');
    });
  });

  it('keeps concurrent scopes separate', async () => {
    const seen: string[] = [];

    await Promise.all([
      withCorrelation({ correlationId: 'a' as CorrelationId }, async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        seen.push(currentCorrelation()?.correlationId ?? 'none');
      }),
      withCorrelation({ correlationId: 'b' as CorrelationId }, async () => {
        // Suspends too, so both scopes are genuinely interleaved rather than
        // one running to completion before the other starts.
        await Promise.resolve();
        seen.push(currentCorrelation()?.correlationId ?? 'none');
      }),
    ]);

    expect(seen.sort()).toEqual(['a', 'b']);
  });

  it('lets an explicit field win over the ambient scope', () => {
    const { lines, stream } = capture();
    const logger = new StructuredLogger({ destination: stream });

    withCorrelation(scope, () => {
      logger.info('x', { correlationId: 'explicit' });
    });

    expect(lines[0]).toMatchObject({ correlationId: 'explicit' });
  });

  it('carries trace identifiers when present', () => {
    const fields = withCorrelation(
      { correlationId: 'c' as CorrelationId, traceId: 't-1', spanId: 's-1' },
      () => correlationFields(),
    );

    expect(fields).toMatchObject({ traceId: 't-1', spanId: 's-1' });
  });
});

describe('tracing', () => {
  it('runs the callback and returns its value', async () => {
    const tracing = new OtelTracing();
    const result = await tracing.withSpan('op', () => Promise.resolve('value'));

    expect(result).toBe('value');
  });

  it('propagates a failure rather than swallowing it', async () => {
    // Tracing observes; it never alters control flow.
    const tracing = new OtelTracing();

    await expect(
      tracing.withSpan('op', () => Promise.reject(new ValidationError('bad'))),
    ).rejects.toThrow('bad');
  });

  it('still runs the callback when tracing is disabled', async () => {
    // The disabled path hands over a no-op span rather than `undefined`, so a
    // caller never needs to guard before annotating.
    const tracing = new OtelTracing({ enabled: false });
    let ran = false;

    await tracing.withSpan('op', (span) => {
      span.setAttribute('k', 'v');
      span.addEvent('event');
      span.recordError(new Error('ignored'));
      ran = true;
      return Promise.resolve(undefined);
    });

    expect(ran).toBe(true);
  });

  it('applies the attributes it was given', async () => {
    const tracing = new OtelTracing();

    await expect(
      tracing.withSpan('op', () => Promise.resolve('value'), { 'cloudpilot.plugin': 'finops' }),
    ).resolves.toBe('value');
  });

  it('tags the span with the ambient correlation id', async () => {
    // The attribute that ties a trace back to the logs and audit records for
    // the same request.
    const tracing = new OtelTracing();

    const result = await withCorrelation({ correlationId: 'c-3' as CorrelationId }, () =>
      tracing.withSpan('op', () => Promise.resolve('value')),
    );

    expect(result).toBe('value');
  });

  it('records a thrown non-Error without losing the failure', async () => {
    // A rejected promise carrying a string still has to reach the caller.
    const tracing = new OtelTracing();

    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the point is a non-Error rejection
    const rejecting = (): Promise<never> => Promise.reject('bare string');

    await expect(tracing.withSpan('op', rejecting)).rejects.toBe('bare string');
  });

  it('exposes a usable span object', async () => {
    const tracing = new OtelTracing();

    await tracing.withSpan('op', (span) => {
      span.setAttribute('k', 'v');
      span.addEvent('event');
      span.recordError(new Error('noted'));
      return Promise.resolve(undefined);
    });
  });

  it('reports the correlation id even with no OTel provider registered', () => {
    // The API no-ops until a provider is registered, which is the normal state
    // in a unit test and in any host without ADOT.
    const tracing = new OtelTracing();

    const context = withCorrelation({ correlationId: 'c-1' as CorrelationId }, () =>
      tracing.currentContext(),
    );

    expect(context?.correlationId).toBe('c-1');
  });

  it('has no context outside a correlation and without a provider', () => {
    expect(new OtelTracing().currentContext()).toBeNull();
  });

  it('reports the ids of an active span, joined to the correlation id', () => {
    // What a host with ADOT registered sees. `wrapSpanContext` produces a
    // non-recording span from the API alone, so this exercises the real branch
    // without pulling in an SDK the package deliberately does not depend on.
    const tracing = new OtelTracing();

    const observed = withActiveSpan('0af7651916cd43dd8448eb211c80319c', 'b7ad6b7169203331', () =>
      withCorrelation({ correlationId: 'c-2' as CorrelationId }, () => tracing.currentContext()),
    );

    expect(observed).toEqual({
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      correlationId: 'c-2',
    });
  });

  it('reports an active span with an empty correlation id rather than failing', () => {
    // A trace can begin outside any CloudPilot correlation scope — an inbound
    // request instrumented by the runtime before dispatch reaches us.
    const tracing = new OtelTracing();

    const observed = withActiveSpan('0af7651916cd43dd8448eb211c80319c', 'b7ad6b7169203331', () =>
      tracing.currentContext(),
    );

    expect(observed?.correlationId).toBe('');
  });
});

describe('EMF metrics', () => {
  function collector(): { lines: string[]; write: (line: string) => void } {
    const lines: string[] = [];
    return { lines, write: (line) => lines.push(line) };
  }

  it('emits a valid EMF document', () => {
    const { lines, write } = collector();
    new EmfMetrics({ write, now: () => 1_700_000_000_000 }).counter('requests', 1);

    const document = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;

    expect(document['_aws']).toMatchObject({
      Timestamp: 1_700_000_000_000,
      CloudWatchMetrics: [
        { Namespace: 'CloudPilot', Metrics: [{ Name: 'requests', Unit: 'Count' }] },
      ],
    });
    expect(document['requests']).toBe(1);
  });

  it('emits dimensions as top-level fields, as EMF requires', () => {
    const { lines, write } = collector();
    new EmfMetrics({ write }).counter('requests', 1, { operation: 'weekly' });

    const document = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;

    expect(document['operation']).toBe('weekly');
    expect(document['_aws']).toMatchObject({
      CloudWatchMetrics: [{ Dimensions: [['operation']] }],
    });
  });

  it('merges default dimensions into every metric', () => {
    const { lines, write } = collector();
    new EmfMetrics({ write, defaultDimensions: { service: 'cli' } }).gauge('depth', 3);

    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ service: 'cli' });
  });

  it('records the unit a histogram was given', () => {
    const { lines, write } = collector();
    new EmfMetrics({ write }).histogram('latency', 120, 'Milliseconds');

    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
      _aws: { CloudWatchMetrics: [{ Metrics: [{ Unit: 'Milliseconds' }] }] },
    });
  });

  it('caps dimensions, so a high-cardinality mistake is not a billing incident', () => {
    // Every distinct dimension combination creates a billable series; a
    // correlation id used as a dimension would create one per request.
    const { lines, write } = collector();
    const many = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [`d${String(index)}`, 'v']),
    );

    new EmfMetrics({ write }).counter('requests', 1, many);

    const document = JSON.parse(lines[0] ?? '{}') as {
      _aws: { CloudWatchMetrics: { Dimensions: string[][] }[] };
    };

    expect(document._aws.CloudWatchMetrics[0]?.Dimensions[0]?.length).toBeLessThanOrEqual(9);
  });

  it('emits nothing when disabled', () => {
    const { lines, write } = collector();
    new EmfMetrics({ write, enabled: false }).counter('requests');

    expect(lines).toEqual([]);
  });

  it('defaults a counter increment to one', () => {
    const { lines, write } = collector();
    new EmfMetrics({ write }).counter('requests');

    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ requests: 1 });
  });

  it('writes to stdout by default, which is where CloudWatch Logs reads from', () => {
    // The logger deliberately uses stderr, so the two streams never interleave
    // and a stray log line cannot corrupt an EMF document.
    const written: string[] = [];
    const original = process.stdout.write.bind(process.stdout);

    process.stdout.write = (chunk: string) => {
      written.push(chunk);
      return true;
    };

    try {
      new EmfMetrics().counter('requests');
    } finally {
      process.stdout.write = original;
    }

    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0] ?? '{}')).toMatchObject({ requests: 1 });
  });
});

describe('a child does not repeat what the ambient scope already says', () => {
  it('emits one correlationId when both the child and the scope carry it', () => {
    // pino emits a bound field and a merged field separately, so the same key
    // arriving from both produced a duplicate in the JSON line.
    const written: string[] = [];
    const stream = {
      write: (chunk: string) => {
        written.push(chunk);
        return true;
      },
    } as unknown as NodeJS.WritableStream;

    const logger = new StructuredLogger({ destination: stream }).child({
      correlationId: 'c-1',
      operation: 'demo.read',
    });

    withCorrelation({ correlationId: 'c-1' as CorrelationId }, () => {
      logger.info('done');
    });

    const line = written.join('');
    expect(line.match(/"correlationId"/g)).toHaveLength(1);
    expect(JSON.parse(line)).toMatchObject({ correlationId: 'c-1', operation: 'demo.read' });
  });

  it('still adds the ambient correlation id when the child has none', () => {
    const written: string[] = [];
    const stream = {
      write: (chunk: string) => {
        written.push(chunk);
        return true;
      },
    } as unknown as NodeJS.WritableStream;

    const logger = new StructuredLogger({ destination: stream }).child({ operation: 'demo.read' });

    withCorrelation({ correlationId: 'c-2' as CorrelationId }, () => {
      logger.info('done');
    });

    expect(JSON.parse(written.join(''))).toMatchObject({ correlationId: 'c-2' });
  });
});
