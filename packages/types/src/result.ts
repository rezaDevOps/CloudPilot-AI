/**
 * The explicit error channel used across every CloudPilot boundary.
 *
 * Ports, use cases and adapters return `Result` rather than throwing. Thrown
 * exceptions are reserved for programmer errors (broken invariants), which
 * should crash loudly rather than be handled.
 *
 * The reason is type-level: a function returning `Promise<CostReport>` tells a
 * caller nothing about how it fails, so failure modes go unhandled until they
 * appear in production logs. `Promise<Result<CostReport, CostQueryError>>`
 * makes every failure a value the compiler forces the caller to consider.
 *
 * Only the *type* lives here. Constructors and combinators (`ok`, `err`, `map`,
 * `andThen`, …) live in `@cloudpilot/shared`, keeping this package free of
 * runtime code.
 */
export type Result<TValue, TError = Error> = Ok<TValue> | Err<TError>;

export interface Ok<TValue> {
  readonly ok: true;
  readonly value: TValue;
}

export interface Err<TError> {
  readonly ok: false;
  readonly error: TError;
}

/** Extracts the success type from a `Result`. */
export type ResultValue<T> = T extends Ok<infer TValue> ? TValue : never;

/** Extracts the failure type from a `Result`. */
export type ResultError<T> = T extends Err<infer TError> ? TError : never;
