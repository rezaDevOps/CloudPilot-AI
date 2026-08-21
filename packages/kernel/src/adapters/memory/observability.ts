import type { CorrelationId } from '@cloudpilot/types';

import type {
  LogFields,
  LoggerPort,
  LogLevel,
  MetricDimensions,
  MetricsPort,
  MetricUnit,
  Span,
  SpanAttributes,
  TraceContext,
  TracingPort,
} from '../../ports/observability.js';

export interface CapturedLog {
  readonly level: LogLevel;
  readonly message: string;
  readonly fields: LogFields;
  readonly error?: unknown;
}

/**
 * A logger that records instead of writing.
 *
 * Lets a test assert that a retry was reported or a policy denial logged —
 * observability is part of the contract, not decoration, so it deserves
 * assertions.
 */
export class InMemoryLogger implements LoggerPort {
  readonly #logs: CapturedLog[];
  readonly #bound: LogFields;

  public constructor(bound: LogFields = {}, sink?: CapturedLog[]) {
    this.#bound = bound;
    this.#logs = sink ?? [];
  }

  public get logs(): readonly CapturedLog[] {
    return this.#logs;
  }

  public trace(message: string, fields?: LogFields): void {
    this.#record('trace', message, fields);
  }

  public debug(message: string, fields?: LogFields): void {
    this.#record('debug', message, fields);
  }

  public info(message: string, fields?: LogFields): void {
    this.#record('info', message, fields);
  }

  public warn(message: string, fields?: LogFields): void {
    this.#record('warn', message, fields);
  }

  public error(message: string, error?: unknown, fields?: LogFields): void {
    this.#record('error', message, fields, error);
  }

  public fatal(message: string, error?: unknown, fields?: LogFields): void {
    this.#record('fatal', message, fields, error);
  }

  public child(fields: LogFields): LoggerPort {
    return new InMemoryLogger({ ...this.#bound, ...fields }, this.#logs);
  }

  public clear(): void {
    this.#logs.length = 0;
  }

  #record(level: LogLevel, message: string, fields?: LogFields, error?: unknown): void {
    this.#logs.push({
      level,
      message,
      fields: { ...this.#bound, ...fields },
      ...(error === undefined ? {} : { error }),
    });
  }
}

/**
 * Discards everything. The default when no logger is bound.
 *
 * Every method is intentionally a no-op; the class exists so call sites never
 * need a null check on the logger.
 */
export class NoOpLogger implements LoggerPort {
  // Parameters are declared even though they are discarded: a zero-arity method
  // satisfies the interface structurally, but callers holding the concrete type
  // could not pass arguments to it.
  /* eslint-disable @typescript-eslint/no-empty-function -- discarding is the entire purpose */
  public trace(_message: string, _fields?: LogFields): void {}
  public debug(_message: string, _fields?: LogFields): void {}
  public info(_message: string, _fields?: LogFields): void {}
  public warn(_message: string, _fields?: LogFields): void {}
  public error(_message: string, _error?: unknown, _fields?: LogFields): void {}
  public fatal(_message: string, _error?: unknown, _fields?: LogFields): void {}
  /* eslint-enable @typescript-eslint/no-empty-function */

  public child(_fields?: LogFields): LoggerPort {
    return this;
  }
}

export interface RecordedMetric {
  readonly kind: 'counter' | 'gauge' | 'histogram';
  readonly name: string;
  readonly value: number;
  readonly unit?: MetricUnit;
  readonly dimensions: MetricDimensions;
}

/**
 * Records metrics so tests can assert on them.
 *
 * Valuable beyond convenience: "a Cost Explorer call was made exactly once"
 * is a cost-correctness assertion, and this is what makes it expressible.
 */
export class InMemoryMetrics implements MetricsPort {
  readonly #recorded: RecordedMetric[] = [];

  public get recorded(): readonly RecordedMetric[] {
    return this.#recorded;
  }

  public counter(name: string, value = 1, dimensions: MetricDimensions = {}): void {
    this.#recorded.push({ kind: 'counter', name, value, dimensions });
  }

  public gauge(name: string, value: number, dimensions: MetricDimensions = {}): void {
    this.#recorded.push({ kind: 'gauge', name, value, dimensions });
  }

  public histogram(
    name: string,
    value: number,
    unit: MetricUnit,
    dimensions: MetricDimensions = {},
  ): void {
    this.#recorded.push({ kind: 'histogram', name, value, unit, dimensions });
  }

  /** Sum of every counter recorded under `name`. */
  public counterTotal(name: string): number {
    return this.#recorded
      .filter((metric) => metric.kind === 'counter' && metric.name === name)
      .reduce((total, metric) => total + metric.value, 0);
  }

  public clear(): void {
    this.#recorded.length = 0;
  }
}

/** A span that records nothing. Satisfies the interface without allocating state. */
class NoOpSpan implements Span {
  /* eslint-disable @typescript-eslint/no-empty-function -- discarding is the entire purpose */
  public setAttribute(_key: string, _value: string | number | boolean): void {}
  public addEvent(_name: string, _attributes?: SpanAttributes): void {}
  public recordError(_error: unknown): void {}
  /* eslint-enable @typescript-eslint/no-empty-function */
}

/**
 * Runs the callback without producing spans.
 *
 * Still invokes `fn` and propagates its result, so swapping in real tracing
 * later cannot change behaviour — only visibility.
 */
export class NoOpTracer implements TracingPort {
  public async withSpan<T>(
    _name: string,
    fn: (span: Span) => Promise<T>,
    _attributes?: SpanAttributes,
  ): Promise<T> {
    return await fn(new NoOpSpan());
  }

  public currentContext(): TraceContext | null {
    return null;
  }
}

/** Records span names and nesting, for asserting instrumentation exists. */
export class InMemoryTracer implements TracingPort {
  readonly #spans: string[] = [];
  readonly #context: TraceContext | null;

  public constructor(correlationId?: CorrelationId) {
    this.#context =
      correlationId === undefined ? null : { traceId: 'trace', spanId: 'span', correlationId };
  }

  public get spans(): readonly string[] {
    return this.#spans;
  }

  public async withSpan<T>(
    name: string,
    fn: (span: Span) => Promise<T>,
    _attributes?: SpanAttributes,
  ): Promise<T> {
    this.#spans.push(name);
    return await fn(new NoOpSpan());
  }

  public currentContext(): TraceContext | null {
    return this.#context;
  }
}
