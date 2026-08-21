import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';

import { serve } from 'srvx';

/**
 * The production runtime entry.
 *
 * **Why this file exists.** `vite build` emits `dist/server/server.js` whose
 * default export is a Web-standard fetch handler — `{ fetch(Request): Response }`
 * — and nothing else. That is the right output for the platforms TanStack Start
 * targets: Cloudflare, Deno, Bun, Vercel and Netlify all consume a fetch handler
 * natively and serve `dist/client` from their own CDN. Node is the one runtime
 * that does neither, so a Node deployment needs an entry that
 *
 *   1. runs the fetch handler on `node:http`, and
 *   2. serves the built client assets, which the handler returns 404 for.
 *
 * This is that entry, and it is deliberately the whole of it. It contains no
 * application behaviour: no routing, no authentication, no tenant resolution, no
 * widget logic. Every request that is not a file on disk goes to the built
 * application unchanged, so SSR, the BFF, the composition root, the security
 * middleware and the CSP nonce are exactly what a deployment runs. Replacing
 * this with a platform preset later removes the file and changes nothing above
 * it.
 *
 * `srvx` does the `node:http` ↔ `fetch` bridge. It is TanStack Start's own
 * transitive dependency, declared directly here because we now depend on it
 * deliberately rather than incidentally.
 *
 * Run: `pnpm --filter @cloudpilot/web build && pnpm --filter @cloudpilot/web start`
 */

const here = fileURLToPath(new URL('.', import.meta.url));
const clientRoot = resolve(here, 'dist/client');

const port = Number.parseInt(process.env.PORT ?? '3000', 10);
const hostname = process.env.HOST ?? '127.0.0.1';

const app = await import('./dist/server/server.js');
const handler = app.default;

/**
 * Content types for what a Vite build emits.
 *
 * Explicit rather than a dependency: the set is small, closed and known, and a
 * wrong guess here is a page that silently fails to execute a script.
 */
const CONTENT_TYPES = new Map([
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'],
  ['.woff', 'font/woff'],
  ['.map', 'application/json; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
]);

/** Vite fingerprints these, so they may be cached forever. Everything else may not. */
const HASHED_ASSET = /\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/;

/**
 * Resolves a URL path to a file inside `dist/client`, or nothing.
 *
 * The containment check is the point: `normalize` collapses `..` segments, and
 * the result must still start with the client root. Without it, a request for
 * `/assets/../../../etc/passwd` would be served happily.
 */
async function resolveAsset(pathname) {
  const decoded = decodeURIComponent(pathname);
  const candidate = resolve(join(clientRoot, normalize(decoded)));

  if (candidate !== clientRoot && !candidate.startsWith(clientRoot + sep)) return undefined;

  try {
    const stats = await stat(candidate);
    return stats.isFile() ? { path: candidate, size: stats.size } : undefined;
  } catch {
    return undefined;
  }
}

function contentTypeOf(path) {
  const dot = path.lastIndexOf('.');
  return (
    (dot === -1 ? undefined : CONTENT_TYPES.get(path.slice(dot))) ?? 'application/octet-stream'
  );
}

serve({
  port,
  hostname,
  async fetch(request) {
    const url = new URL(request.url);

    // Only ever serve a file for a safe method. A POST to an asset path is a
    // request for the application, not for the file.
    if (request.method === 'GET' || request.method === 'HEAD') {
      const asset = await resolveAsset(url.pathname);

      if (asset !== undefined) {
        const headers = {
          'content-type': contentTypeOf(asset.path),
          'content-length': String(asset.size),
          // Assets are public and not per-user, so they may be cached — but they
          // still must not be sniffed into something executable.
          'x-content-type-options': 'nosniff',
          'cache-control': HASHED_ASSET.test(url.pathname)
            ? 'public, max-age=31536000, immutable'
            : 'public, max-age=0, must-revalidate',
        };

        if (request.method === 'HEAD') return new Response(null, { headers });

        return new Response(Readable.toWeb(createReadStream(asset.path)), { headers });
      }
    }

    // Everything else is the application: SSR, the BFF, the API adapter, and the
    // security middleware that stamps the CSP nonce.
    return await handler.fetch(request);
  },
});

// eslint-disable-next-line no-console -- a process that is listening should say so
console.log(`CloudPilot web listening on http://${hostname}:${String(port)}`);
