/**
 * `@cloudpilot/logging` — the observability adapter.
 *
 * Implements the kernel's `LoggerPort`, `TracingPort` and `MetricsPort` over
 * pino, OpenTelemetry and CloudWatch EMF. Every layer above depends on the
 * ports; this binding is chosen once, at the composition root.
 *
 * Two deliberate constraints:
 *
 * - Only `@opentelemetry/api` is used, never the SDK. The API no-ops until a
 *   provider is registered, so the runtime decides how traces are exported —
 *   ADOT under AgentCore, a collector elsewhere, nothing in a test.
 * - Logs go to **stderr**, metrics to **stdout**. A CLI's stdout is its output
 *   and an MCP server's stdout carries JSON-RPC; a log line there would corrupt
 *   piped output in one case and break the protocol in the other.
 */

export { correlationFields, currentCorrelation, withCorrelation } from './correlation.js';
export type { CorrelationScope } from './correlation.js';

export { StructuredLogger } from './logger.js';
export type { LogLevel, PinoLoggerOptions } from './logger.js';

export { OtelTracing } from './tracing.js';
export type { OtelTracingOptions } from './tracing.js';

export { EmfMetrics } from './metrics.js';
export type { EmfMetricsOptions } from './metrics.js';
