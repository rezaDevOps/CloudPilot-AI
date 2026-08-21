import { withCorrelation } from '@cloudpilot/logging';
import type { Principal } from '@cloudpilot/kernel';
import type { CorrelationId, Iso8601Date, Namespace, OperationId } from '@cloudpilot/types';

import type { Container } from './composition/container.js';

/**
 * The scheduled weekly report.
 *
 * A composition-root adapter and nothing more. It resolves a context, invokes
 * **the existing operation** and writes what comes back. There is no report
 * logic here — no ranking, no deltas, no formatting, no summarisation — because
 * all of it already exists in `plugins/finops` and a second copy would be a
 * second answer to the same question.
 *
 * ```
 * EventBridge → this → dispatcher → FinOps plugin → StoragePort → S3
 * ```
 *
 * Everything the interactive path guarantees is preserved because it is the same
 * path: the dispatcher validates input, authorizes, evaluates policy, traces,
 * records audit and measures. Nothing is bypassed and nothing is special-cased
 * for being scheduled.
 */

/**
 * The identity a scheduled run acts as.
 *
 * A **service** principal, not a fabricated human. An audit trail that shows a
 * person generating a report at 08:00 every Monday is a trail that lies, and the
 * first incident review would catch it. `type: 'service'` is already in the
 * `Principal` union precisely so this case does not need to pretend.
 *
 * It is not a bypass either: this principal goes through the same authorization
 * and policy evaluation as any other, and a deployment that denies it gets a
 * denied audit record rather than a silent success.
 */
export const SCHEDULER_PRINCIPAL: Principal = {
  id: 'cloudpilot-scheduler',
  type: 'service',
  roles: ['scheduler'],
};

const WEEKLY_REPORT = 'finops.reports.weekly.get' as OperationId;

/** Where reports live. The adapter maps this to a key prefix, never a bucket. */
const REPORTS_NAMESPACE = 'finops' as Namespace;

export interface WeeklyReportResult {
  readonly correlationId: CorrelationId;
  /** The storage key written, for the log line and the return value. */
  readonly key: string;
  readonly period: { readonly start: string; readonly end: string };
  readonly total: string;
}

export interface WeeklyReportFailure {
  readonly correlationId: CorrelationId;
  readonly errorCode: string;
}

export async function runWeeklyReport(
  container: Container,
  options: { readonly correlationId?: CorrelationId } = {},
): Promise<WeeklyReportResult | WeeklyReportFailure> {
  const correlationId = options.correlationId ?? (crypto.randomUUID() as CorrelationId);

  return await withCorrelation({ correlationId }, async () => {
    const logger = container.logger.child({ job: 'weekly-report', correlationId });

    // Resolved through the port, exactly as a browser request does. A scheduled
    // run operates on a tenant's estate, so its audit record must name that
    // estate rather than leaving it blank.
    const tenant = await container.tenants.resolve(SCHEDULER_PRINCIPAL);
    if (!tenant.ok) {
      logger.error('Could not resolve a tenant for the scheduled run', tenant.error);
      return { correlationId, errorCode: tenant.error.code };
    }

    logger.info('Weekly report starting', {
      tenantId: tenant.value.tenantId,
      accountId: tenant.value.defaultAccountId,
    });

    const dispatched = await container.dispatcher.dispatch({
      operationId: WEEKLY_REPORT,
      // The schedule the plugin already declares: seven days, compared to the
      // preceding period, with the narrative.
      input: { days: 7, compareToPrevious: true, includeSummary: true },
      principal: SCHEDULER_PRINCIPAL,
      tenant: tenant.value,
      transport: 'rest',
      correlationId,
    });

    if (!dispatched.ok) {
      // Already audited and measured by the dispatcher; this line is the
      // operator-facing summary.
      logger.error('Weekly report failed', dispatched.error, {
        errorCode: dispatched.error.code,
      });
      return { correlationId, errorCode: dispatched.error.code };
    }

    const report = dispatched.value.output as {
      readonly period: { readonly start: string; readonly end: string };
      readonly total: string;
      readonly markdown: string;
      readonly currency: string;
    };

    // Keyed by tenant and period end. Deterministic, so a re-run overwrites the
    // week it regenerated rather than accumulating a second copy — and S3
    // versioning keeps the previous one.
    const key = `${tenant.value.tenantId}/${report.period.end as Iso8601Date}.json`;

    const stored = await container.storage.put(REPORTS_NAMESPACE, key, {
      tenantId: tenant.value.tenantId,
      accountId: tenant.value.defaultAccountId,
      generatedAt: new Date().toISOString(),
      correlationId,
      period: report.period,
      currency: report.currency,
      total: report.total,
      markdown: report.markdown,
    });

    if (!stored.ok) {
      logger.error('Weekly report could not be stored', stored.error, {
        errorCode: stored.error.code,
      });
      return { correlationId, errorCode: stored.error.code };
    }

    logger.info('Weekly report stored', { key, total: report.total });

    return { correlationId, key, period: report.period, total: report.total };
  });
}
