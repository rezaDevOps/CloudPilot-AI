import type { Prompt } from '@cloudpilot/agent';
import type { LLMPort, PortResult } from '@cloudpilot/kernel';
import { ExternalServiceError, err, ok } from '@cloudpilot/shared';

import type { CostSummary, SummarizerPort } from '../application/ports.js';
import type { CostReport } from '../domain/cost-report.js';

export interface LlmSummarizerOptions {
  readonly llm: LLMPort;
  /** A pinned prompt version — never "latest". */
  readonly prompt: Prompt;
  readonly locale?: string;
}

/**
 * Writes the report narrative with a language model.
 *
 * Consumes `LLMPort` and a versioned `Prompt`, so it knows neither which
 * provider is bound nor which concrete model the alias resolves to. Switching
 * from Bedrock to Anthropic-direct, or A/B-testing two models, is a
 * configuration change that never reaches this file.
 */
export class LlmSummarizer implements SummarizerPort {
  readonly #options: LlmSummarizerOptions;

  public constructor(options: LlmSummarizerOptions) {
    this.#options = options;
  }

  public async summarize(report: CostReport, markdown: string): PortResult<CostSummary> {
    const rendered = this.#options.prompt.render({
      periodLabel: `${report.period.start} to ${report.period.end}`,
      totalSpend: report.total.toFormattedString(this.#options.locale ?? 'en-US'),
      reportMarkdown: markdown,
      hasComparison: report.deltas.length > 0,
    });

    if (!rendered.ok) return rendered;

    const response = await this.#options.llm.complete({
      model: rendered.value.model,
      ...(rendered.value.system === undefined ? {} : { system: rendered.value.system }),
      messages: [{ role: 'user', content: [{ kind: 'text', text: rendered.value.user }] }],
      ...(rendered.value.temperature === undefined
        ? {}
        : { temperature: rendered.value.temperature }),
      ...(rendered.value.maxTokens === undefined ? {} : { maxTokens: rendered.value.maxTokens }),
    });

    if (!response.ok) return response;

    const text = response.value.content
      .filter((block) => block.kind === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim();

    if (text.length === 0) {
      // An empty summary is worse than none: it renders as a blank section that
      // reads like the model found nothing worth saying.
      return err(
        new ExternalServiceError('Model returned an empty summary', {
          context: {
            prompt: rendered.value.promptId,
            version: rendered.value.promptVersion,
            stopReason: response.value.stopReason,
          },
        }),
      );
    }

    return ok({
      text,
      // Recorded so an odd summary is traceable to the exact prompt that
      // produced it — the reason prompts are versioned at all.
      promptId: rendered.value.promptId,
      promptVersion: rendered.value.promptVersion,
    });
  }
}
