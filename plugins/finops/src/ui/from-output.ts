import { DateRange, Money, ValidationError, err, ok } from '@cloudpilot/shared';
import type { CloudPilotError } from '@cloudpilot/shared';
import type { Result } from '@cloudpilot/types';

import { buildCostReport, type CostReport, type ServiceCost } from '../domain/cost-report.js';
import type { WeeklyReportOutput } from '../contracts.js';

/**
 * Rebuilds the domain report from the DTO the operation returned.
 *
 * The projections were written against `CostReport` because that is where the
 * meaning lives — ranks, shares and deltas are domain concepts, not transport
 * ones. But a widget's data arrives as the operation's output, on the far side
 * of a serialisation boundary and possibly of a network.
 *
 * Rather than duplicating the projections against the DTO — two paths that would
 * drift the first time a field was added — the DTO is mapped back. The mapping
 * is lossless because the DTO carries exactly what the domain computed:
 * `buildCostReport` re-derives ranks and shares and must agree with the values
 * that were sent, which is asserted in the tests. Disagreement would be a real
 * defect, and this is where it surfaces.
 *
 * Money is reconstructed from exact decimal strings, so nothing is rounded on
 * the way through.
 */
export function toCostReport(output: WeeklyReportOutput): Result<CostReport, CloudPilotError> {
  const period = DateRange.create(output.period.start, output.period.end);
  if (!period.ok) return period;

  const services: ServiceCost[] = [];
  for (const line of output.services) {
    const amount = Money.fromDecimalString(line.amount, output.currency);
    if (!amount.ok) return amount;
    services.push({ service: line.service, amount: amount.value });
  }

  // The previous period is reconstructed from the deltas, which is the only
  // place it survives. A service that appeared this period contributes nothing,
  // which is exactly what `isNew` means.
  const previousServices: ServiceCost[] = [];
  for (const delta of output.deltas) {
    const previous = Money.fromDecimalString(delta.previous, output.currency);
    if (!previous.ok) return previous;
    if (previous.value.isZero()) continue;
    previousServices.push({ service: delta.service, amount: previous.value });
  }

  const report = buildCostReport({
    period: period.value,
    currency: output.currency,
    services,
    ...(previousServices.length === 0 ? {} : { previousServices }),
    containsEstimates: output.containsEstimates,
  });

  if (!report.ok) return report;

  // The DTO's own total is authoritative — it came from the same domain call —
  // so a mismatch means the payload was altered in transit or assembled by
  // something other than this plugin. Better a widget-level failure than a
  // dashboard that quietly disagrees with itself.
  const declaredTotal = Money.fromDecimalString(output.total, output.currency);
  if (!declaredTotal.ok) return declaredTotal;

  if (!declaredTotal.value.equals(report.value.total)) {
    return err(
      new ValidationError('The report total does not match the sum of its services', {
        context: {
          declared: output.total,
          recomputed: report.value.total.toDecimalString(),
        },
      }),
    );
  }

  return ok(report.value);
}
