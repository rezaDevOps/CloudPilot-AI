import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { parsePrompt } from '@cloudpilot/agent';
import {
  FakeLLM,
  FixedClock,
  InMemoryLogger,
  InMemoryToolClient,
  textResponse,
  type PortResult,
} from '@cloudpilot/kernel';
import { DateRange, ExternalServiceError, Money, err, ok } from '@cloudpilot/shared';
import { describe, expect, it } from 'vitest';

import { GenerateWeeklyCostReportUseCase } from './application/generate-weekly-report.js';
import type { CostDataPort, CostDataQuery, CostDataResult } from './application/ports.js';
import { buildCostReport, type ServiceCost } from './domain/cost-report.js';
import { McpCostDataAdapter } from './infrastructure/cost-data.js';
import { MarkdownReportRenderer } from './infrastructure/markdown-renderer.js';
import { LlmSummarizer } from './infrastructure/summarizer.js';

function usd(amount: string): Money {
  const money = Money.fromDecimalString(amount, 'USD');
  if (!money.ok) throw new Error(`bad fixture: ${amount}`);
  return money.value;
}

function cost(service: string, amount: string): ServiceCost {
  return { service, amount: usd(amount) };
}

const CURRENT: readonly ServiceCost[] = [
  cost('Amazon EC2', '412.60'),
  cost('Amazon RDS', '198.30'),
  cost('Amazon S3', '78.04'),
];

const PREVIOUS: readonly ServiceCost[] = [
  cost('Amazon EC2', '326.40'),
  cost('Amazon RDS', '197.98'),
];

/** Returns different data per period, so deltas are genuinely computed. */
class StubCostData implements CostDataPort {
  public readonly queries: CostDataQuery[] = [];

  public constructor(
    private readonly currentEnd: string,
    private readonly failure?: Error,
  ) {}

  public fetch(query: CostDataQuery): PortResult<CostDataResult> {
    this.queries.push(query);

    if (this.failure !== undefined) {
      return Promise.resolve(err(new ExternalServiceError(this.failure.message)));
    }

    const isCurrent = query.period.end === this.currentEnd;

    return Promise.resolve(
      ok({
        services: isCurrent ? CURRENT : PREVIOUS,
        currency: 'USD',
        containsEstimates: isCurrent,
      }),
    );
  }
}

/**
 * The prompt the plugin actually ships.
 *
 * Read from disk rather than duplicated inline, so these tests validate the
 * real asset. An inline copy would drift from the shipped file and let a broken
 * prompt pass a green suite — and the plugin lint rule forbids prompt text in
 * `.ts` for exactly that reason.
 */
const PROMPT_PATH = fileURLToPath(new URL('../prompts/weekly-cost-summary.v1.md', import.meta.url));

function prompt() {
  const parsed = parsePrompt(readFileSync(PROMPT_PATH, 'utf8'), 'weekly-cost-summary.v1.md');
  if (!parsed.ok) throw new Error(`shipped prompt is invalid: ${parsed.error.message}`);
  return parsed.value;
}

function useCaseWith(
  options: {
    costData?: CostDataPort;
    llm?: FakeLLM;
    today?: string;
  } = {},
) {
  const clock = new FixedClock(`${options.today ?? '2026-08-04'}T00:00:00.000Z`);
  const costData = options.costData ?? new StubCostData(options.today ?? '2026-08-04');
  const llm = options.llm ?? new FakeLLM([textResponse('### Biggest spending\n\nEC2 dominates.')]);
  const logger = new InMemoryLogger();

  return {
    useCase: new GenerateWeeklyCostReportUseCase({
      costData,
      renderer: new MarkdownReportRenderer(),
      summarizer: new LlmSummarizer({ llm, prompt: prompt() }),
      clock,
      logger,
    }),
    costData,
    llm,
    logger,
  };
}

describe('GenerateWeeklyCostReportUseCase', () => {
  it('produces a report, markdown and a summary', async () => {
    const { useCase } = useCaseWith();

    const result = await useCase.execute();

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.report.total.toDecimalString()).toBe('688.94');
    expect(result.value.markdown).toContain('# AWS Cost Report');
    expect(result.value.summary?.text).toContain('EC2 dominates');
  });

  it('requests the previous seven days, excluding today', async () => {
    // Today's costs are still accruing; including them would make every report
    // understate the most recent day and look like a drop.
    const { useCase, costData } = useCaseWith();
    await useCase.execute();

    const stub = costData as StubCostData;
    expect(stub.queries[0]?.period.start).toBe('2026-07-28');
    expect(stub.queries[0]?.period.end).toBe('2026-08-04');
    expect(stub.queries[0]?.period.lengthInDays).toBe(7);
  });

  it('fetches the abutting previous period when comparing', async () => {
    const { useCase, costData } = useCaseWith();
    await useCase.execute({ compareToPrevious: true });

    const stub = costData as StubCostData;
    expect(stub.queries).toHaveLength(2);
    // Half-open ranges make this exact: no day counted twice or missed.
    expect(stub.queries[1]?.period.end).toBe(stub.queries[0]?.period.start);
  });

  it('does not fetch a comparison period unless asked', async () => {
    const { useCase, costData } = useCaseWith();
    await useCase.execute({ compareToPrevious: false });

    expect((costData as StubCostData).queries).toHaveLength(1);
  });

  it('honours a custom period length', async () => {
    const { useCase, costData } = useCaseWith();
    await useCase.execute({ days: 30 });

    expect((costData as StubCostData).queries[0]?.period.lengthInDays).toBe(30);
  });

  it('returns the report without a summary when the model fails', async () => {
    // The numbers are correct whether or not a model was available to describe
    // them. Failing the report would make an LLM outage look like a cost-data
    // outage.
    const { useCase, logger } = useCaseWith({ llm: new FakeLLM([]) });

    const result = await useCase.execute();

    expect(result.ok).toBe(true);
    expect(result.ok && result.value.summary).toBeUndefined();
    expect(result.ok && result.value.markdown.length).toBeGreaterThan(0);
    expect(logger.logs.some((log) => log.level === 'warn')).toBe(true);
  });

  it('skips the model entirely when asked', async () => {
    const { useCase, llm } = useCaseWith();
    await useCase.execute({ skipSummary: true });

    expect(llm.requests).toHaveLength(0);
  });

  it('fails when cost data cannot be fetched', async () => {
    // Unlike a missing summary, missing data means there is no report.
    const { useCase } = useCaseWith({
      costData: new StubCostData('2026-08-04', new Error('Cost Explorer unavailable')),
    });

    const result = await useCase.execute();
    expect(result.ok).toBe(false);
  });

  it('rejects an invalid period rather than querying', async () => {
    const { useCase, costData } = useCaseWith();

    const result = await useCase.execute({ days: 0 });

    expect(result.ok).toBe(false);
    expect((costData as StubCostData).queries).toHaveLength(0);
  });
});

describe('MarkdownReportRenderer', () => {
  function report(services = CURRENT, previous?: readonly ServiceCost[]) {
    const period = DateRange.create('2026-07-28', '2026-08-04');
    if (!period.ok) throw new Error('bad fixture');

    const built = buildCostReport({
      period: period.value,
      currency: 'USD',
      services,
      containsEstimates: false,
      ...(previous === undefined ? {} : { previousServices: previous }),
    });
    if (!built.ok) throw new Error('bad fixture');
    return built.value;
  }

  it('renders the inclusive last day, not the exclusive end', () => {
    // "28 Jul to 4 Aug" would be eight days by any reader's arithmetic.
    const markdown = new MarkdownReportRenderer().render(report());
    expect(markdown).toContain('**2026-07-28 to 2026-08-03** (7 days)');
  });

  it('renders the total and service count', () => {
    const markdown = new MarkdownReportRenderer().render(report());
    expect(markdown).toContain('**$688.94** across 3 services');
  });

  it('renders a service table ranked by spend', () => {
    const markdown = new MarkdownReportRenderer().render(report());
    const ec2Line = markdown.split('\n').find((line) => line.includes('Amazon EC2'));

    expect(ec2Line).toContain('| 1 |');
    expect(ec2Line).toContain('$412.60');
  });

  it('folds the tail into an "other" row so rows sum to the stated total', () => {
    // A table whose rows do not add up invites the reader to distrust the total.
    const many = Array.from({ length: 15 }, (_, index) => cost(`Service ${String(index)}`, '10'));
    const markdown = new MarkdownReportRenderer({ topN: 10 }).render(report(many));

    expect(markdown).toContain('5 other services');
  });

  it('states plainly when figures are provider estimates', () => {
    const period = DateRange.create('2026-07-28', '2026-08-04');
    if (!period.ok) throw new Error('bad fixture');

    const built = buildCostReport({
      period: period.value,
      currency: 'USD',
      services: CURRENT,
      containsEstimates: true,
    });
    if (!built.ok) throw new Error('bad fixture');

    expect(new MarkdownReportRenderer().render(built.value)).toContain('provider estimates');
  });

  it('renders week-over-week movement when a comparison exists', () => {
    const markdown = new MarkdownReportRenderer().render(report(CURRENT, PREVIOUS));

    expect(markdown).toContain('## Week-over-week movement');
    expect(markdown).toContain('$86.20');
  });

  it('marks a newly appearing service as new rather than as an infinite rise', () => {
    const markdown = new MarkdownReportRenderer().render(report(CURRENT, PREVIOUS));

    // Scoped to the movement section: the services table also lists Amazon S3,
    // and matching the first occurrence would assert against the wrong table.
    const movement = markdown.slice(markdown.indexOf('## Week-over-week movement'));
    const s3Line = movement.split('\n').find((line) => line.includes('Amazon S3'));

    expect(s3Line).toContain('(new)');
    expect(s3Line).toContain('$0.00');
  });

  it('says so when nothing increased', () => {
    const markdown = new MarkdownReportRenderer().render(report(PREVIOUS, CURRENT));
    expect(markdown).toContain('No service increased its spend');
  });

  it('handles a period with no spend', () => {
    const markdown = new MarkdownReportRenderer().render(report([]));
    expect(markdown).toContain('No spend recorded for this period.');
  });
});

describe('McpCostDataAdapter', () => {
  function adapterWith(content: string, structured?: unknown, isError = false) {
    const tools = new InMemoryToolClient([
      {
        descriptor: {
          name: 'finops_get_cost_and_usage',
          description: 'cost tool',
          inputSchema: {},
          readOnly: true,
        },
        handle: () => ({
          content,
          ...(structured === undefined ? {} : { structured: structured as never }),
          isError,
        }),
      },
    ]);

    return { adapter: new McpCostDataAdapter(tools), tools };
  }

  function query(): CostDataQuery {
    const period = DateRange.create('2026-07-28', '2026-08-04');
    if (!period.ok) throw new Error('bad fixture');
    return { period: period.value, groupBy: 'service' };
  }

  it('reads structured tool output', async () => {
    const { adapter } = adapterWith('', {
      currency: 'USD',
      containsEstimates: false,
      services: [{ service: 'Amazon EC2', amount: '412.6041823750' }],
    });

    const result = await adapter.fetch(query());

    expect(result.ok).toBe(true);
    // Precision survives the wire: parsed from the decimal string, never a
    // JSON number.
    expect(result.ok && result.value.services[0]?.amount.toDecimalString()).toBe('412.604182375');
  });

  it('falls back to parsing the text payload', async () => {
    const { adapter } = adapterWith(
      JSON.stringify({ currency: 'USD', containsEstimates: true, services: [] }),
    );

    const result = await adapter.fetch(query());
    expect(result.ok && result.value.containsEstimates).toBe(true);
  });

  it('passes the period to the tool', async () => {
    const { adapter, tools } = adapterWith('', {
      currency: 'USD',
      containsEstimates: false,
      services: [],
    });

    await adapter.fetch(query());

    expect(tools.calls[0]?.input).toEqual({ start: '2026-07-28', end: '2026-08-04' });
  });

  it('fails when the tool reports an error', async () => {
    const { adapter } = adapterWith('no data for that period', undefined, true);

    const result = await adapter.fetch(query());
    expect(result.ok).toBe(false);
  });

  it('rejects an unexpected payload shape', async () => {
    // The payload crossed a process boundary and is untrusted until parsed.
    const { adapter } = adapterWith('', { unexpected: true });

    const result = await adapter.fetch(query());
    expect(result.ok).toBe(false);
  });

  it('fails when the tool is unreachable', async () => {
    const adapter = new McpCostDataAdapter(new InMemoryToolClient());

    const result = await adapter.fetch(query());
    expect(result.ok).toBe(false);
  });
});

describe('the shipped prompt', () => {
  it('parses, so a malformed prompt cannot reach production', () => {
    const parsed = parsePrompt(readFileSync(PROMPT_PATH, 'utf8'));
    expect(parsed.ok).toBe(true);
  });

  it('declares every variable its body references', () => {
    // The check that catches the most common prompt bug: a placeholder the
    // frontmatter never declared, which would reach the model as literal text.
    const rendered = prompt().render({
      periodLabel: '2026-07-28 to 2026-08-04',
      totalSpend: '$688.94',
      reportMarkdown: '# report',
      hasComparison: true,
    });

    expect(rendered.ok).toBe(true);
    expect(rendered.ok && rendered.value.user).not.toContain('{{');
  });

  it('names a logical model alias, never a vendor model id', () => {
    expect(prompt().metadata.model.alias).toBe('reasoning');
  });

  it('states what it needs from the model running it', () => {
    expect(prompt().metadata.compatibility.minContextTokens).toBeGreaterThan(0);
  });
});

describe('LlmSummarizer', () => {
  function reportFixture() {
    const period = DateRange.create('2026-07-28', '2026-08-04');
    if (!period.ok) throw new Error('bad fixture');

    const built = buildCostReport({
      period: period.value,
      currency: 'USD',
      services: CURRENT,
      previousServices: PREVIOUS,
      containsEstimates: false,
    });
    if (!built.ok) throw new Error('bad fixture');
    return built.value;
  }

  it('records the prompt version that produced the summary', async () => {
    // The reason prompts are versioned: an odd summary must be traceable to the
    // exact prompt behind it.
    const llm = new FakeLLM([textResponse('A summary.')]);
    const summarizer = new LlmSummarizer({ llm, prompt: prompt() });

    const result = await summarizer.summarize(reportFixture(), '# report');

    expect(result.ok && result.value.promptVersion).toBe(1);
    expect(result.ok && result.value.promptId).toBe('finops.weekly-cost-summary');
  });

  it('sends the report markdown and totals to the model', async () => {
    const llm = new FakeLLM([textResponse('A summary.')]);
    const summarizer = new LlmSummarizer({ llm, prompt: prompt() });

    await summarizer.summarize(reportFixture(), '# the rendered report');

    const sent = JSON.stringify(llm.requests[0]?.messages);
    expect(sent).toContain('the rendered report');
    expect(sent).toContain('$688.94');
  });

  it('uses the alias the prompt declares, never a vendor model id', async () => {
    const llm = new FakeLLM([textResponse('A summary.')]);
    await new LlmSummarizer({ llm, prompt: prompt() }).summarize(reportFixture(), '# report');

    expect(llm.requests[0]?.model).toBe('reasoning');
  });

  it('rejects an empty response rather than rendering a blank section', async () => {
    const llm = new FakeLLM([textResponse('   ')]);

    const result = await new LlmSummarizer({ llm, prompt: prompt() }).summarize(
      reportFixture(),
      '# report',
    );

    expect(result.ok).toBe(false);
  });

  it('propagates a model failure', async () => {
    const result = await new LlmSummarizer({ llm: new FakeLLM([]), prompt: prompt() }).summarize(
      reportFixture(),
      '# report',
    );

    expect(result.ok).toBe(false);
  });
});
