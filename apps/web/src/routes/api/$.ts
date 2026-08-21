import { createFileRoute } from '@tanstack/react-router';

/**
 * The catch-all API route.
 *
 * One route for every operation a plugin exposes over REST. Adding a capability
 * adds endpoints without this file changing — and there is deliberately nothing
 * here to change: the handler decodes the framework's request, hands it to the
 * adapter, and encodes what comes back.
 */
export const Route = createFileRoute('/api/$')({
  server: {
    handlers: {
      GET: async ({ request }) => await proxy(request),
      POST: async ({ request }) => await proxy(request),
      PUT: async ({ request }) => await proxy(request),
      PATCH: async ({ request }) => await proxy(request),
      DELETE: async ({ request }) => await proxy(request),
    },
  },
});

async function proxy(request: Request): Promise<Response> {
  // Imported inside the handler so the composition root stays out of the client
  // bundle, exactly as the dashboard loader does.
  const { getCookies } = await import('@tanstack/react-start/server');
  const { handleApiRequest } = await import('../../server/api.js');

  const url = new URL(request.url);

  const result = await handleApiRequest({
    method: request.method,
    // The adapter mounts a plugin's operations, so it sees the path *after*
    // `/api`. Keeping the prefix here means the route table stays free of it.
    path: url.pathname.replace(/^\/api/, ''),
    query: Object.fromEntries(url.searchParams.entries()),
    body: await readJsonBody(request),
    headers: Object.fromEntries(request.headers.entries()),
    cookies: getCookies(),
    url: request.url,
  });

  return new Response(result.body, { status: result.status, headers: result.headers });
}

/**
 * Reads a JSON body, tolerating an absent or malformed one.
 *
 * A malformed body becomes `undefined` and is rejected by the operation's own
 * input schema with a proper problem document — rather than throwing here and
 * producing a framework stack trace.
 */
async function readJsonBody(request: Request): Promise<unknown> {
  if (request.method === 'GET' || request.method === 'DELETE') return undefined;

  try {
    return (await request.json()) as unknown;
  } catch {
    return undefined;
  }
}
