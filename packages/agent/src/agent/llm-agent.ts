import type {
  Agent,
  AgentInput,
  AgentOutput,
  LLMContentBlock,
  LLMMessage,
  LLMPort,
  LLMToolSpec,
  OperationContext,
  PortResult,
  ToolClientPort,
} from '@cloudpilot/kernel';
import { BudgetExceededError, err, ok, type CloudPilotError } from '@cloudpilot/shared';
import type { ModelAlias, Result } from '@cloudpilot/types';

import type { Prompt, PromptVariables } from '../prompts/prompt.js';

/**
 * A tool-calling agent driven entirely through platform ports.
 *
 * Uses `LLMPort` and `ToolClientPort` and nothing else, which has three
 * consequences worth stating plainly:
 *
 * - **Provider-agnostic.** Swapping Bedrock for Anthropic-direct or Azure
 *   OpenAI is a binding change at the composition root.
 * - **Protocol-agnostic.** Tools arrive through `ToolClientPort`, so MCP is an
 *   implementation detail rather than a dependency of the loop.
 * - **Testable with zero credentials.** `FakeLLM` and `InMemoryToolClient` drive
 *   the whole loop deterministically, so agent behaviour is asserted rather
 *   than sampled.
 *
 * This is one `Agent` implementation, not the only possible one. A
 * Strands-backed agent — or any other framework — implements the same kernel
 * interface and registers alongside this without touching it, which is exactly
 * what the `Agent` seam exists to allow.
 */

export interface LlmAgentOptions {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly capabilities: readonly string[];

  readonly llm: LLMPort;
  readonly tools: ToolClientPort;

  /** The system prompt, as a versioned asset. */
  readonly systemPrompt: Prompt;
  /** Builds the variables the prompt declares, from the invocation. */
  readonly buildVariables?: (input: AgentInput) => PromptVariables;

  readonly model: ModelAlias;
  /**
   * Ceiling on model round trips.
   *
   * The loop's most important safety property: a model that keeps requesting
   * tools would otherwise run until the token budget or the wallet gave out.
   */
  readonly maxIterations?: number;
  readonly maxTokens?: number;
  /** Restricts the agent to a subset of available tools. Empty means all. */
  readonly allowedTools?: readonly string[];
}

const DEFAULT_MAX_ITERATIONS = 8;

export class LlmAgent implements Agent {
  public readonly id: string;
  public readonly name: string;
  public readonly description: string;
  public readonly capabilities: readonly string[];

  readonly #options: LlmAgentOptions;

  public constructor(options: LlmAgentOptions) {
    this.id = options.id;
    this.name = options.name;
    this.description = options.description;
    this.capabilities = options.capabilities;
    this.#options = options;
  }

  public async invoke(input: AgentInput, context: OperationContext): PortResult<AgentOutput> {
    const rendered = this.#options.systemPrompt.render(this.#options.buildVariables?.(input) ?? {});
    if (!rendered.ok) return rendered;

    const available = await this.#toolSpecs();
    if (!available.ok) return available;

    const messages: LLMMessage[] = [
      { role: 'user', content: [{ kind: 'text', text: input.prompt }] },
    ];

    const toolsUsed: string[] = [];
    const maxIterations = this.#options.maxIterations ?? DEFAULT_MAX_ITERATIONS;

    for (let iteration = 0; iteration < maxIterations; iteration += 1) {
      const response = await this.#options.llm.complete({
        model: this.#options.model,
        ...(rendered.value.system === undefined ? {} : { system: rendered.value.system }),
        messages,
        ...(available.value.length > 0 ? { tools: available.value } : {}),
        ...(rendered.value.temperature === undefined
          ? {}
          : { temperature: rendered.value.temperature }),
        ...(this.#options.maxTokens === undefined
          ? {}
          : { budget: { maxTokens: this.#options.maxTokens } }),
      });

      if (!response.ok) return response;

      messages.push({ role: 'assistant', content: response.value.content });

      if (response.value.stopReason !== 'toolUse') {
        return ok({
          content: textOf(response.value.content),
          toolsUsed,
        });
      }

      const results = await this.#runTools(response.value.content, toolsUsed, context);
      if (!results.ok) return results;

      messages.push({ role: 'user', content: results.value });
    }

    // Reaching the ceiling is a failure, not a truncated answer: returning
    // whatever the model last said would present an incomplete reasoning chain
    // as a conclusion.
    return err(
      new BudgetExceededError('Agent exceeded its iteration budget without concluding', {
        context: { agent: this.id, maxIterations, toolsUsed },
      }),
    );
  }

  async #toolSpecs(): Promise<Result<readonly LLMToolSpec[], CloudPilotError>> {
    const listed = await this.#options.tools.listTools();
    if (!listed.ok) return listed;

    const allowed = this.#options.allowedTools;

    return ok(
      listed.value
        .filter(
          (tool) => allowed === undefined || allowed.length === 0 || allowed.includes(tool.name),
        )
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
    );
  }

  async #runTools(
    content: readonly LLMContentBlock[],
    toolsUsed: string[],
    context: OperationContext,
  ): Promise<Result<LLMContentBlock[], CloudPilotError>> {
    const results: LLMContentBlock[] = [];

    for (const block of content) {
      if (block.kind !== 'toolUse') continue;

      toolsUsed.push(block.name);
      context.logger.info('Agent calling tool', { agent: this.id, tool: block.name });

      const outcome = await this.#options.tools.callTool(block.name, block.input);

      if (!outcome.ok) {
        // A tool that could not be reached is fed back as a tool error rather
        // than failing the invocation: the model can often recover by choosing
        // a different tool, and aborting would deny it that chance.
        results.push({
          kind: 'toolResult',
          toolUseId: block.id,
          content: outcome.error.message,
          isError: true,
        });
        continue;
      }

      results.push({
        kind: 'toolResult',
        toolUseId: block.id,
        content: outcome.value.content,
        isError: outcome.value.isError,
      });
    }

    return ok(results);
  }
}

function textOf(content: readonly LLMContentBlock[]): string {
  return content
    .filter((block): block is Extract<LLMContentBlock, { kind: 'text' }> => block.kind === 'text')
    .map((block) => block.text)
    .join('\n');
}
