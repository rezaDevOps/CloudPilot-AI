declare const portType: unique symbol;

/**
 * A typed handle to a port.
 *
 * Tokens exist because `requiredPorts` and `optionalPorts` are *data* — they are
 * validated, logged and compared before any plugin code runs — while
 * `ctx.resolve(token)` must still return the correctly typed implementation.
 * A bare string could do the former but not the latter.
 *
 * The `portType` property is a phantom: it exists only in the type system and is
 * never present at runtime, which is what carries `T` through `resolve`.
 */
export interface PortToken<T> {
  readonly key: string;
  readonly description: string;
  readonly [portType]?: T;
}

/**
 * Declares a port token.
 *
 * `key` is part of the platform's public contract — it appears in manifests and
 * error messages — so renaming one is a breaking change for every plugin that
 * declares it.
 */
export function createPortToken<T>(key: string, description: string): PortToken<T> {
  return { key, description };
}

/** Recovers the port type a token refers to. */
export type PortOf<TToken> = TToken extends PortToken<infer T> ? T : never;
