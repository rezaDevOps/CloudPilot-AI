import { InfrastructureError, err } from '@cloudpilot/shared';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { SCHEDULER_PRINCIPAL, runWeeklyReport } from '../../src/server/worker.js';
import { harness } from '../support/harness.js';

/**
 * The scheduled weekly report.
 *
 * The point of these is what they *cannot* find: any report logic. The worker
 * resolves a context, invokes the existing operation and writes what comes
 * back, so every assertion here is about the seam rather than about costs.
 */

describe('the scheduled run uses the existing operation', () => {
  it('produces a report and stores it', async () => {
    const container = await harness();
    const result = await runWeeklyReport(container);

    expect('key' in result).toBe(true);
    if (!('key' in result)) return;

    expect(result.total).toBe('814.3991463873');
    expect(result.key).toMatch(/^local\/\d{4}-\d{2}-\d{2}\.json$/);
  });

  it('dispatches the plugin operation rather than reimplementing it', async () => {
    let dispatchedOperation: string | undefined;
    const container = await harness();

    const dispatcher = container.dispatcher as unknown as {
      dispatch: (request: { operationId: string }) => Promise<unknown>;
    };
    const original = dispatcher.dispatch.bind(dispatcher);
    dispatcher.dispatch = async (request) => {
      dispatchedOperation = request.operationId;
      return await original(request);
    };

    await runWeeklyReport(container);

    expect(dispatchedOperation).toBe('finops.reports.weekly.get');
  });

  it('writes the markdown the plugin rendered, not one it built', async () => {
    const container = await harness();
    const result = await runWeeklyReport(container);
    if (!('key' in result)) throw new Error('expected a report');

    const stored = await container.storage.get(
      'finops' as never,
      result.key,
      z.object({ markdown: z.string(), total: z.string(), correlationId: z.string() }),
    );

    expect(stored.ok && stored.value?.markdown).toContain('# AWS Cost Report');
    expect(stored.ok && stored.value?.total).toBe('814.3991463873');
  });
});

describe('the scheduler acts as a service, not a person', () => {
  it('uses a service principal', async () => {
    // An audit trail showing a human generating a report at 08:00 every Monday
    // is a trail that lies.
    expect(SCHEDULER_PRINCIPAL).toMatchObject({ type: 'service', id: 'cloudpilot-scheduler' });
    expect(SCHEDULER_PRINCIPAL.roles).toEqual(['scheduler']);
  });

  it('passes through authorization rather than bypassing it', async () => {
    // Not a back door: a deployment that denies the scheduler gets a denied
    // audit record, not a silent success.
    const container = await harness();
    const dispatcher = container.dispatcher as unknown as { dispatch: () => Promise<unknown> };
    dispatcher.dispatch = () => Promise.resolve(err(new InfrastructureError('denied')));

    const result = await runWeeklyReport(container);

    expect('errorCode' in result).toBe(true);
  });

  it('records the resolved tenant and account in the audit trail', async () => {
    const container = await harness();
    await runWeeklyReport(container);

    // The dispatcher writes the audit record; this asserts the worker gave it a
    // tenant to record.
    const audit = container.dispatcherDependencies.audit as unknown as {
      events: readonly { attributes: Record<string, unknown> }[];
    };

    expect(audit.events.at(-1)?.attributes).toMatchObject({
      tenantId: 'local',
      accountId: '000000000000',
    });
  });
});

describe('correlation and failure reporting', () => {
  it('threads one correlation id through the whole run', async () => {
    const container = await harness();
    const result = await runWeeklyReport(container, { correlationId: 'sched-1' as never });

    expect(result.correlationId).toBe('sched-1');

    const audit = container.dispatcherDependencies.audit as unknown as {
      events: readonly { correlationId: string }[];
    };
    expect(audit.events.at(-1)?.correlationId).toBe('sched-1');
  });

  it('reports a storage failure rather than claiming success', async () => {
    const container = await harness();
    const storage = container.storage as unknown as { put: () => Promise<unknown> };
    storage.put = () => Promise.resolve(err(new InfrastructureError('s3 unavailable')));

    const result = await runWeeklyReport(container);

    expect('errorCode' in result && result.errorCode).toBe('INFRASTRUCTURE');
  });

  it('reports a tenant resolution failure without dispatching', async () => {
    let dispatched = false;
    const container = await harness();

    const tenants = container.tenants as unknown as { resolve: () => Promise<unknown> };
    tenants.resolve = () => Promise.resolve(err(new InfrastructureError('no tenant')));

    const dispatcher = container.dispatcher as unknown as { dispatch: () => Promise<unknown> };
    dispatcher.dispatch = () => {
      dispatched = true;
      return Promise.resolve(err(new InfrastructureError('unreachable')));
    };

    const result = await runWeeklyReport(container);

    expect('errorCode' in result).toBe(true);
    expect(dispatched).toBe(false);
  });
});
