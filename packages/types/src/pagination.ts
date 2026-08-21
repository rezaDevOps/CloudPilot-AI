import type { Brand } from './brand.js';

/**
 * Opaque cursor. Callers must treat it as meaningless and pass it back
 * verbatim, which lets an adapter change its pagination strategy — Cost
 * Explorer's `NextPageToken`, a DynamoDB `LastEvaluatedKey`, an offset — without
 * breaking a single call site.
 */
export type PageToken = Brand<string, 'PageToken'>;

export interface Page<TItem> {
  readonly items: readonly TItem[];
  /** Absent when the result set is exhausted. */
  readonly nextToken?: PageToken;
}

export interface PageRequest {
  readonly limit: number;
  readonly token?: PageToken;
}
