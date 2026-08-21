import { randomUUID } from 'node:crypto';

import type { CorrelationId, Iso8601Date, Iso8601DateTime, JsonValue } from '@cloudpilot/types';

import type {
  ClockPort,
  FeatureFlagPort,
  FlagContext,
  IdGeneratorPort,
} from '../../ports/platform.js';

export class SystemClock implements ClockPort {
  public now(): Iso8601DateTime {
    return new Date().toISOString() as Iso8601DateTime;
  }

  public today(): Iso8601Date {
    return new Date().toISOString().slice(0, 10) as Iso8601Date;
  }

  public epochMillis(): number {
    return Date.now();
  }
}

/**
 * A clock frozen at a chosen instant.
 *
 * What makes "the previous seven days" assertable: a test pins the date and the
 * report becomes reproducible rather than changing every midnight.
 */
export class FixedClock implements ClockPort {
  #instant: Date;

  public constructor(instant: string | Date) {
    this.#instant = typeof instant === 'string' ? new Date(instant) : instant;
  }

  public now(): Iso8601DateTime {
    return this.#instant.toISOString() as Iso8601DateTime;
  }

  public today(): Iso8601Date {
    return this.#instant.toISOString().slice(0, 10) as Iso8601Date;
  }

  public epochMillis(): number {
    return this.#instant.getTime();
  }

  /** Advances the clock, for testing time-dependent behaviour. */
  public advance(millis: number): void {
    this.#instant = new Date(this.#instant.getTime() + millis);
  }

  public set(instant: string | Date): void {
    this.#instant = typeof instant === 'string' ? new Date(instant) : instant;
  }
}

/**
 * Flags from a static map.
 *
 * Sufficient for the MVP and for tests. AppConfig and LaunchDarkly adapters
 * later present the same synchronous surface by answering from a background-
 * refreshed snapshot.
 */
export class StaticFeatureFlags implements FeatureFlagPort {
  readonly #flags: ReadonlyMap<string, JsonValue>;

  public constructor(flags: Readonly<Record<string, JsonValue>> = {}) {
    this.#flags = new Map(Object.entries(flags));
  }

  public isEnabled(flag: string, _context?: FlagContext): boolean {
    return this.#flags.get(flag) === true;
  }

  public variant<T extends JsonValue>(flag: string, fallback: T, _context?: FlagContext): T {
    const value = this.#flags.get(flag);
    return value === undefined ? fallback : (value as T);
  }
}

/** UUID v7 — time-ordered, so identifiers sort chronologically. */
export class UuidIdGenerator implements IdGeneratorPort {
  public uuid(): string {
    return uuidV7();
  }

  public correlationId(): CorrelationId {
    return uuidV7() as CorrelationId;
  }
}

/**
 * Deterministic ids for tests, so snapshots stay stable.
 */
export class SequentialIdGenerator implements IdGeneratorPort {
  #counter = 0;
  readonly #prefix: string;

  public constructor(prefix = 'id') {
    this.#prefix = prefix;
  }

  public uuid(): string {
    this.#counter += 1;
    return `${this.#prefix}-${String(this.#counter).padStart(8, '0')}`;
  }

  public correlationId(): CorrelationId {
    return this.uuid() as CorrelationId;
  }
}

/**
 * Builds a UUID v7 per RFC 9562: a 48-bit big-endian millisecond timestamp, a
 * 12-bit sequence counter, then random bits, with version and variant set.
 *
 * **Monotonic within a millisecond.** A plain v7 only orders ids across
 * milliseconds; two generated in the same millisecond differ solely in random
 * bits, so roughly half of such pairs sort backwards. That would break the
 * property this generator is chosen for — ids sorting chronologically, so index
 * locality holds and paginating by id equals paginating by creation time.
 *
 * The counter (RFC 9562 §6.2, "monotonic random") occupies `rand_a`. It is
 * seeded in the lower half of its range so there is headroom, incremented while
 * the timestamp is unchanged, and on overflow the timestamp is borrowed forward
 * by one millisecond rather than wrapping — wrapping would emit a smaller id.
 *
 * Hand-rolled because `crypto.randomUUID()` only produces v4, and `kernel` must
 * stay free of third-party runtime dependencies.
 */
const COUNTER_MAX = 0x0fff;

let lastTimestamp = -1n;
let counter = 0;

function uuidV7(): string {
  const bytes = new Uint8Array(16);
  const random = randomUUID().replaceAll('-', '');

  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Number.parseInt(random.slice(i * 2, i * 2 + 2), 16);
  }

  let timestamp = BigInt(Date.now());

  if (timestamp === lastTimestamp) {
    counter += 1;
    if (counter > COUNTER_MAX) {
      // Borrow from the next millisecond so the sequence keeps increasing.
      timestamp += 1n;
      counter = 0;
    }
  } else {
    if (timestamp < lastTimestamp) {
      // The wall clock moved backwards (NTP correction). Holding the previous
      // timestamp preserves monotonicity at the cost of a slightly future id.
      timestamp = lastTimestamp;
      counter += 1;
    } else {
      counter = Number.parseInt(random.slice(0, 3), 16) & 0x07ff;
    }
  }

  lastTimestamp = timestamp;

  for (let i = 0; i < 6; i += 1) {
    bytes[i] = Number((timestamp >> BigInt(8 * (5 - i))) & 0xffn);
  }

  // Version 7 in the high nibble of byte 6, with the counter's high nibble
  // beside it; the counter's low byte occupies byte 7.
  bytes[6] = 0x70 | ((counter >> 8) & 0x0f);
  bytes[7] = counter & 0xff;

  // RFC 4122 variant in the top two bits of byte 8.
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
