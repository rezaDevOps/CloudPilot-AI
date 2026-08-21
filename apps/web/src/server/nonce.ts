import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The per-response CSP nonce, available to the render that needs it.
 *
 * The nonce is minted by the request middleware, which is the only place that
 * can put it in a header, but it is *needed* by the router, which renders the
 * inline scripts it has to cover. `AsyncLocalStorage` joins the two without
 * threading a parameter through the framework's internals — the same mechanism
 * correlation ids already use.
 *
 * Server-only. `src/router.tsx` reaches it through an isomorphic function whose
 * client half returns `undefined`, so `node:async_hooks` never enters a browser
 * bundle.
 */
const storage = new AsyncLocalStorage<{ readonly nonce: string }>();

export function runWithNonce<T>(nonce: string, fn: () => T): T {
  return storage.run({ nonce }, fn);
}

export function currentNonce(): string | undefined {
  return storage.getStore()?.nonce;
}
