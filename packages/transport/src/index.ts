/**
 * `@cloudpilot/transport` — Operation to protocol bindings.
 *
 * One `OperationDefinition` becomes a REST route, an MCP tool and a CLI command
 * without the plugin knowing any of them exist. Each adapter does only two
 * things: decode an inbound payload, and encode an outbound one.
 *
 * Everything that must not be forgotten — input validation, authentication,
 * authorization, policy, tracing, output validation, audit and metrics — lives
 * in `OperationDispatcher` and runs identically whichever transport called. If
 * each adapter ran its own sequence, the guarantees would drift, and the tool
 * reachable over MCP would eventually be less protected than the REST route
 * backed by the same operation.
 */

export { OperationRegistry } from './core/registry.js';
export type { RegisteredOperation } from './core/registry.js';

export { OperationDispatcher } from './core/dispatcher.js';
export type { DispatcherDependencies, DispatchRequest, DispatchResult } from './core/dispatcher.js';

export { isClientFault, toProblemDetails } from './core/problem.js';
export type { ProblemDetails } from './core/problem.js';

export { toJsonSchema } from './schema/json-schema.js';

export { buildRoutes, createHttpHandler } from './http/binding.js';
export type { HttpBindingOptions, HttpRequest, HttpResponse } from './http/binding.js';

export { toMcpTools } from './mcp/binding.js';
export type { McpBindingOptions } from './mcp/binding.js';

export { buildCommands, createCliRunner, parseArgv, renderHelp } from './cli/binding.js';
export type {
  CliBindingOptions,
  CliInvocation,
  CliOutputFormat,
  CliResult,
} from './cli/binding.js';

export { SlotResolver } from './widgets/slot-resolver.js';
export type { SlotRequest, SlotResolverDependencies } from './widgets/slot-resolver.js';
