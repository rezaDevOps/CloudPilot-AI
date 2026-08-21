import { InfrastructureError, Money, err, ok } from '@cloudpilot/shared';
import type { CurrencyCode, Result } from '@cloudpilot/types';
import type { CloudPilotError } from '@cloudpilot/shared';

import { AWS, type CloudRequestContext, type ProviderId } from '../provider.js';
import type { CostGatewayPort } from './gateway.js';
import type { CostCapabilities, CostEntry, CostQuery, CostSeries } from './types.js';

/**
 * A cost gateway backed by fixed sample data.
 *
 * Exists so the platform produces a real report on a machine with no AWS
 * account — `pnpm report:weekly` in a terminal, and the web dashboard in a
 * browser. That is not a convenience: a tool that cannot be run until someone
 * has provisioned Cost Explorer access and accepted a $0.01-per-request bill is
 * a tool most people never try.
 *
 * It lives beside the port it implements, for the same reason the kernel ships
 * in-memory adapters beside its ports: the package that defines a contract is
 * the right place for the implementation every host needs offline. Three
 * entry points previously kept their own near-identical copy.
 *
 * Implementing `CostGatewayPort` rather than stubbing a layer higher means the
 * sample path exercises the same adapter, use case, renderer and summariser the
 * AWS path does — so what is demonstrated is the real system, not a mock of it.
 */
export class SampleCostGateway implements CostGatewayPort {
  public readonly provider: ProviderId = AWS;

  readonly #today: string;

  readonly #failForDays: number | undefined;

  /**
   * @param today Injectable so the split between periods is testable.
   * @param failForDays Makes queries of exactly this length fail.
   *
   * The failure mode exists for one reason: proving that a single failed widget
   * leaves the rest of a dashboard working requires a *deterministic* failure in
   * the real data path. Mocking the dispatcher would prove something about the
   * mock; failing here exercises the same error handling a real outage would.
   */
  public constructor(today: string = new Date().toISOString().slice(0, 10), failForDays?: number) {
    this.#today = today;
    this.#failForDays = failForDays;
  }

  public capabilities(): CostCapabilities {
    return {
      provider: AWS,
      displayName: 'Sample data (offline)',
      metrics: ['actual', 'amortized'],
      granularities: ['daily', 'monthly', 'total'],
      dimensions: ['service'],
      supportsTagGrouping: false,
      // Nothing is billed for sample data.
      billsPerRequest: false,
    };
  }

  public query(
    query: CostQuery,
    _context: CloudRequestContext,
  ): Promise<Result<CostSeries, CloudPilotError>> {
    if (this.#failForDays !== undefined && daysIn(query.period) === this.#failForDays) {
      return Promise.resolve(
        err(
          new InfrastructureError('The sample gateway was configured to fail for this period', {
            context: { days: this.#failForDays },
          }),
        ),
      );
    }

    // The current period ends today (exclusive); the comparison period ends
    // where it begins. Splitting on that boundary means week-over-week movement
    // is genuinely computed from two different data sets rather than fabricated.
    const isCurrentPeriod = query.period.end >= this.#today;
    const rows = isCurrentPeriod ? CURRENT_PERIOD : PREVIOUS_PERIOD;

    const entries: CostEntry[] = [];
    for (const [service, amount] of rows) {
      const money = Money.fromDecimalString(amount, 'USD');
      if (!money.ok) continue;

      entries.push({
        period: query.period,
        dimensions: { service },
        amount: money.value,
        estimated: false,
      });
    }

    return Promise.resolve(
      ok({
        period: query.period,
        granularity: query.granularity,
        metric: query.metric,
        currency: 'USD' as CurrencyCode,
        entries,
        metadata: {
          provider: AWS,
          requestCount: 0,
          truncated: false,
          containsEstimates: false,
        },
      }),
    );
  }
}

/** Amounts carry sub-cent precision, exercising the exact `Money` path. */
const CURRENT_PERIOD: readonly (readonly [string, string])[] = [
  ['Amazon Elastic Compute Cloud - Compute', '412.6041823750'],
  ['Amazon Relational Database Service', '198.3017400000'],
  ['Amazon Simple Storage Service', '78.0412900000'],
  ['Amazon CloudFront', '54.2200000000'],
  ['AWS Lambda', '8.9012340000'],
  ['Amazon CloudWatch', '31.4507000000'],
  ['Amazon Virtual Private Cloud', '22.8100000000'],
  ['AWS Key Management Service', '4.0300000000'],
  ['Amazon Route 53', '2.5000000000'],
  ['Amazon Simple Notification Service', '0.3400000000'],
  ['AWS Secrets Manager', '1.2000000000'],
  ['Amazon EventBridge', '0.0000000123'],
];

const PREVIOUS_PERIOD: readonly (readonly [string, string])[] = [
  ['Amazon Elastic Compute Cloud - Compute', '326.4000000000'],
  ['Amazon Relational Database Service', '197.9800000000'],
  ['Amazon Simple Storage Service', '65.6400000000'],
  ['Amazon CloudFront', '58.7100000000'],
  ['Amazon CloudWatch', '29.8800000000'],
  ['Amazon Virtual Private Cloud', '22.8100000000'],
  ['AWS Key Management Service', '4.0300000000'],
  ['Amazon Route 53', '2.5000000000'],
  ['Amazon Simple Notification Service', '0.4100000000'],
  ['AWS Secrets Manager', '1.2000000000'],
];

/** Whole days in a half-open `[start, end)` period. */
function daysIn(period: { readonly start: string; readonly end: string }): number {
  const start = Date.parse(`${period.start}T00:00:00Z`);
  const end = Date.parse(`${period.end}T00:00:00Z`);

  return Math.round((end - start) / 86_400_000);
}
