import { SpanStatusCode, trace, type Span as OtelSpan, type Tracer } from '@opentelemetry/api';
import type { Span, SpanAttributes, TraceContext, TracingPort } from '@cloudpilot/kernel';
import { isCloudPilotError } from '@cloudpilot/shared';
import type { CorrelationId } from '@cloudpilot/types';

import { currentCorrelation } from './correlation.js';

/**
 * Tracing over OpenTelemetry.
 *
 * Depends on `@opentelemetry/api` only — never the SDK. The API is a facade
 * that no-ops until a provider is registered, which means the *runtime* decides
 * how traces are exported: ADOT auto-instrumentation under AgentCore, a
 * collector elsewhere, nothing in a unit test. Bundling an SDK here would make
 * that choice for every host and pull an exporter into every process.
 */

export interface OtelTracingOptions {
  readonly serviceName?: string;
  readonly version?: string;
  /** When false, spans are not created at all. */
  readonly enabled?: boolean;
}

export class OtelTracing implements TracingPort {
  readonly #tracer: Tracer;
  readonly #enabled: boolean;

  public constructor(options: OtelTracingOptions = {}) {
    this.#tracer = trace.getTracer(options.serviceName ?? 'cloudpilot', options.version ?? '0.1.0');
    this.#enabled = options.enabled ?? true;
  }

  public async withSpan<T>(
    name: string,
    fn: (span: Span) => Promise<T>,
    attributes?: SpanAttributes,
  ): Promise<T> {
    if (!this.#enabled) return await fn(NO_OP_SPAN);

    return await this.#tracer.startActiveSpan(name, async (span): Promise<T> => {
      if (attributes !== undefined) span.setAttributes(attributes);

      // The correlation id is what ties a trace back to the logs and audit
      // records for the same request.
      const scope = currentCorrelation();
      if (scope !== undefined) span.setAttribute('cloudpilot.correlation_id', scope.correlationId);

      try {
        const result = await fn(wrap(span));
        span.setStatus({ code: SpanStatusCode.OK });
        return result;
      } catch (cause: unknown) {
        recordError(span, cause);
        // Re-thrown: tracing observes, it never alters control flow.
        throw cause;
      } finally {
        // In `finally` so a span is closed on every path. A leaked span is
        // invisible until traces quietly stop appearing.
        span.end();
      }
    });
  }

  public currentContext(): TraceContext | null {
    const active = trace.getActiveSpan();
    const scope = currentCorrelation();

    if (active === undefined) {
      return scope === undefined
        ? null
        : { traceId: '', spanId: '', correlationId: scope.correlationId };
    }

    const context = active.spanContext();

    return {
      traceId: context.traceId,
      spanId: context.spanId,
      correlationId: (scope?.correlationId ?? '') as CorrelationId,
    };
  }
}

function wrap(span: OtelSpan): Span {
  return {
    setAttribute: (key, value) => {
      span.setAttribute(key, value);
    },
    addEvent: (name, attributes) => {
      span.addEvent(name, attributes);
    },
    recordError: (error) => {
      recordError(span, error);
    },
  };
}

/**
 * Records a failure on a span.
 *
 * A `CloudPilotError` contributes its code and retryability as attributes, so a
 * trace can be filtered by failure kind rather than by string-matching a
 * message.
 */
function recordError(span: OtelSpan, cause: unknown): void {
  if (isCloudPilotError(cause)) {
    span.setAttribute('cloudpilot.error_code', cause.code);
    span.setAttribute('cloudpilot.retryable', cause.retryable);
  }

  span.recordException(cause instanceof Error ? cause : new Error(String(cause)));
  span.setStatus({
    code: SpanStatusCode.ERROR,
    message: cause instanceof Error ? cause.message : String(cause),
  });
}

const NO_OP_SPAN: Span = {
  /* eslint-disable @typescript-eslint/no-empty-function -- tracing disabled */
  setAttribute: () => {},
  addEvent: () => {},
  recordError: () => {},
  /* eslint-enable @typescript-eslint/no-empty-function */
};
