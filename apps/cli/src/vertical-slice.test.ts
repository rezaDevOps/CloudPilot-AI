import { SampleCostGateway } from '@cloudpilot/cloud';
import { loadConfig } from '@cloudpilot/config';
import { createCliRunner } from '@cloudpilot/transport';
import { describe, expect, it } from 'vitest';

import { createContainer, type ContainerOptions } from './container.js';
import { parseArgs } from './main.js';

/**
 * **The MVP vertical slice.**
 *
 * Exercises the whole stack end to end — CLI → transport dispatch →
 * authorization → policy → plugin operation → use case → domain → cost adapter
 * → Markdown renderer → prompt → summariser — with no AWS account, no network
 * and no model provider.
 *
 * Every layer here is the real one. Nothing is stubbed above the cloud gateway
 * and the model, which are the only two components that would otherwise cost
 * money or require credentials.
 */

function offlineOptions(): ContainerOptions {
  // The real loader, with an injected environment: the slice runs against the
  // same validated configuration a deployment produces.
  const config = loadConfig({
    env: {},
    overrides: { 'security.allowInsecureLocalAuth': true },
  });

  if (!config.ok) throw new Error(`configuration failed: ${config.error.message}`);

  return { source: 'sample', config: config.value, offlineSummary: true, verbose: false };
}

async function runReport(argv: readonly string[] = []): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number;
  payload: Record<string, unknown>;
}> {
  const container = await createContainer(offlineOptions());
  if (!container.ok) throw new Error(`container failed: ${container.error.message}`);

  const run = createCliRunner({
    registry: container.value.registry,
    dispatcher: container.value.dispatcher,
    principal: container.value.principal,
  });

  const result = await run({ command: 'report:weekly', argv });

  return {
    ...result,
    payload: result.stdout.length > 0 ? (JSON.parse(result.stdout) as Record<string, unknown>) : {},
  };
}

describe('pnpm report:weekly', () => {
  it('produces a report end to end with no credentials', async () => {
    const result = await runReport();

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
  });

  it('renders Markdown containing the cost table', async () => {
    const { payload } = await runReport();
    const markdown = payload['markdown'] as string;

    expect(markdown).toContain('# AWS Cost Report');
    expect(markdown).toContain('## Spend by service');
    expect(markdown).toContain('Amazon Elastic Compute Cloud');
  });

  it('includes an AI summary with the three required sections', async () => {
    const { payload } = await runReport();
    const summary = payload['summary'] as string;

    expect(summary).toContain('### Biggest spending');
    expect(summary).toContain('### Largest increases');
    expect(summary).toContain('### Optimisation opportunities');
  });

  it('records which prompt version produced the summary', async () => {
    // The point of versioning prompts: an odd summary is traceable to the exact
    // prompt behind it.
    const { payload } = await runReport();
    expect(payload['promptVersion']).toBe(1);
  });

  it('returns the total as an exact decimal string, never a JSON number', async () => {
    // A JSON number is a double; serialising money through one would discard
    // the precision the whole Money type exists to preserve.
    const { payload } = await runReport();

    expect(typeof payload['total']).toBe('string');
    expect(payload['total']).toMatch(/^\d+\.\d+$/);
  });

  it('covers seven days ending today, exclusive', async () => {
    const { payload } = await runReport();
    const period = payload['period'] as { start: string; end: string };

    const days =
      (Date.parse(`${period.end}T00:00:00Z`) - Date.parse(`${period.start}T00:00:00Z`)) /
      86_400_000;

    expect(days).toBe(7);
    expect(period.end).toBe(new Date().toISOString().slice(0, 10));
  });

  it('computes genuine week-over-week movement', async () => {
    // The sample gateway returns different figures per period, so the movement
    // section is computed rather than fabricated by the renderer.
    const { payload } = await runReport();
    const markdown = payload['markdown'] as string;

    expect(markdown).toContain('## Week-over-week movement');
    expect(markdown).toContain('(new)');
    expect(markdown).not.toContain('No service increased');
  });

  it('honours a custom period length', async () => {
    const { payload } = await runReport(['--days', '30']);
    const period = payload['period'] as { start: string; end: string };

    const days =
      (Date.parse(`${period.end}T00:00:00Z`) - Date.parse(`${period.start}T00:00:00Z`)) /
      86_400_000;

    expect(days).toBe(30);
  });

  it('omits the summary when asked to skip it', async () => {
    const { payload } = await runReport(['--includeSummary', 'false']);

    expect(payload['summary']).toBeUndefined();
    expect(payload['markdown']).toBeDefined();
  });

  it('omits movement when no comparison is requested', async () => {
    const { payload } = await runReport(['--compareToPrevious', 'false']);

    expect(payload['markdown']).not.toContain('## Week-over-week movement');
  });

  it('rejects an out-of-range period through the shared pipeline', async () => {
    // Validation comes from the operation's Zod schema via the dispatcher, not
    // from CLI-specific code — the same rejection a REST or MCP caller sees.
    const container = await createContainer(offlineOptions());
    if (!container.ok) throw new Error('container failed');

    const run = createCliRunner({
      registry: container.value.registry,
      dispatcher: container.value.dispatcher,
      principal: container.value.principal,
    });

    const result = await run({ command: 'report:weekly', argv: ['--days', '500'] });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('Invalid request');
  });
});

describe('operations the plugin contributes', () => {
  it('registers both the report and the granular cost tool', async () => {
    const container = await createContainer(offlineOptions());
    if (!container.ok) throw new Error('container failed');

    expect(
      container.value.registry
        .all()
        .map((entry) => entry.operation.id)
        .sort(),
    ).toEqual(['finops.cost.get_and_usage', 'finops.reports.weekly.get']);
  });

  it('exposes the cost tool over MCP only', async () => {
    // The credential-holding boundary: exposing it over REST would let a
    // browser reach cost data without passing through the server that owns the
    // provider connection.
    const container = await createContainer(offlineOptions());
    if (!container.ok) throw new Error('container failed');

    const costTool = container.value.registry.get('finops.cost.get_and_usage' as never);
    expect(costTool.ok && Object.keys(costTool.value.operation.exposure)).toEqual(['mcp']);
  });

  it('exposes the weekly report over all three transports', async () => {
    const container = await createContainer(offlineOptions());
    if (!container.ok) throw new Error('container failed');

    const report = container.value.registry.get('finops.reports.weekly.get' as never);
    expect(report.ok && Object.keys(report.value.operation.exposure).sort()).toEqual([
      'cli',
      'mcp',
      'rest',
    ]);
  });
});

describe('sample data', () => {
  it('splits current from previous on today, so deltas are real', async () => {
    const gateway = new SampleCostGateway('2026-08-06');
    const period = await import('@cloudpilot/shared').then((m) =>
      m.DateRange.create('2026-07-30', '2026-08-06'),
    );
    if (!period.ok) throw new Error('bad fixture');

    const current = await gateway.query(
      { period: period.value, granularity: 'total', metric: 'amortized', groupBy: ['service'] },
      { correlationId: 'c' as never },
    );
    const previous = await gateway.query(
      {
        period: period.value.previous(),
        granularity: 'total',
        metric: 'amortized',
        groupBy: ['service'],
      },
      { correlationId: 'c' as never },
    );

    expect(current.ok && current.value.entries.length).toBe(12);
    expect(previous.ok && previous.value.entries.length).toBe(10);
  });

  it('reports that it bills nothing, so no caching is implied', () => {
    expect(new SampleCostGateway().capabilities().billsPerRequest).toBe(false);
  });
});

describe('argument parsing', () => {
  it('treats --offline as implying sample data', () => {
    // Asking for live AWS costs without credentials would fail confusingly.
    expect(parseArgs(['report:weekly', '--offline']).source).toBe('sample');
  });

  it('reads the command and leaves operation flags intact', () => {
    const parsed = parseArgs(['report:weekly', '--offline', '--days', '30']);

    expect(parsed.command).toBe('report:weekly');
    expect(parsed.rest).toContain('--days');
    expect(parsed.rest).toContain('30');
  });

  it('strips container flags and their values from operation input', () => {
    const parsed = parseArgs(['report:weekly', '--region', 'eu-west-1', '--days', '7']);

    expect(parsed.rest).not.toContain('--region');
    expect(parsed.rest).not.toContain('eu-west-1');
    expect(parsed.rest).toContain('--days');
  });

  it('accepts inline --flag=value form', () => {
    // A `--region` flag becomes a configuration override, so the same value
    // travels the same validated path as `AWS_REGION` would.
    expect(parseArgs(['report:weekly', '--region=eu-west-1']).overrides['aws.region']).toBe(
      'eu-west-1',
    );
  });

  it('omits the region override entirely when no flag is given', () => {
    // Otherwise an absent flag would silently overwrite `AWS_REGION`.
    expect('aws.region' in parseArgs(['report:weekly']).overrides).toBe(false);
  });

  it('defaults to help with no command', () => {
    expect(parseArgs([]).command).toBe('help');
    expect(parseArgs([]).help).toBe(true);
  });
});
