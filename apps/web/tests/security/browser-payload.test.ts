import { InfrastructureError, err } from '@cloudpilot/shared';
import { describe, expect, it } from 'vitest';

import { permissionsFor } from '../../src/server/composition/container.js';
import { COST_READER, OPERATOR, harness } from '../support/harness.js';

/**
 * What may cross to the browser, asserted against the actual payload.
 *
 * The browser is an untrusted presentation layer. Each test below serialises the
 * real `RenderedSlot` a page would receive and searches it — because a rule that
 * is only stated in a document is a rule that eventually stops being true.
 */

async function payload(principal = OPERATOR): Promise<string> {
  const container = await harness();

  const slot = await container.slots.resolve({
    slot: 'dashboard',
    layouts: ['compact', 'standard', 'wide', 'full'],
    theme: 'light',
    principal,
    grantedPermissions: permissionsFor(principal),
    correlationId: 'corr-security' as never,
  });

  return JSON.stringify(slot);
}

describe('no credential ever reaches the browser', () => {
  it('contains nothing resembling an AWS credential', async () => {
    const serialised = await payload();

    expect(serialised).not.toMatch(/AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}/);
    expect(serialised).not.toMatch(/aws_secret_access_key|sessionToken|BEGIN [A-Z ]*PRIVATE KEY/i);
  });

  it('contains no cloud account identifier', async () => {
    // The tenant knows the account; the browser has no reason to.
    expect(await payload()).not.toContain('000000000000');
  });

  it('contains no ARN, bucket or table name', async () => {
    expect(await payload()).not.toMatch(/arn:aws:|s3:\/\/|dynamodb/i);
  });
});

describe('no authorization state reaches the browser', () => {
  it('carries no permissions, grants or roles', async () => {
    const serialised = await payload();

    expect(serialised).not.toMatch(/"permissions"|grantedPermissions|"roles"/);
  });

  it('carries no tenant or principal object', async () => {
    const serialised = await payload();

    expect(serialised).not.toMatch(/"tenantId"|"principal"|"authenticatedAt"|"sessionId"/);
  });

  it('names no widget the viewer may not see', async () => {
    // The strongest form of the rule: not hidden, not disabled — absent.
    expect(await payload(COST_READER)).not.toContain('insights');
  });
});

describe('no infrastructure detail reaches the browser', () => {
  it('reduces a failure to safe prose and a correlation id', async () => {
    const container = await harness();

    // Force every operation to fail with an error carrying exactly the kind of
    // internals that must never be disclosed.
    const dispatcher = container.dispatcher as unknown as {
      dispatch: () => Promise<unknown>;
    };
    dispatcher.dispatch = () =>
      Promise.resolve(
        err(
          new InfrastructureError(
            'GetCostAndUsage failed for arn:aws:ce::000000000000:/ce on table cp-prod-reports',
            { context: { table: 'cp-prod-reports', bucket: 'cp-internal-artifacts' } },
          ),
        ),
      );

    const slot = await container.slots.resolve({
      slot: 'dashboard',
      layouts: ['compact', 'standard', 'wide', 'full'],
      theme: 'light',
      principal: OPERATOR,
      grantedPermissions: permissionsFor(OPERATOR),
      correlationId: 'corr-failure' as never,
    });

    const serialised = JSON.stringify(slot);

    expect(slot.widgets.every((widget) => widget.status === 'error')).toBe(true);
    expect(slot.widgets[0]?.message).toBe('This data could not be loaded.');
    expect(slot.widgets[0]?.correlationId).toBe('corr-failure');

    expect(serialised).not.toMatch(/arn:aws|cp-prod-reports|cp-internal-artifacts|GetCostAndUsage/);
    expect(serialised).not.toMatch(/\bat .+\.ts:\d+|Error:/);
  });
});

describe('a failed widget does not take the dashboard with it', () => {
  it('keeps every other widget rendering', async () => {
    const container = await harness();

    // Fail only the call that backs AI Insights, which is the one operation
    // invoked with `includeSummary: true`.
    const dispatcher = container.dispatcher as unknown as {
      dispatch: (request: { input: unknown }) => Promise<unknown>;
    };
    const original = dispatcher.dispatch.bind(dispatcher);

    dispatcher.dispatch = async (request) => {
      const input = request.input as { includeSummary?: boolean };
      if (input.includeSummary === true) {
        return err(new InfrastructureError('the summariser is unavailable'));
      }
      return await original(request);
    };

    const slot = await container.slots.resolve({
      slot: 'dashboard',
      layouts: ['compact', 'standard', 'wide', 'full'],
      theme: 'light',
      principal: OPERATOR,
      grantedPermissions: permissionsFor(OPERATOR),
      correlationId: 'corr-partial' as never,
    });

    const byId = new Map(slot.widgets.map((widget) => [widget.descriptor.id, widget.status]));

    expect(byId.get('finops.weekly-cost')).toBe('ready');
    expect(byId.get('finops.top-services')).toBe('ready');
    expect(byId.get('finops.cost-trend')).toBe('ready');
    expect(byId.get('finops.ai-insights')).toBe('error');
  });
});
