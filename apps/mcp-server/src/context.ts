import {
  createPluginContext,
  type ClockPort,
  type IdGeneratorPort,
  type LoggerPort,
  type MetricsPort,
  type PluginContext,
  type TracingPort,
} from '@cloudpilot/kernel';
import { SemVer } from '@cloudpilot/shared';
import type { PluginId } from '@cloudpilot/types';

export interface ContextDependencies {
  readonly logger: LoggerPort;
  readonly metrics: MetricsPort;
  readonly tracing: TracingPort;
  readonly clock: ClockPort;
  readonly ids: IdGeneratorPort;
}

const PLATFORM_VERSION = '0.1.0';

/**
 * Builds the plugin context for the MCP server process.
 *
 * No LLM is bound: narrative generation belongs upstream, and giving the
 * credential-holding process a model binding would widen its blast radius for
 * no benefit. Security ports are left at the kernel's deny-by-default until a
 * real provider is configured.
 */
export function buildPluginContext(deps: ContextDependencies): PluginContext {
  const version = SemVer.parse(PLATFORM_VERSION);
  if (!version.ok) throw new Error('Platform version is invalid');

  return createPluginContext({
    pluginId: 'finops' as PluginId,
    platformVersion: version.value,
    logger: deps.logger,
    metrics: deps.metrics,
    tracing: deps.tracing,
    clock: deps.clock,
    ids: deps.ids,
  });
}
