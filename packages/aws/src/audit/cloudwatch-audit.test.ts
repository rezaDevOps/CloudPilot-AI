import type { AuditEvent } from '@cloudpilot/kernel';
import { InfrastructureError, err, ok } from '@cloudpilot/shared';
import type { CorrelationId, Iso8601DateTime } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';

import type { AuditLogEvent, AuditLogWriter } from '../clients.js';
import { CloudWatchAuditSink } from './cloudwatch-audit.js';

/**
 * The durable audit trail.
 *
 * These assert the two things a compliance reviewer depends on: that every
 * required field survives the write, and that nothing else does — an audit
 * record is the last place a stray field should be carried along by a spread.
 */

function writer(): {
  readonly port: AuditLogWriter;
  readonly written: AuditLogEvent[];
  fail: boolean;
} {
  const written: AuditLogEvent[] = [];
  const state = {
    written,
    fail: false,
    port: {
      write: (event: AuditLogEvent) => {
        if (state.fail) return Promise.resolve(err(new InfrastructureError('logs unavailable')));
        written.push(event);
        return Promise.resolve(ok(undefined));
      },
    },
  };
  return state;
}

function event(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    action: 'finops.reports.weekly.get',
    principal: { id: 'op', type: 'user', roles: ['operator'] },
    resource: { type: 'operation', id: 'finops.reports.weekly.get' },
    outcome: 'success',
    occurredAt: '2026-08-17T08:00:00.000Z' as Iso8601DateTime,
    correlationId: 'corr-1' as CorrelationId,
    attributes: { transport: 'rest', tenantId: 'acme', accountId: '111122223333' },
    ...overrides,
  };
}

function recordOf(state: ReturnType<typeof writer>): Record<string, unknown> {
  return JSON.parse(state.written[0]?.message ?? '{}') as Record<string, unknown>;
}

describe('every field a reviewer needs survives the write', () => {
  it('preserves correlation, operation, outcome, timestamp, transport and tenant', async () => {
    const state = writer();
    await new CloudWatchAuditSink({ writer: state.port }).record(event());

    expect(recordOf(state)).toMatchObject({
      type: 'audit',
      correlationId: 'corr-1',
      operation: 'finops.reports.weekly.get',
      outcome: 'success',
      occurredAt: '2026-08-17T08:00:00.000Z',
      attributes: { transport: 'rest', tenantId: 'acme', accountId: '111122223333' },
    });
  });

  it('preserves the principal without inventing one', async () => {
    const state = writer();
    await new CloudWatchAuditSink({ writer: state.port }).record(event());

    expect(recordOf(state)['principal']).toEqual({
      id: 'op',
      type: 'user',
      roles: ['operator'],
    });
  });

  it('distinguishes a claimed tenant from the resolved one', async () => {
    // `principal.tenantId` is what the identity asserts; `attributes.tenantId`
    // is what tenant resolution decided. Conflating them would hide exactly the
    // discrepancy an investigation looks for.
    const state = writer();
    await new CloudWatchAuditSink({ writer: state.port }).record(
      event({ principal: { id: 'op', type: 'user', roles: [], tenantId: 'claimed' } }),
    );

    const written = recordOf(state);
    expect(written['principal']).toMatchObject({ claimedTenantId: 'claimed' });
    expect(written['attributes']).toMatchObject({ tenantId: 'acme' });
  });

  it('records a denial, which is the event a reviewer is looking for', async () => {
    const state = writer();
    await new CloudWatchAuditSink({ writer: state.port }).record(
      event({ outcome: 'denied', attributes: { transport: 'rest', errorCode: 'UNAUTHORIZED' } }),
    );

    expect(recordOf(state)).toMatchObject({
      outcome: 'denied',
      attributes: { errorCode: 'UNAUTHORIZED' },
    });
  });

  it('uses the event timestamp for the log event, not the wall clock', async () => {
    const state = writer();
    await new CloudWatchAuditSink({ writer: state.port, now: () => 0 }).record(event());

    expect(state.written[0]?.timestamp).toBe(Date.parse('2026-08-17T08:00:00.000Z'));
  });
});

describe('nothing else survives the write', () => {
  it('carries no field the record does not name', async () => {
    // Enumerated rather than spread: a future field on `AuditEvent` must be a
    // deliberate addition here, not something that silently lands in a
    // compliance record.
    const state = writer();
    await new CloudWatchAuditSink({ writer: state.port }).record({
      ...event(),
      ...({ internalNote: 'do not disclose', sessionToken: 'shhh' } as Partial<AuditEvent>),
    });

    const raw = state.written[0]?.message ?? '';
    expect(raw).not.toContain('internalNote');
    expect(raw).not.toContain('sessionToken');
  });

  it('omits an absent resource rather than writing null', async () => {
    const state = writer();
    const { resource: _dropped, ...withoutResource } = event();

    await new CloudWatchAuditSink({ writer: state.port }).record(withoutResource);

    expect(Object.keys(recordOf(state))).not.toContain('resource');
  });
});

describe('an unavailable sink never becomes an outage', () => {
  it('returns a failure rather than throwing', async () => {
    // The dispatcher logs the gap at error level and completes the request; a
    // throw here would take down the operation the record was describing.
    const state = writer();
    state.fail = true;

    const result = await new CloudWatchAuditSink({ writer: state.port }).record(event());

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.context).toMatchObject({ sink: 'cloudwatch-audit' });
  });

  it('falls back to the wall clock for an unparseable timestamp', async () => {
    // CloudWatch rejects events outside its accepted window; losing precision
    // beats losing the record, and `occurredAt` is preserved in the message.
    const state = writer();
    await new CloudWatchAuditSink({ writer: state.port, now: () => 1_700_000_000_000 }).record(
      event({ occurredAt: 'not-a-date' as Iso8601DateTime }),
    );

    expect(state.written[0]?.timestamp).toBe(1_700_000_000_000);
    expect(recordOf(state)['occurredAt']).toBe('not-a-date');
  });
});
