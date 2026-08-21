import { toRequest, type FunctionUrlEvent } from '../src/server/lambda-request.js';

/**
 * The web application's Lambda entry.
 *
 * `vite build` emits a Web-standard fetch handler. Lambda's own contract is
 * `(event, context)`, so something has to bridge the two — this is that, and
 * only that.
 *
 * It is **not** `serve.mjs`. That file runs the same handler on `node:http` for
 * local production verification and serves static assets; neither applies here,
 * because Lambda has no socket to listen on and CloudFront serves the assets
 * from S3. Both are launchers for the same built application, which is the
 * point: the application is a fetch handler, and each host gets a small adapter
 * rather than a rewrite.
 *
 * Responses stream. `awslambda.streamifyResponse` is what makes SSR arrive
 * progressively rather than buffering the whole document, and it lifts the 6 MB
 * buffered-payload limit.
 */

interface FetchHandler {
  readonly fetch: (request: Request) => Promise<Response>;
}

// The built SSR application. Imported for its side-effect-free default export;
// the bundler resolves it at build time, so there is no runtime path lookup.
const app = (await import('../dist/server/server.js')) as { readonly default: FetchHandler };

async function pipe(response: Response, responseStream: NodeJS.WritableStream): Promise<void> {
  const stream = awslambda.HttpResponseStream.from(responseStream, {
    statusCode: response.status,
    headers: Object.fromEntries(response.headers.entries()),
  });

  if (response.body === null) {
    stream.end();
    return;
  }

  const reader = response.body.getReader();

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      stream.write(value);
    }
  } finally {
    // In `finally` so a mid-stream failure still closes the response. A stream
    // left open holds the invocation until it times out.
    stream.end();
  }
}

export const handler = awslambda.streamifyResponse(async (event, responseStream) => {
  const response = await app.default.fetch(toRequest(event as FunctionUrlEvent));
  await pipe(response, responseStream);
});
