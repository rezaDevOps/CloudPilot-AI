import type { MetricDimensions, MetricsPort, MetricUnit } from '@cloudpilot/kernel';

/**
 * Metrics as CloudWatch Embedded Metric Format.
 *
 * EMF is a JSON document on stdout that CloudWatch Logs parses into metrics, so
 * emitting one needs no SDK, no credentials and no network call — which is why
 * `MetricsPort` can be synchronous and fire-and-forget without a buffer that
 * might lose data on exit.
 *
 * @see https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch_Embedded_Metric_Format_Specification.html
 */

export interface EmfMetricsOptions {
  readonly namespace?: string;
  /** Dimensions attached to every metric, such as service and environment. */
  readonly defaultDimensions?: MetricDimensions;
  readonly write?: (line: string) => void;
  readonly now?: () => number;
  /** When false, nothing is emitted. Off outside AWS, where nothing consumes it. */
  readonly enabled?: boolean;
}

/**
 * CloudWatch caps a metric at 30 dimensions, and every distinct combination
 * creates a billable series. Exceeding this is nearly always an accident — a
 * correlation id used as a dimension — so it is truncated rather than
 * propagated into a surprise invoice.
 */
const MAX_DIMENSIONS = 9;

export class EmfMetrics implements MetricsPort {
  readonly #namespace: string;
  readonly #defaults: MetricDimensions;
  readonly #write: (line: string) => void;
  readonly #now: () => number;
  readonly #enabled: boolean;

  public constructor(options: EmfMetricsOptions = {}) {
    this.#namespace = options.namespace ?? 'CloudPilot';
    this.#defaults = options.defaultDimensions ?? {};
    // stdout is where CloudWatch Logs reads from; the logger deliberately uses
    // stderr so the two never interleave.
    this.#write = options.write ?? ((line) => process.stdout.write(`${line}\n`));
    this.#now = options.now ?? Date.now;
    this.#enabled = options.enabled ?? true;
  }

  public counter(name: string, value = 1, dimensions: MetricDimensions = {}): void {
    this.#emit(name, value, 'Count', dimensions);
  }

  public gauge(name: string, value: number, dimensions: MetricDimensions = {}): void {
    this.#emit(name, value, 'None', dimensions);
  }

  public histogram(
    name: string,
    value: number,
    unit: MetricUnit,
    dimensions: MetricDimensions = {},
  ): void {
    this.#emit(name, value, unit, dimensions);
  }

  #emit(name: string, value: number, unit: MetricUnit, dimensions: MetricDimensions): void {
    if (!this.#enabled) return;

    const merged = { ...this.#defaults, ...dimensions };
    const keys = Object.keys(merged).slice(0, MAX_DIMENSIONS);

    const document = {
      _aws: {
        Timestamp: this.#now(),
        CloudWatchMetrics: [
          {
            Namespace: this.#namespace,
            Dimensions: [keys],
            Metrics: [{ Name: name, Unit: unit }],
          },
        ],
      },
      ...Object.fromEntries(keys.map((key) => [key, merged[key]])),
      [name]: value,
    };

    this.#write(JSON.stringify(document));
  }
}
