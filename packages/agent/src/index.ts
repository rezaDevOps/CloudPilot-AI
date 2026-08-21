/**
 * `@cloudpilot/agent` — the agent kernel.
 *
 * **Runtime-agnostic by construction.** An agent is written once against the
 * kernel's `Agent` interface and executed through `AgentRunnerPort`; every
 * runtime — local, CLI, REST, MCP, AgentCore — decodes a request and calls that
 * one port. AgentCore is an adapter at the outermost edge, not the runtime the
 * platform is built around.
 *
 * **Provider-agnostic too.** The agent loop consumes `LLMPort` and
 * `ToolClientPort`, so this package imports no cloud SDK and never learns that
 * Bedrock or MCP exist.
 *
 * Prompts are versioned assets: Markdown bodies with structured, validated
 * frontmatter declaring variables, model settings and model compatibility.
 */

export { AgentRegistry } from './agent/registry.js';
export type { RegisteredAgent } from './agent/registry.js';

export { LlmAgent } from './agent/llm-agent.js';
export type { LlmAgentOptions } from './agent/llm-agent.js';

export { LocalAgentRunner } from './runtime/runner.js';
export type { AgentRunnerPort, LocalAgentRunnerOptions } from './runtime/runner.js';

export { toAgentOperations } from './runtime/operation.js';
export type { AgentOperationOptions } from './runtime/operation.js';

export { AgentCoreRuntime, invalidInvocation } from './runtime/agentcore.js';
export type {
  AgentCoreHealth,
  AgentCoreInvocationResponse,
  AgentCorePingResponse,
  AgentCoreRuntimeOptions,
} from './runtime/agentcore.js';

export { Prompt } from './prompts/prompt.js';
export type { ModelCapabilities, PromptVariables, RenderedPrompt } from './prompts/prompt.js';

export { parsePrompt } from './prompts/parser.js';

export { PromptRegistry } from './prompts/registry.js';
export type { PromptSources } from './prompts/registry.js';

export { PROMPT_VARIABLE_TYPES, promptFrontmatterSchema } from './prompts/metadata.js';
export type {
  ModelCompatibility,
  PromptDescriptor,
  PromptFrontmatter,
  PromptMetadata,
  PromptModelSettings,
  PromptVariable,
  PromptVariableType,
} from './prompts/metadata.js';
