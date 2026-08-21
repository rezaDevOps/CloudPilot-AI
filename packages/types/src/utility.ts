/** Flattens intersections so editor tooltips show the resolved shape. */
export type Prettify<T> = { [K in keyof T]: T[K] } & {};

/**
 * An array proven to hold at least one element.
 *
 * Domain operations such as "the largest cost increase" are undefined on an
 * empty collection. Encoding non-emptiness in the type removes the empty case
 * from every downstream branch instead of guarding for it repeatedly.
 */
export type NonEmptyArray<T> = readonly [T, ...T[]];

/** Recursively readonly. Domain values are immutable by default. */
export type DeepReadonly<T> = T extends (infer TItem)[]
  ? readonly DeepReadonly<TItem>[]
  : T extends readonly (infer TItem)[]
    ? readonly DeepReadonly<TItem>[]
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;

/** Requires at least one of the given keys to be present. */
export type RequireAtLeastOne<T, TKeys extends keyof T = keyof T> = Omit<T, TKeys> &
  { [K in TKeys]-?: Required<Pick<T, K>> & Partial<Pick<T, Exclude<TKeys, K>>> }[TKeys];

/** Every property optional, recursively. Useful for partial config overrides. */
export type DeepPartial<T> = T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

/**
 * True only when two types are identical, including optionality and variance.
 *
 * Deliberately stricter than mutual assignability, which would accept `any` and
 * would not notice a widened union.
 */
/* eslint-disable @typescript-eslint/no-unnecessary-type-parameters --
   the single-use parameters are the mechanism: two conditional types are
   assignable only when their checked types are identical, and deferring the
   check behind a type parameter is what makes the comparison exact. */
export type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
/* eslint-enable @typescript-eslint/no-unnecessary-type-parameters */

/**
 * Fails to compile unless the argument is `true`.
 *
 * Used to pin a runtime value list to the union it claims to enumerate: a member
 * added to one and not the other becomes a type error at the definition site
 * rather than a gap discovered at runtime.
 */
export type Assert<T extends true> = T;
