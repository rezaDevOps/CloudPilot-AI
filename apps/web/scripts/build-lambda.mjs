import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { build } from 'esbuild';

/**
 * Builds the two Lambda deployment packages.
 *
 * Bundled rather than assembled from `node_modules`. A `node_modules` tree in a
 * pnpm workspace is a forest of symlinks that a zip either follows into the
 * whole monorepo or breaks; bundling produces one file whose contents are
 * exactly what runs, which is also what makes the artefact scanner meaningful.
 *
 * Node built-ins stay external — they are the runtime. Everything else, the AWS
 * SDK included, goes in the bundle.
 *
 * Run: `pnpm --filter @cloudpilot/web build:lambda`
 */

const root = fileURLToPath(new URL('..', import.meta.url));
const out = join(root, 'dist', 'lambda');

const FUNCTIONS = [
  { name: 'web', entry: 'lambda/web.ts' },
  { name: 'worker', entry: 'lambda/worker.ts' },
];

/**
 * Gives the ESM bundle a working `require`.
 *
 * The output format is ESM, but the dependency graph is not: several CommonJS
 * packages — inside the AWS SDK among others — call `require('process')` or
 * `require('stream')` at runtime. esbuild cannot turn those into static imports,
 * so it emits a shim that throws `Dynamic require of "…" is not supported`, and
 * the failure appears on the *first invocation* rather than at build time.
 *
 * `createRequire` gives that shim a real `require` to find. It resolves only
 * what the Node runtime already provides — the bundle carries no `node_modules`
 * for it to reach into — so this restores the built-ins without reopening the
 * bundle to the filesystem.
 *
 * Verified by `scripts/invoke-artifacts.mjs`, which caught the failure this
 * exists to fix; removing this line makes that check fail again.
 */
const REQUIRE_SHIM = [
  "import { createRequire as __cloudpilotCreateRequire } from 'node:module';",
  'const require = __cloudpilotCreateRequire(import.meta.url);',
].join('\n');

rmSync(out, { recursive: true, force: true });

for (const fn of FUNCTIONS) {
  const directory = join(out, fn.name);
  mkdirSync(directory, { recursive: true });

  await build({
    entryPoints: [join(root, fn.entry)],
    // `index.mjs`, so the handler is `index.handler` and Node treats it as ESM
    // regardless of any package.json that happens to be nearby.
    outfile: join(directory, 'index.mjs'),
    bundle: true,
    platform: 'node',
    // Matches the runtime Terraform declares and the repository pins.
    target: 'node22',
    format: 'esm',
    // Node's own modules are provided by the runtime; bundling them would be
    // both impossible and pointless.
    packages: 'bundle',
    external: ['node:*'],
    minify: true,
    // No source maps in the artefact. They would roughly double its size, and a
    // map shipped to production is a copy of the source sitting next to it.
    // Stack traces are joined to a commit by the build, not by a map.
    sourcemap: false,
    // Strips `if (process.env.NODE_ENV !== 'production')` blocks from React and
    // friends, which is most of what makes a development bundle larger.
    define: { 'process.env.NODE_ENV': '"production"' },
    legalComments: 'none',
    logLevel: 'error',
    banner: { js: REQUIRE_SHIM },
  });

  // TanStack Start's route manifest records an absolute `filePath` per route,
  // which bakes the build machine's layout — and the developer's username — into
  // production. Nothing at runtime reads it; it exists for devtools. Rewriting
  // the repository root to a stable marker keeps the manifest's shape while
  // shipping no local path, and `verify-artifacts.mjs` fails the build if one
  // survives.
  const bundlePath = join(directory, 'index.mjs');
  const repositoryRoot = join(root, '..', '..');
  writeFileSync(
    bundlePath,
    readFileSync(bundlePath, 'utf8').replaceAll(repositoryRoot, '/cloudpilot'),
  );

  // `zip -j` would flatten; the handler must be at the archive root, which it
  // already is, and `-r .` from inside the directory keeps it there.
  const archive = join(out, `${fn.name}.zip`);
  execFileSync('zip', ['-q', '-r', archive, '.'], { cwd: directory });

  const bytes = statSync(archive).size;
  console.log(
    `${fn.name.padEnd(7)} ${(bytes / 1024 / 1024).toFixed(2).padStart(6)} MB  ${archive}`,
  );
}
