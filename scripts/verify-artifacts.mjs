import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

/**
 * What may be inside a deployment artefact.
 *
 * A bundle is the last place anyone looks and the easiest place for a secret to
 * end up: a `.env` swept in by a glob, a key pasted into a fixture, a developer's
 * home directory baked into a path by a source map. None of it is visible in a
 * diff, and all of it ships.
 *
 * The archive listing and the bundle contents are both checked, because the two
 * failures are different — a `.env` *file* is a packaging mistake and an embedded
 * `AKIA…` is a source mistake.
 *
 * Run: `pnpm verify:artifacts` (after `pnpm --filter @cloudpilot/web build:lambda`).
 */

const root = fileURLToPath(new URL('../apps/web/dist/lambda/', import.meta.url));

const ARTIFACTS = [
  { name: 'web', archive: join(root, 'web.zip'), bundle: join(root, 'web/index.mjs') },
  { name: 'worker', archive: join(root, 'worker.zip'), bundle: join(root, 'worker/index.mjs') },
];

/** Lambda rejects a zip over 50 MB; well before that, size is cold-start latency. */
const MAX_ZIPPED_MB = 25;

const failures = [];

/**
 * Files that must never be packaged.
 *
 * Matched against the archive listing rather than the bundle, because these are
 * packaging mistakes: the file should not be in the artefact at all, whatever it
 * contains.
 */
const FORBIDDEN_FILES = [
  { pattern: /(^|\/)\.env(\.|$)/, reason: 'an environment file' },
  { pattern: /\.pem$|\.key$|id_rsa|\.p12$|\.pfx$/, reason: 'a private key' },
  { pattern: /(^|\/)\.aws\//, reason: 'AWS CLI configuration' },
  { pattern: /(^|\/)\.git\//, reason: 'repository metadata' },
  { pattern: /(^|\/)node_modules\//, reason: 'an unbundled dependency tree' },
  { pattern: /\.map$/, reason: 'a source map — a copy of the source shipped to production' },
  { pattern: /\.test\.|\.spec\./, reason: 'a test file' },
  { pattern: /(^|\/)__screenshots__\//, reason: 'visual baselines' },
];

/**
 * Content that must never be embedded.
 *
 * Each pattern is something that is *always* wrong in a bundle, never something
 * that is merely suspicious — a checker that cries wolf gets an exception added
 * to it and then stops being read.
 */
const FORBIDDEN_CONTENT = [
  { pattern: /(AKIA|ASIA)[0-9A-Z]{16}/, reason: 'an AWS access key id' },
  {
    // An *assignment*, not a comparison. The AWS SDK legitimately contains
    // `typeof x.aws_secret_access_key == "string"` in its shared-config parser,
    // and flagging that would train people to add exceptions to this scanner.
    pattern: /aws_secret_access_key\s*(?:=(?!=)|:\s*["'])/i,
    reason: 'an AWS secret key assignment',
  },
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, reason: 'a private key' },
  { pattern: /xox[baprs]-[0-9A-Za-z-]{10,}/, reason: 'a Slack token' },
  { pattern: /gh[pousr]_[0-9A-Za-z]{30,}/, reason: 'a GitHub token' },
  {
    // A developer's home directory, usually dragged in by a build tool that
    // resolved an absolute path. Harmless to run and embarrassing to ship.
    pattern: /\/Users\/[a-z0-9._-]+\/|\/home\/[a-z0-9._-]+\//i,
    reason: 'a local filesystem path',
  },
  {
    // The offline development posture must not be compiled into a deployed
    // artefact; configuration decides it at runtime.
    pattern: /allowInsecureLocalAuth\s*[=:]\s*true/,
    reason: 'insecure local authentication hard-coded on',
  },
];

/**
 * The one account id that may be compiled in.
 *
 * `000000000000` is not a real account — AWS reserves it as invalid — and it is
 * the placeholder the offline sample tenant uses so development needs no real
 * estate. Allowed explicitly, the way the infrastructure checker allows its two
 * documented wildcards, so the rule keeps its meaning.
 */
const PLACEHOLDER_ACCOUNT = '000000000000';

/**
 * A bare 12-digit AWS account id.
 *
 * Checked separately because the pattern is ambiguous — timestamps and hashes
 * produce 12-digit runs — so it is anchored to contexts where a number really
 * would be an account: an ARN, or an assignment to something account-shaped.
 */
const ACCOUNT_ID_PATTERNS = [
  /arn:aws:[a-z0-9-]*:[a-z0-9-]*:\d{12}:/,
  /account(?:_?id)?["'\s:=]+\d{12}/i,
];

for (const artifact of ARTIFACTS) {
  if (!existsSync(artifact.archive)) {
    failures.push(
      `${artifact.name}: ${artifact.archive} is missing — run \`pnpm --filter @cloudpilot/web build:lambda\``,
    );
    continue;
  }

  // ── Size ──────────────────────────────────────────────────────────────────
  const megabytes = statSync(artifact.archive).size / 1024 / 1024;
  if (megabytes > MAX_ZIPPED_MB) {
    failures.push(
      `${artifact.name}: ${megabytes.toFixed(2)} MB exceeds the ${String(MAX_ZIPPED_MB)} MB budget — size is cold-start latency`,
    );
  }

  // ── Archive contents ──────────────────────────────────────────────────────
  const listing = execFileSync('unzip', ['-Z1', artifact.archive], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (const entry of listing) {
    for (const forbidden of FORBIDDEN_FILES) {
      if (forbidden.pattern.test(entry)) {
        failures.push(`${artifact.name}: packages ${entry} — ${forbidden.reason}`);
      }
    }
  }

  // ── Bundle contents ───────────────────────────────────────────────────────
  const bundle = readFileSync(artifact.bundle, 'utf8');

  for (const forbidden of FORBIDDEN_CONTENT) {
    const match = forbidden.pattern.exec(bundle);
    if (match !== null) {
      // The match itself is not printed: if it is a credential, printing it puts
      // it in CI logs, which is where the next leak comes from.
      failures.push(`${artifact.name}: embeds ${forbidden.reason}`);
    }
  }

  // The placeholder is removed before matching, so a *real* account id beside it
  // is still caught.
  const withoutPlaceholder = bundle.replaceAll(PLACEHOLDER_ACCOUNT, 'PLACEHOLDER');

  for (const pattern of ACCOUNT_ID_PATTERNS) {
    if (pattern.test(withoutPlaceholder)) {
      failures.push(
        `${artifact.name}: embeds an AWS account id — resource names arrive as configuration, never compiled in`,
      );
      break;
    }
  }

  // ── Runtime shape ─────────────────────────────────────────────────────────
  if (!listing.includes('index.mjs')) {
    failures.push(
      `${artifact.name}: index.mjs is not at the archive root, so the handler cannot resolve`,
    );
  }
}

// ── Self-check ───────────────────────────────────────────────────────────────
// A scanner that silently found nothing to scan is worse than no scanner.
if (ARTIFACTS.every((artifact) => !existsSync(artifact.archive))) {
  failures.push('no artefacts were found at all — every check above passed vacuously');
}

if (failures.length > 0) {
  console.error(`\n✖ ${String(failures.length)} artefact problem(s):\n`);
  for (const failure of failures) console.error(`  - ${failure}`);
  console.error('');
  process.exit(1);
}

for (const artifact of ARTIFACTS) {
  const megabytes = statSync(artifact.archive).size / 1024 / 1024;
  console.log(
    `✔ ${artifact.name.padEnd(7)} ${megabytes.toFixed(2)} MB — no secrets, keys, env files, maps or account ids`,
  );
}
