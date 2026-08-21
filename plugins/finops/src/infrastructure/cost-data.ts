import type { CostGatewayPort } from '@cloudpilot/cloud';
import type { IdGeneratorPort, PortResult, ToolClientPort } from '@cloudpilot/kernel';
import { Money, ValidationError, err, ok } from '@cloudpilot/shared';
import { z } from 'zod';

import type { CostDataPort, CostDataQuery, CostDataResult } from '../application/ports.js';
import type { ServiceCost } from '../domain/cost-report.js';

/**
 * Two adapters for one port.
 *
 * They exist together because the same use case runs in two topologies:
 *
 * - Inside the MCP server process, which holds cloud credentials and can call
 *   a provider gateway directly.
 * - Inside the CLI, the web BFF or an agent, which hold no credentials and must
 *   reach cost data through an MCP tool call.
 *
 * Neither the use case nor the domain knows which is bound. That is the whole
 * point of `CostDataPort`, and having two real implementations is what proves
 * the abstraction was worth declaring rather than merely tidy.
 */

/** Reads directly from a provider gateway. Requires credentials. */
export class GatewayCostDataAdapter implements CostDataPort {
  readonly #gateway: CostGatewayPort;
  readonly #ids: IdGeneratorPort;

  public constructor(gateway: CostGatewayPort, ids: IdGeneratorPort) {
    this.#gateway = gateway;
    this.#ids = ids;
  }

  public async fetch(query: CostDataQuery): PortResult<CostDataResult> {
    const series = await this.#gateway.query(
      {
        period: query.period,
        granularity: 'total',
        // Amortized spreads reservation and savings-plan charges across the
        // period they cover, so a weekly report is not distorted by the day an
        // annual commitment happened to be billed.
        metric: 'amortized',
        groupBy: ['service'],
      },
      {
        correlationId: this.#ids.correlationId(),
        // Lets the gateway coalesce concurrent identical reads onto one billable
        // request — the same week requested twice costs once.
        idempotencyKey: `finops:weekly:${query.period.start}:${query.period.end}`,
      },
    );

    if (!series.ok) return series;

    const services: ServiceCost[] = [];
    for (const entry of series.value.entries) {
      const service = entry.dimensions['service'];
      if (service === undefined) continue;

      services.push({ service, amount: entry.amount });
    }

    return ok({
      services,
      currency: series.value.currency,
      containsEstimates: series.value.metadata.containsEstimates,
    });
  }
}

/**
 * The wire shape of the cost tool's response.
 *
 * Declared and validated here because the payload crossed a process boundary:
 * whatever the tool returned is untrusted until parsed, exactly as with a
 * domain event.
 */
const toolResponseSchema = z.object({
  currency: z.string(),
  containsEstimates: z.boolean(),
  services: z.array(z.object({ service: z.string(), amount: z.string() })),
});

/** Reads through an MCP tool. Holds no credentials. */
export class McpCostDataAdapter implements CostDataPort {
  readonly #tools: ToolClientPort;
  readonly #toolName: string;

  public constructor(tools: ToolClientPort, toolName = 'finops_get_cost_and_usage') {
    this.#tools = tools;
    this.#toolName = toolName;
  }

  public async fetch(query: CostDataQuery): PortResult<CostDataResult> {
    const outcome = await this.#tools.callTool(this.#toolName, {
      start: query.period.start,
      end: query.period.end,
    });

    if (!outcome.ok) return outcome;

    if (outcome.value.isError) {
      return err(
        new ValidationError('Cost tool reported a failure', {
          context: { tool: this.#toolName, detail: outcome.value.content },
        }),
      );
    }

    const payload = outcome.value.structured ?? safeParseJson(outcome.value.content);
    const parsed = toolResponseSchema.safeParse(payload);

    if (!parsed.success) {
      return err(
        new ValidationError('Cost tool returned an unexpected shape', {
          context: {
            tool: this.#toolName,
            issues: parsed.error.issues.map((issue) => issue.message),
          },
        }),
      );
    }

    const services: ServiceCost[] = [];
    for (const entry of parsed.data.services) {
      // Amounts cross the wire as exact decimal strings, never as numbers —
      // JSON numbers are doubles, and rounding here would defeat every
      // precision guarantee `Money` provides.
      const amount = Money.fromDecimalString(entry.amount, parsed.data.currency);
      if (!amount.ok) return amount;

      services.push({ service: entry.service, amount: amount.value });
    }

    return ok({
      services,
      currency: parsed.data.currency,
      containsEstimates: parsed.data.containsEstimates,
    });
  }
}

function safeParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
