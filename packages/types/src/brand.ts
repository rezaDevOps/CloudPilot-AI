declare const brand: unique symbol;

/**
 * Nominal typing for TypeScript's structural type system.
 *
 * A `Brand` makes two types with identical runtime representations
 * non-interchangeable at compile time. This matters most for identifiers: an
 * `AwsAccountId` and a `CorrelationId` are both strings, and passing one where
 * the other is expected is the kind of mistake that only surfaces in
 * production.
 *
 * Branded values are constructed exclusively through validating smart
 * constructors in `@cloudpilot/shared`, so a branded type is also a proof that
 * validation has already happened.
 *
 * @example
 * type UserId = Brand<string, 'UserId'>;
 * const raw: string = 'u-123';
 * const id: UserId = raw;            // ✗ compile error — must be validated
 */
export type Brand<TValue, TBrand extends string> = TValue & {
  readonly [brand]: TBrand;
};

/** Recovers the underlying primitive of a branded type. */
export type Unbrand<T> = T extends Brand<infer TValue, string> ? TValue : T;
