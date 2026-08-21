import type { AuditEvent, AuditPort, PortResult } from '@cloudpilot/kernel';
import { InfrastructureError, err, ok } from '@cloudpilot/shared';
import type { JsonValue } from '@cloudpilot/types';

import type { AuditLogWriter } from '../clients.js';

/**
 * A durable audit sink backed by CloudWatch Logs.
 *
 * `InMemoryAuditSink` loses the trail when the process ends, which on Lambda is
 * every few minutes. Audit is the compliance artefact the platform promised, and
 * an artefact that evaporates is not one — this was the production blocker M9
 * opened with.
 *
 * **Why CloudWatch Logs rather than DynamoDB.** `AuditPort` is a single method,
 * `record`, and nothing in the platform reads audit back — `InMemoryAuditSink`'s
 * `events` and `findByAction` are test affordances, not part of the port. The
 * contract is append-only, which is exactly what a log group is. A table would
 * buy query-by-actor that nothing asks for, at the cost of a schema, capacity
 * and a second thing to back up. Logs Insights already answers the questions a
 * reviewer actually has, and a log group gives retention and access control for
 * free.
 *
 * A dedicated log group, not the application's: audit retention is a compliance
 * decision and operational log retention is a cost decision, and they should not
 * be the same knob.
 *
 * **Write-through, not buffered.** Lambda freezes an execution environment
 * between invocations, so anything sitting in a buffer at freeze time is lost —
 * silently, which is the worst way to lose an audit record. A high-volume
 * deployment should batch behind an explicit flush; this one prefers the record.
 */
export interface CloudWatchAuditSinkOptions {
  readonly writer: AuditLogWriter;
  /** Injectable for tests; the event's own timestamp is authoritative. */
  readonly now?: () => number;
}

export class CloudWatchAuditSink implements AuditPort {
  readonly #writer: AuditLogWriter;
  readonly #now: () => number;

  public constructor(options: CloudWatchAuditSinkOptions) {
    this.#writer = options.writer;
    this.#now = options.now ?? Date.now;
  }

  public async record(event: AuditEvent): PortResult<void> {
    const written = await this.#writer.write({
      timestamp: timestampOf(event, this.#now),
      message: JSON.stringify(toRecord(event)),
    });

    if (!written.ok) {
      // Wrapped rather than passed through: `toCloudPilotError` returns an
      // existing platform error unchanged, which would drop the context saying
      // *which* sink failed — the one thing an operator needs from this line.
      //
      // Returned rather than thrown. The dispatcher already treats a failed
      // record as loggable-but-not-fatal — an unavailable sink must not become
      // an outage — and it logs the gap at error level so it stays visible.
      return err(
        new InfrastructureError('Audit record could not be written', {
          cause: written.error,
          context: { sink: 'cloudwatch-audit' },
        }),
      );
    }

    return ok(undefined);
  }
}

/**
 * The shape written to the log group.
 *
 * Flat and explicitly enumerated. Spreading the event would carry whatever a
 * future field happens to hold into a compliance record, and audit is precisely
 * where "whatever happens to be there" is the wrong default.
 *
 * Every field the deployment brief requires is present: correlation id,
 * principal, tenant, operation, outcome, timestamp, transport, and the safe
 * metadata the dispatcher chose to attach.
 */
function toRecord(event: AuditEvent): Readonly<Record<string, JsonValue>> {
  return {
    // Named so a Logs Insights filter reads naturally and so this is
    // distinguishable at a glance from an application log line.
    type: 'audit',
    occurredAt: event.occurredAt,
    correlationId: event.correlationId,
    operation: event.action,
    outcome: event.outcome,
    principal: {
      id: event.principal.id,
      type: event.principal.type,
      roles: [...event.principal.roles],
      // The identity's tenant *claim*. The resolved estate arrives in
      // `attributes.tenantId`, which is the authoritative one.
      ...(event.principal.tenantId === undefined
        ? {}
        : { claimedTenantId: event.principal.tenantId }),
    },
    ...(event.resource === undefined
      ? {}
      : { resource: { type: event.resource.type, id: event.resource.id } }),
    attributes: event.attributes,
  };
}

/**
 * The log event's timestamp.
 *
 * CloudWatch rejects events too far outside its accepted window, so a malformed
 * `occurredAt` falls back to now rather than failing the write. Losing a
 * timestamp's precision is better than losing the record; the event's own
 * `occurredAt` is preserved in the message either way.
 */
function timestampOf(event: AuditEvent, now: () => number): number {
  const parsed = Date.parse(event.occurredAt);
  return Number.isNaN(parsed) ? now() : parsed;
}
