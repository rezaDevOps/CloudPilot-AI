/**
 * Client-side rate limiting.
 *
 * Server-side throttling is expensive in two ways that matter here: a throttled
 * Cost Explorer request is still a billable request at $0.01, and the retry it
 * provokes adds latency for no work done. Shaping traffic before it leaves the
 * process is strictly cheaper than being rejected after arrival.
 *
 * A token bucket rather than a fixed window: it permits a short burst — the
 * natural shape of a dashboard loading several panels at once — while holding
 * the sustained rate at the configured limit.
 */
export interface TokenBucketOptions {
  /** Sustained refill rate, tokens per second. */
  readonly ratePerSecond: number;
  /** Maximum burst. Also the initial fill. */
  readonly burst: number;
  /** Injected for deterministic tests. */
  readonly now?: () => number;
  /** Injected for deterministic tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export class TokenBucket {
  readonly #ratePerSecond: number;
  readonly #burst: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;

  #tokens: number;
  #lastRefillMs: number;

  public constructor(options: TokenBucketOptions) {
    this.#ratePerSecond = options.ratePerSecond;
    this.#burst = options.burst;
    this.#now = options.now ?? Date.now;
    this.#sleep =
      options.sleep ??
      ((ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms);
        }));

    this.#tokens = options.burst;
    this.#lastRefillMs = this.#now();
  }

  /** Tokens currently available. Exposed for tests and diagnostics. */
  public get available(): number {
    this.#refill();
    return this.#tokens;
  }

  /** Consumes one token, waiting if none is available. */
  public async acquire(): Promise<void> {
    this.#refill();

    if (this.#tokens >= 1) {
      this.#tokens -= 1;
      return;
    }

    const deficit = 1 - this.#tokens;
    const waitMs = Math.ceil((deficit / this.#ratePerSecond) * 1000);
    await this.#sleep(waitMs);

    this.#refill();
    // Never drop below zero: a caller that waited has earned its token even if
    // the clock granularity leaves the bucket a fraction short.
    this.#tokens = Math.max(0, this.#tokens - 1);
  }

  /** Consumes a token if one is free. Returns false rather than waiting. */
  public tryAcquire(): boolean {
    this.#refill();
    if (this.#tokens < 1) return false;

    this.#tokens -= 1;
    return true;
  }

  #refill(): void {
    const now = this.#now();
    const elapsedMs = now - this.#lastRefillMs;
    if (elapsedMs <= 0) return;

    this.#tokens = Math.min(this.#burst, this.#tokens + (elapsedMs / 1000) * this.#ratePerSecond);
    this.#lastRefillMs = now;
  }
}
