import type { OperationDefinition, Principal } from '@cloudpilot/kernel';
import { ValidationError, err, ok, type CloudPilotError } from '@cloudpilot/shared';
import type { JsonValue, Result } from '@cloudpilot/types';

import type { OperationDispatcher } from '../core/dispatcher.js';
import { isClientFault, toProblemDetails } from '../core/problem.js';
import type { OperationRegistry } from '../core/registry.js';

export interface CliBindingOptions {
  readonly registry: OperationRegistry;
  readonly dispatcher: OperationDispatcher;
  /** Identity a CLI invocation runs as. Supplied by the composition root. */
  readonly principal: Principal;
}

export type CliOutputFormat = 'json' | 'text';

export interface CliInvocation {
  readonly command: string;
  readonly argv: readonly string[];
  readonly format?: CliOutputFormat;
}

export interface CliResult {
  readonly stdout: string;
  readonly stderr: string;
  /**
   * Process exit code.
   *
   * Distinguishes a bad invocation (2) from an operation that ran and failed
   * (1), because a shell script retrying on failure should not retry a typo.
   */
  readonly exitCode: number;
}

/**
 * Parses `--flag value` pairs into a candidate input object.
 *
 * Deliberately does not consult the schema to decide arity. Doing so would
 * couple argv parsing to Zod internals, and Zod is already the arbiter one step
 * later — so this produces a plausible object and lets validation reject
 * anything wrong, with the same message the REST and MCP paths produce.
 *
 * Repeated flags accumulate into an array, which is how a list is expressed on
 * a command line (`--service ec2 --service s3`).
 */
export function parseArgv(argv: readonly string[]): Result<JsonValue, CloudPilotError> {
  // Values accumulate per flag and collapse afterwards. Building the final
  // shape incrementally would require re-narrowing a `JsonValue` on every
  // repeat, which loses the element type.
  const collected = new Map<string, JsonValue[]>();

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;

    if (!token.startsWith('--')) {
      return err(
        new ValidationError('Expected a --flag', { context: { received: token, position: index } }),
      );
    }

    const [flag, inlineValue] = splitFlag(token.slice(2));
    if (flag.length === 0) {
      return err(new ValidationError('Empty flag name', { context: { position: index } }));
    }

    let value: JsonValue;

    if (inlineValue !== undefined) {
      value = coerce(inlineValue);
    } else {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) {
        // A bare flag is a boolean: `--verbose` means true.
        value = true;
      } else {
        value = coerce(next);
        index += 1;
      }
    }

    const existing = collected.get(flag);
    if (existing === undefined) {
      collected.set(flag, [value]);
    } else {
      existing.push(value);
    }
  }

  const parsed: Record<string, JsonValue> = {};
  for (const [flag, values] of collected) {
    // A single occurrence stays scalar; repeats become an array, which is how
    // a list is expressed on a command line.
    parsed[flag] = values.length === 1 ? (values[0] as JsonValue) : values;
  }

  return ok(parsed);
}

/** Builds the command table exposed to the CLI. */
export function buildCommands(
  registry: OperationRegistry,
): readonly { command: string; aliases: readonly string[]; operation: OperationDefinition }[] {
  return registry.forTransport('cli').map(({ operation }) => ({
    command: operation.exposure.cli?.command ?? operation.id,
    aliases: operation.exposure.cli?.aliases ?? [],
    operation,
  }));
}

/**
 * Runs one CLI invocation.
 *
 * Returns a result rather than writing to stdout or calling `process.exit`, so
 * the CLI surface is testable in-process and the same function backs both a
 * real binary and the acceptance test.
 */
export function createCliRunner(
  options: CliBindingOptions,
): (invocation: CliInvocation) => Promise<CliResult> {
  const commands = buildCommands(options.registry);

  return async (invocation: CliInvocation): Promise<CliResult> => {
    const match = commands.find(
      (candidate) =>
        candidate.command === invocation.command || candidate.aliases.includes(invocation.command),
    );

    if (match === undefined) {
      const available = commands.map((candidate) => candidate.command).sort();
      return {
        stdout: '',
        stderr: `Unknown command: ${invocation.command}\nAvailable: ${available.join(', ')}\n`,
        exitCode: 2,
      };
    }

    const input = parseArgv(invocation.argv);
    if (!input.ok) {
      return { stdout: '', stderr: `${input.error.message}\n`, exitCode: 2 };
    }

    const result = await options.dispatcher.dispatch({
      operationId: match.operation.id,
      input: input.value,
      principal: options.principal,
      transport: 'cli',
    });

    if (!result.ok) {
      const problem = toProblemDetails(result.error, 'cli' as never);

      return {
        stdout: '',
        stderr: `${problem.title}: ${problem.detail}\n`,
        // A caller error is a usage problem (2); anything else means the
        // operation genuinely failed (1).
        exitCode: isClientFault(problem) ? 2 : 1,
      };
    }

    return {
      stdout: render(result.value.output, invocation.format ?? 'json'),
      stderr: '',
      exitCode: 0,
    };
  };
}

/** Renders help text derived from the registry, so it can never go stale. */
export function renderHelp(registry: OperationRegistry): string {
  const commands = buildCommands(registry);
  if (commands.length === 0) return 'No commands are available.\n';

  const width = Math.max(...commands.map((entry) => entry.command.length));

  return [
    'Available commands:',
    '',
    ...commands
      .slice()
      .sort((a, b) => a.command.localeCompare(b.command))
      .map((entry) => `  ${entry.command.padEnd(width)}  ${entry.operation.summary}`),
    '',
  ].join('\n');
}

function render(output: unknown, format: CliOutputFormat): string {
  if (format === 'json') return `${JSON.stringify(output, null, 2)}\n`;

  if (typeof output === 'string') return `${output}\n`;
  return `${JSON.stringify(output)}\n`;
}

function splitFlag(token: string): [string, string | undefined] {
  const separator = token.indexOf('=');
  if (separator === -1) return [token, undefined];
  return [token.slice(0, separator), token.slice(separator + 1)];
}

function coerce(value: string): JsonValue {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null') return null;

  // Same conservative rule as the HTTP binding: only accept a numeric string
  // that round-trips exactly, so `007` stays a string.
  if (value.trim() !== '' && Number.isFinite(Number(value)) && String(Number(value)) === value) {
    return Number(value);
  }

  return value;
}
