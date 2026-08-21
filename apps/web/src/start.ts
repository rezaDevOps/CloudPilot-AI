import { createMiddleware, createStart } from '@tanstack/react-start';

import { getContainer } from './server/composition/runtime.js';
import { runWithNonce } from './server/nonce.js';
import { securityHeaders } from './server/security-headers.js';

/**
 * Global request middleware.
 *
 * Security headers are applied here — once, for every response — rather than per
 * route. A header that protects most pages protects none of the ones someone
 * forgot to annotate, and the API route and the dashboard need the same
 * protection for different reasons.
 *
 * The nonce is minted *before* the render so the router can stamp it onto the
 * inline scripts it emits, and used afterwards to build the header. Both halves
 * must agree: a nonce in the header that no script carries blocks hydration
 * silently, which is exactly what the CSP end-to-end test exists to catch.
 */
const security = createMiddleware({ type: 'request' }).server(async ({ next }) => {
  const nonce = crypto.randomUUID().replaceAll('-', '');

  const result = await runWithNonce(nonce, async () => await next());

  // From validated configuration rather than a second raw environment read:
  // `nodeEnv` has already been parsed once, at startup, and an ESLint rule keeps
  // `process.env` inside the composition root for exactly this reason.
  const { config } = await getContainer();

  const headers = securityHeaders({ https: config.nodeEnv === 'production', nonce });

  for (const [name, value] of Object.entries(headers)) {
    result.response.headers.set(name, value);
  }

  return result;
});

export const startInstance = createStart(() => ({
  requestMiddleware: [security],
}));
