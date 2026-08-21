import type { LogFields, LoggerPort } from '@cloudpilot/kernel';
import { isCloudPilotError } from '@cloudpilot/shared';
import type { JsonValue } from '@cloudpilot/types';
import { pino, type Logger as PinoLogger } from 'pino';
import prettyStream from 'pino-pretty';

import { correlationFields } from './correlation.js';

/**
 * Structured logging over pino.
 *
 * Implements the kernel's `LoggerPort`, so every layer above depends on the
 * port and this binding is chosen once at the composition root.
 */

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface PinoLoggerOptions {
  readonly level?: LogLevel;
  readonly serviceName?: string;
  /** Human-readable output for a terminal. JSON everywhere else. */
  readonly pretty?: boolean;
  /**
   * Where log lines go.
   *
   * Defaults to stderr, not stdout. A CLI's stdout is its output and an MCP
   * server's stdout carries the JSON-RPC stream — writing logs there would
   * corrupt piped output in one case and break the protocol in the other.
   */
  readonly destination?: NodeJS.WritableStream;
}

/**
 * Field paths pino redacts before serialising.
 *
 * Redaction at the logger, not at each call site: a field is protected because
 * of what it is called, not because the person writing that particular line
 * remembered.
 */
const REDACTED_PATHS = [
  'password',
  'secret',
  'token',
  'apiKey',
  'accessKey',
  'accessKeyId',
  'secretAccessKey',
  'sessionToken',
  'authorization',
  'credentials',
  '*.password',
  '*.secret',
  '*.token',
  '*.apiKey',
  '*.credentials',
  'fields.password',
  'fields.secret',
  'fields.token',
  'fields.apiKey',
];

export class StructuredLogger implements LoggerPort {
  readonly #pino: PinoLogger;
  /**
   * Field names already bound on this logger.
   *
   * Tracked so the ambient correlation scope does not re-add a key a child
   * already carries. pino emits both, and a JSON line with a duplicate key is
   * technically parseable and practically a nuisance in a log search.
   */
  readonly #bound: ReadonlySet<string>;

  public constructor(
    options: PinoLoggerOptions | PinoLogger = {},
    bound: ReadonlySet<string> = new Set(),
  ) {
    this.#pino = isPino(options) ? options : createPino(options);
    this.#bound = bound;
  }

  public trace(message: string, fields?: LogFields): void {
    this.#pino.trace(this.#merge(fields), message);
  }

  public debug(message: string, fields?: LogFields): void {
    this.#pino.debug(this.#merge(fields), message);
  }

  public info(message: string, fields?: LogFields): void {
    this.#pino.info(this.#merge(fields), message);
  }

  public warn(message: string, fields?: LogFields): void {
    this.#pino.warn(this.#merge(fields), message);
  }

  public error(message: string, error?: unknown, fields?: LogFields): void {
    this.#pino.error({ ...this.#merge(fields), ...describeError(error) }, message);
  }

  public fatal(message: string, error?: unknown, fields?: LogFields): void {
    this.#pino.fatal({ ...this.#merge(fields), ...describeError(error) }, message);
  }

  public child(fields: LogFields): LoggerPort {
    return new StructuredLogger(
      this.#pino.child(fields),
      new Set([...this.#bound, ...Object.keys(fields)]),
    );
  }

  /**
   * Merges the ambient correlation scope into every line.
   *
   * Explicit fields win: a call site that names a correlation id means it.
   */
  #merge(fields?: LogFields): Record<string, unknown> {
    const ambient = Object.fromEntries(
      Object.entries(correlationFields()).filter(([key]) => !this.#bound.has(key)),
    );

    return { ...ambient, ...fields };
  }
}

function createPino(options: PinoLoggerOptions): PinoLogger {
  const base = {
    level: options.level ?? 'info',
    base: { service: options.serviceName ?? 'cloudpilot' },
    redact: { paths: REDACTED_PATHS, censor: '[REDACTED]' },
    // ISO timestamps: log aggregators sort them correctly and a human can read
    // them, which epoch millis satisfies neither of.
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      // `level: "info"` rather than `level: 30` — the number means nothing to
      // anyone reading a log line or writing a filter.
      level: (label: string) => ({ level: label }),
    },
  };

  const destination = options.destination ?? process.stderr;

  if (options.pretty === true) {
    // A stream rather than a `transport` target: a transport runs in a worker
    // thread that ignores `destination` and writes to a fixed descriptor, which
    // would make the setting untestable and route output past a host that
    // supplied its own stream. Pretty output is a local-development affordance,
    // so formatting on the main thread costs nothing that matters.
    return pino(base, prettyStream({ destination, colorize: true, singleLine: false }));
  }

  return pino(base, destination);
}

/**
 * Describes a thrown value for a log line.
 *
 * A `CloudPilotError` contributes its code, retryability and context — the
 * fields an operator filters on — rather than only a message. Anything else is
 * reduced to something JSON-safe, so a log write can never fail.
 */
function describeError(error: unknown): Record<string, JsonValue> {
  if (error === undefined) return {};

  if (isCloudPilotError(error)) {
    return {
      err: {
        name: error.name,
        code: error.code,
        message: error.message,
        retryable: error.retryable,
        context: error.context,
      },
    };
  }

  if (error instanceof Error) {
    return {
      err: {
        name: error.name,
        message: error.message,
        ...(error.stack === undefined ? {} : { stack: error.stack }),
      },
    };
  }

  // `String()` on a bare object yields "[object Object]"; JSON preserves the
  // shape a reader actually needs.
  return { err: { message: describeUnknown(error) } };
}

function describeUnknown(value: unknown): string {
  if (typeof value === 'string') return value;

  try {
    // `JSON.stringify` is typed as returning `string`, but returns `undefined`
    // for a symbol, a function or an object whose `toJSON` yields one — so the
    // result is checked rather than trusted.
    const json: unknown = JSON.stringify(value);
    return typeof json === 'string' ? json : 'unknown error';
  } catch {
    return 'unserialisable error value';
  }
}

function isPino(value: PinoLoggerOptions | PinoLogger): value is PinoLogger {
  return typeof (value as PinoLogger).child === 'function';
}
