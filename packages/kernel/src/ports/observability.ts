import type { CorrelationId, JsonValue } from '@cloudpilot/types';

import { createPortToken, type PortToken } from './token.js';

// ── Logging ─────────────────────────────────────────────────────────────────

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

/** Structured fields. JSON-safe so a log line can never fail to serialize. */
export type LogFields = Readonly<Record<string, JsonValue>>;

/**
 * Structured logging.
 *
 * Deliberately has no `format` or template concept: messages are constants and
 * variables go in `fields`, which keeps log lines aggregatable. A message built
 * by interpolation produces a unique string per invocation and cannot be
 * grouped, alerted on, or counted.
 */
export interface LoggerPort {
  trace(message: string, fields?: LogFields): void;
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, error?: unknown, fields?: LogFields): void;
  fatal(message: string, error?: unknown, fields?: LogFields): void;

  /** Derives a logger that attaches `fields` to every subsequent line. */
  child(fields: LogFields): LoggerPort;
}

// ── Metrics ─────────────────────────────────────────────────────────────────

export type MetricDimensions = Readonly<Record<string, string>>;

export type MetricUnit = 'Count' | 'Milliseconds' | 'Seconds' | 'Bytes' | 'Percent' | 'None';

/**
 * Metric emission.
 *
 * Synchronous and returning `void` on purpose: metrics are fire-and-forget, and
 * a failed metric must never fail the operation that emitted it. Adapters
 * buffer internally.
 *
 * Keep dimension cardinality low. A dimension carrying a correlation id or an
 * account id multiplies stored series and is the usual cause of a surprise
 * CloudWatch bill — that detail belongs in a log or trace, not a metric.
 */
export interface MetricsPort {
  counter(name: string, value?: number, dimensions?: MetricDimensions): void;
  gauge(name: string, value: number, dimensions?: MetricDimensions): void;
  histogram(name: string, value: number, unit: MetricUnit, dimensions?: MetricDimensions): void;
}

// ── Tracing ─────────────────────────────────────────────────────────────────

export type SpanAttributes = Readonly<Record<string, string | number | boolean>>;

export interface Span {
  setAttribute(key: string, value: string | number | boolean): void;
  addEvent(name: string, attributes?: SpanAttributes): void;
  recordError(error: unknown): void;
}

/**
 * W3C trace context, propagated across process boundaries.
 *
 * Carried as headers into the MCP server and AgentCore rather than as log
 * fields, which is why tracing is a separate port from logging.
 */
export interface TraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly correlationId: CorrelationId;
}

export interface TracingPort {
  /**
   * Runs `fn` inside a span, closing it on both success and failure.
   *
   * Callback-scoped rather than `start()`/`end()` because an early return or a
   * thrown error would otherwise leak an unclosed span — a leak that is
   * invisible until traces silently stop appearing.
   */
  withSpan<T>(
    name: string,
    fn: (span: Span) => Promise<T>,
    attributes?: SpanAttributes,
  ): Promise<T>;

  /** The active context, or `null` outside any span. */
  currentContext(): TraceContext | null;
}

export const LOGGER_PORT: PortToken<LoggerPort> = createPortToken(
  'observability.logger',
  'Structured, correlated logging',
);

export const METRICS_PORT: PortToken<MetricsPort> = createPortToken(
  'observability.metrics',
  'Counters, gauges and histograms',
);

export const TRACING_PORT: PortToken<TracingPort> = createPortToken(
  'observability.tracing',
  'Distributed tracing spans and context propagation',
);
