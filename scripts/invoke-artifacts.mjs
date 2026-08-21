import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Proves the deployment artefacts execute.
 *
 * `verify-artifacts.mjs` reads the archives; this one *runs* them. The two
 * answer different questions, and the second is the one that has never been
 * answered: a bundle can pass every content check and still fail on its first
 * invocation because a dependency was externalised, a top-level `await` never
 * resolved, or the handler was not where the runtime looks for it. Those
 * failures are invisible until a deployment, which is the most expensive place
 * to discover them.
 *
 * Three deliberate choices:
 *
 * 1. **The zip is extracted to a fresh temporary directory.** Running
 *    `dist/lambda/web/index.mjs` in place would let the bundle resolve files
 *    from the repository — `node_modules`, the source tree, a stray asset — and
 *    prove nothing about what was packaged. Lambda unpacks the archive into an
 *    empty `/var/task`, so the test does the same.
 * 2. **Each artefact runs in its own process.** They install different globals
 *    and build their own container; sharing a process would let one mask a
 *    failure in the other.
 * 3. **No AWS.** The artefacts run against the sample data source, which is the
 *    default when `CLOUDPILOT_DATA_SOURCE` is unset. This verifies packaging
 *    and invocation. It does *not* verify AWS integration — that needs a real
 *    deployment, and `docs/architecture/production-readiness.md` records it as
 *    unverified rather than implied.
 *
 * Run: `pnpm verify:invoke` (after `pnpm --filter @cloudpilot/web build:lambda`).
 */

const root = fileURLToPath(new URL('../apps/web/dist/lambda/', import.meta.url));
const self = fileURLToPath(import.meta.url);

// ── Child mode ───────────────────────────────────────────────────────────────
// Re-executed once per artefact. Keeping it in this file rather than a second
// script keeps the harness and what it asserts in one place.

const [mode, directory] = process.argv.slice(2);

if (mode === 'web' || mode === 'worker') {
  await invoke(mode, directory ?? '');
  process.exit(0);
}

/**
 * A minimal stand-in for the `awslambda` global the Node runtime injects.
 *
 * Narrow on purpose. It records the response metadata and collects the body so
 * the parent can assert on both, and it fails loudly if the handler writes after
 * ending — a stream left open is what holds an invocation until it times out,
 * and that bug is otherwise only visible as a billing anomaly.
 */
function installLambdaGlobal() {
  const captured = { statusCode: 0, headers: {}, chunks: [], ended: false };

  globalThis.awslambda = {
    streamifyResponse: (handler) => handler,
    HttpResponseStream: {
      from(_stream, metadata) {
        captured.statusCode = metadata.statusCode;
        captured.headers = metadata.headers;

        return {
          write(chunk) {
            if (captured.ended) throw new Error('handler wrote to the stream after ending it');
            captured.chunks.push(Buffer.from(chunk));
          },
          end() {
            captured.ended = true;
          },
        };
      },
    },
  };

  return captured;
}

/** A Lambda Function URL event, in the shape CloudFront's origin request produces. */
function functionUrlEvent(path) {
  return {
    version: '2.0',
    rawPath: path,
    rawQueryString: '',
    headers: { host: 'cloudpilot.example', 'x-forwarded-proto': 'https' },
    requestContext: { http: { method: 'GET', path, sourceIp: '203.0.113.10' } },
    isBase64Encoded: false,
  };
}

async function invoke(name, extracted) {
  const entry = join(extracted, 'index.mjs');

  if (name === 'web') {
    const captured = installLambdaGlobal();
    const { handler } = await import(entry);

    // `/` is a redirect and `/dashboard` is the document. Asserting both proves
    // the router is wired, not merely that *something* answered.
    const cases = [
      { path: '/', status: 307, location: '/dashboard' },
      { path: '/dashboard', status: 200 },
    ];

    for (const expected of cases) {
      captured.statusCode = 0;
      captured.chunks.length = 0;
      captured.ended = false;

      await handler(functionUrlEvent(expected.path), {});

      const body = Buffer.concat(captured.chunks).toString('utf8');
      const { path } = expected;

      assert(
        captured.statusCode === expected.status,
        `${path} returned ${String(captured.statusCode)}, expected ${String(expected.status)}`,
      );
      assert(captured.ended, `${path} left the response stream open`);

      if (expected.location !== undefined) {
        assert(
          header(captured.headers, 'location') === expected.location,
          `${path} did not redirect to ${expected.location}`,
        );
        report(`web ${path} → ${String(expected.status)} → ${expected.location}`);
        continue;
      }

      assert(/text\/html/.test(header(captured.headers, 'content-type')), `${path} is not HTML`);
      assert(body.includes('<html'), `${path} produced no document`);

      // The browser is an untrusted presentation layer, so what SSR emits is
      // part of the security surface: a rendered page must never carry a
      // credential or the permission list the descriptor allow-list strips.
      assert(!/(AKIA|ASIA)[0-9A-Z]{16}/.test(body), `${path} rendered an AWS access key`);
      assert(!body.includes('"permissions"'), `${path} rendered widget permissions`);

      report(`web ${path} → 200, ${String(body.length)} bytes of HTML`);
    }
    return;
  }

  const { handler } = await import(entry);
  const result = await handler();

  assert(result.ok === true, 'worker did not report success');
  assert(typeof result.key === 'string' && result.key.length > 0, 'worker wrote no storage key');
  report(`worker → stored ${result.key}`);
}

/** Header lookup is case-insensitive; the metadata object is not. */
function header(headers, name) {
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
  return key === undefined ? '' : String(headers[key]);
}

function assert(condition, message) {
  if (!condition) {
    console.error(`  ✖ ${message}`);
    process.exit(1);
  }
}

function report(message) {
  console.log(`  ✔ ${message}`);
}

// ── Parent mode ──────────────────────────────────────────────────────────────

const workspace = mkdtempSync(join(tmpdir(), 'cloudpilot-artifacts-'));
let failed = 0;

try {
  for (const name of ['web', 'worker']) {
    const archive = join(root, `${name}.zip`);
    const extracted = join(workspace, name);

    console.log(`\n${name}:`);

    // `-q` because the listing is `verify-artifacts.mjs`'s job, not this one's.
    execFileSync('unzip', ['-q', archive, '-d', extracted]);

    const child = spawnSync(process.execPath, [self, name, extracted], {
      stdio: 'inherit',
      env: {
        ...process.env,
        // Nothing inherited that would let the artefact reach AWS: an ambient
        // profile would turn a packaging test into an unreviewed API call.
        AWS_PROFILE: '',
        AWS_ACCESS_KEY_ID: '',
        AWS_SECRET_ACCESS_KEY: '',
        AWS_SESSION_TOKEN: '',
        CLOUDPILOT_DATA_SOURCE: 'sample',
      },
    });

    if (child.status !== 0) failed += 1;
  }
} finally {
  // Scoped to the directory this script created. Nothing else is touched.
  rmSync(workspace, { recursive: true, force: true });
}

if (failed > 0) {
  console.error(`\n✖ ${String(failed)} artefact(s) failed to execute\n`);
  process.exit(1);
}

console.log('\n✔ both artefacts execute from their archives\n');
