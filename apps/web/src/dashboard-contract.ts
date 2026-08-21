import type { CorrelationId, RenderedSlot } from '@cloudpilot/types';

/**
 * What the BFF sends the browser for a slot, and all it sends.
 *
 * Declared here, in a module with no server imports, because both sides need it:
 * `src/server/dashboard.ts` produces it and `src/routes/dashboard.tsx` consumes
 * it. A route importing the server module — even for a type — would create the
 * edge the client/server boundary rule forbids, and `tsPreCompilationDeps`
 * means dependency-cruiser sees type-only imports too.
 *
 * The union is deliberate. "Not signed in" is a normal outcome, not a failure,
 * and a caller that has to inspect an error to discover it will eventually
 * render a stack trace to an anonymous visitor.
 */
export interface SlotViewResult {
  readonly slot: RenderedSlot;
  readonly correlationId: CorrelationId;
}

export interface UnauthenticatedResult {
  readonly unauthenticated: true;
  readonly correlationId: CorrelationId;
}

export type SlotResponse = SlotViewResult | UnauthenticatedResult;
