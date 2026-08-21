import { createRouter as createTanStackRouter } from '@tanstack/react-router';
import { createIsomorphicFn } from '@tanstack/react-start';

// Statically imported, and removed from the client build with the server half
// of the isomorphic function above — asserted by a test that greps the emitted
// client bundle for `async_hooks`.
import { currentNonce } from './server/nonce.js';

import { routeTree } from './routeTree.gen';

/**
 * The router.
 *
 * Exported as `getRouter`, which is the name TanStack Start's generated client
 * and server entries import.
 *
 * `defaultPreload` is off: preloading would issue dashboard loads on hover, and
 * each one costs a Cost Explorer request in a live deployment. A dashboard is
 * not a link worth prefetching.
 */
/**
 * Reads the request's CSP nonce.
 *
 * Isomorphic: on the server it reads the value the request middleware minted; in
 * the browser it returns nothing, and the server half — along with
 * `node:async_hooks` — is stripped from the client bundle. Hydration needs no
 * nonce, because by then the scripts have already run.
 */
const nonce = createIsomorphicFn()
  .server(() => currentNonce())
  .client(() => undefined);

export function getRouter(): ReturnType<typeof createTanStackRouter> {
  const value = nonce();

  return createTanStackRouter({
    routeTree,
    defaultPreload: false,
    scrollRestoration: true,
    // Stamps the framework's inline hydration scripts, so `script-src` can use a
    // nonce instead of `unsafe-inline`.
    ...(value === undefined ? {} : { ssr: { nonce: value } }),
  });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
