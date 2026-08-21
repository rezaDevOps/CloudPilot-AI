import type { JsonValue } from '@cloudpilot/types';

import type { PortResult } from '../ports/common.js';
import type { OperationContext } from './operation.js';

export interface AgentInput {
  readonly prompt: string;
  readonly sessionId?: string;
  readonly parameters?: Readonly<Record<string, JsonValue>>;
}

export interface AgentOutput {
  readonly content: string;
  readonly structured?: JsonValue;
  readonly toolsUsed: readonly string[];
}

/**
 * The minimal agent contract.
 *
 * Defined here rather than in `@cloudpilot/agent` because `PluginRegistration`
 * must reference it, and `kernel` may not depend on the agent runtime. The
 * agent kernel builds its Strands-backed implementation on top of this
 * interface; the dependency points inward, as it must.
 */
export interface Agent {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** Capability ids from the owning plugin's manifest, for discovery and routing. */
  readonly capabilities: readonly string[];

  invoke(input: AgentInput, context: OperationContext): PortResult<AgentOutput>;
}
