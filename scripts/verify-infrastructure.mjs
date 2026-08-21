import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Infrastructure invariants, enforced mechanically.
 *
 * The repository's standing rule is that an important boundary is a rule rather
 * than a paragraph. Terraform introduces several that no application test can
 * see — a role with `AdministratorAccess`, a bucket without a public access
 * block, a CloudFront behaviour that caches personalised HTML — so they are
 * checked here, and every check is verified by planting a violation.
 *
 * Deliberately not a generic IaC scanner. A scanner reports what is unusual;
 * this reports what *this architecture* forbids, including the two wildcard
 * permissions that are allowed precisely because they are documented.
 *
 * Run: `pnpm infra:verify` (part of `pnpm check`).
 */

const root = fileURLToPath(new URL('../terraform/', import.meta.url));

function terraformFiles(directory) {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    if (entry === '.terraform') return [];
    if (statSync(path).isDirectory()) return terraformFiles(path);
    return path.endsWith('.tf') ? [path] : [];
  });
}

const files = terraformFiles(root).map((path) => ({
  path: path.slice(root.length),
  text: readFileSync(path, 'utf8'),
}));

/** Comments explain the rules; matching them would be self-defeating. */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*#.*$/gm, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

const code = files.map((file) => ({ path: file.path, text: stripComments(file.text) }));

const failures = [];

function check(description, predicate) {
  for (const file of code) {
    const problem = predicate(file.text, file.path);
    if (problem !== undefined) failures.push(`${file.path}: ${description} — ${problem}`);
  }
}

function checkOnce(description, predicate) {
  const problem = predicate(code);
  if (problem !== undefined) failures.push(`${description} — ${problem}`);
}

// ── IAM ──────────────────────────────────────────────────────────────────────

check('no AWS-managed admin policy', (text) =>
  /AdministratorAccess|PowerUserAccess/.test(text) ? 'found an admin policy attachment' : undefined,
);

/**
 * A wildcard action is forbidden in an **Allow** and fine in a **Deny**.
 *
 * `Deny s3:*` on insecure transport is not a privilege — it is the opposite, and
 * a blanket deny is exactly how that guardrail should be written. Flagging it
 * would train people to add exceptions to this checker, which is how a checker
 * stops being believed.
 */
check('no wildcard action in an Allow statement', (text) => {
  const statements = text.matchAll(/statement\s*\{[\s\S]*?\n(?:  )?\}/g);

  for (const [statement] of statements) {
    const allows = /effect\s*=\s*"Allow"/.test(statement);
    const wildcard = /actions\s*=\s*\[\s*"(\*|[^"]*:\*)"/.exec(statement);

    if (allows && wildcard !== null) return `Allow with actions ${wildcard[1] ?? '*'}`;
  }

  return undefined;
});

/**
 * Wildcard *resources* are permitted only where the AWS service publishes no
 * resource ARNs, and only for the two statements the architecture documents.
 * Anything else must name an ARN.
 */
const DOCUMENTED_WILDCARD_SIDS = new Set(['CostExplorerRead']);

checkOnce('every wildcard resource is one of the documented two', (sources) => {
  const offenders = [];

  for (const file of sources) {
    // A statement block, from `sid` to the closing of `resources`.
    const statements = file.text.matchAll(
      /sid\s*=\s*"([^"]+)"[\s\S]{0,400}?resources\s*=\s*\[\s*"\*"\s*\]/g,
    );

    for (const [, sid] of statements) {
      if (!DOCUMENTED_WILDCARD_SIDS.has(sid)) offenders.push(`${file.path}:${sid}`);
    }
  }

  return offenders.length === 0 ? undefined : `undocumented wildcard in ${offenders.join(', ')}`;
});

// ── S3 ───────────────────────────────────────────────────────────────────────

checkOnce('every bucket has a public access block', (sources) => {
  const buckets = new Set();
  const blocked = new Set();

  for (const file of sources) {
    for (const [, name] of file.text.matchAll(/resource\s+"aws_s3_bucket"\s+"([^"]+)"/g)) {
      buckets.add(name);
    }
    for (const [, name] of file.text.matchAll(
      /resource\s+"aws_s3_bucket_public_access_block"\s+"([^"]+)"/g,
    )) {
      blocked.add(name);
    }
  }

  const unblocked = [...buckets].filter((name) => !blocked.has(name));
  return unblocked.length === 0 ? undefined : `unblocked: ${unblocked.join(', ')}`;
});

check('public access blocks are all true', (text) =>
  /block_public_acls\s*=\s*false|block_public_policy\s*=\s*false|ignore_public_acls\s*=\s*false|restrict_public_buckets\s*=\s*false/.test(
    text,
  )
    ? 'a public access block setting is false'
    : undefined,
);

checkOnce('every bucket is encrypted', (sources) => {
  const buckets = new Set();
  const encrypted = new Set();

  for (const file of sources) {
    for (const [, name] of file.text.matchAll(/resource\s+"aws_s3_bucket"\s+"([^"]+)"/g)) {
      buckets.add(name);
    }
    for (const [, name] of file.text.matchAll(
      /resource\s+"aws_s3_bucket_server_side_encryption_configuration"\s+"([^"]+)"/g,
    )) {
      encrypted.add(name);
    }
  }

  const plaintext = [...buckets].filter((name) => !encrypted.has(name));
  return plaintext.length === 0 ? undefined : `unencrypted: ${plaintext.join(', ')}`;
});

check('no public-read ACL or website hosting', (text) =>
  /acl\s*=\s*"public-read"|aws_s3_bucket_website_configuration/.test(text)
    ? 'a bucket is public-read or serves a website'
    : undefined,
);

// ── DynamoDB ─────────────────────────────────────────────────────────────────

checkOnce('the cache table is encrypted and on-demand', (sources) => {
  const table = sources.find((file) => file.text.includes('resource "aws_dynamodb_table"'));
  if (table === undefined) return undefined;

  if (!/server_side_encryption\s*\{\s*enabled\s*=\s*true/.test(table.text)) {
    return 'encryption is not enabled';
  }
  if (!/billing_mode\s*=\s*"PAY_PER_REQUEST"/.test(table.text)) {
    return 'provisioned capacity would bill for the idle hours this product exists to find';
  }

  return undefined;
});

// ── CloudFront ───────────────────────────────────────────────────────────────

/**
 * The most consequential check here.
 *
 * A dashboard is per-user, per-tenant HTML. Caching it at the edge would serve
 * one tenant's spend to another — the single worst failure this product could
 * have — so the default behaviour must use the managed *CachingDisabled* policy.
 */
const CACHING_DISABLED = '4135ea2d-6df8-44a3-9df3-4b5a84be39ad';

checkOnce('the default CloudFront behaviour never caches', (sources) => {
  const cdn = sources.find((file) => file.text.includes('default_cache_behavior'));
  if (cdn === undefined) return undefined;

  const behaviour = /default_cache_behavior\s*\{[\s\S]*?\n  \}/.exec(cdn.text);
  if (behaviour === null) return 'could not parse the default behaviour';

  return behaviour[0].includes(CACHING_DISABLED)
    ? undefined
    : 'the default behaviour must use Managed-CachingDisabled; personalised HTML must never be shared between viewers';
});

check('viewers are redirected to HTTPS', (text, path) => {
  if (!text.includes('viewer_protocol_policy')) return undefined;

  const insecure = /viewer_protocol_policy\s*=\s*"allow-all"/.test(text);
  return insecure ? `${path} permits plaintext HTTP` : undefined;
});

check('the origin is reached over TLS', (text) =>
  /origin_protocol_policy\s*=\s*"http-only"/.test(text)
    ? 'an origin is contacted over plaintext HTTP'
    : undefined,
);

check('the function URL is not public', (text) =>
  /authorization_type\s*=\s*"NONE"/.test(text)
    ? 'a Lambda function URL is publicly callable, bypassing CloudFront'
    : undefined,
);

// ── The approved topology ────────────────────────────────────────────────────

check('no infrastructure the architecture rejected', (text) => {
  const forbidden = [
    ['aws_lb"', 'an ALB'],
    ['aws_alb"', 'an ALB'],
    ['aws_nat_gateway', 'a NAT Gateway'],
    ['aws_api_gateway', 'API Gateway'],
    ['aws_apigatewayv2', 'API Gateway'],
    ['aws_ecs_cluster', 'ECS'],
    ['aws_db_instance', 'RDS'],
    ['aws_elasticsearch', 'OpenSearch'],
    ['aws_opensearch', 'OpenSearch'],
  ];

  for (const [needle, name] of forbidden) {
    if (text.includes(`resource "${needle}`) || text.includes(`resource "${needle}"`)) {
      return `${name} is outside the approved topology (docs/architecture/deployment.md)`;
    }
  }

  return undefined;
});

check('no VPC configuration on a Lambda', (text) =>
  /vpc_config\s*\{/.test(text)
    ? 'a VPC would add NAT cost and ENI latency, and cannot make Cost Explorer private'
    : undefined,
);

// ── Secrets ──────────────────────────────────────────────────────────────────

check('no secret literal in Terraform', (text) =>
  /(AKIA|ASIA)[0-9A-Z]{16}|aws_secret_access_key\s*=|BEGIN [A-Z ]*PRIVATE KEY/.test(text)
    ? 'a credential appears in a Terraform file'
    : undefined,
);

checkOnce('SSM parameter values are never owned by Terraform', (sources) => {
  const parameters = sources.find((file) => file.text.includes('resource "aws_ssm_parameter"'));
  if (parameters === undefined) return undefined;

  return /ignore_changes\s*=\s*\[\s*value\s*\]/.test(parameters.text)
    ? undefined
    : 'a parameter without `ignore_changes = [value]` puts its value in state and in every plan diff';
});

// ── Version pinning ──────────────────────────────────────────────────────────

checkOnce('every root configuration pins Terraform and the provider', (sources) => {
  const roots = sources.filter(
    (file) => file.path.startsWith('environments/') || file.path.startsWith('bootstrap/'),
  );

  const unpinned = roots
    .filter((file) => file.text.includes('required_providers'))
    .filter((file) => !/required_version\s*=\s*"~>/.test(file.text));

  return unpinned.length === 0
    ? undefined
    : `unpinned: ${unpinned.map((file) => file.path).join(', ')}`;
});

// ── Self-check ───────────────────────────────────────────────────────────────

if (files.length < 10) {
  failures.push(
    `only ${String(files.length)} Terraform files found — a glob that matched nothing would make every check above pass vacuously`,
  );
}

// ── Report ───────────────────────────────────────────────────────────────────

if (failures.length > 0) {
  console.error(`\n✖ ${String(failures.length)} infrastructure violation(s):\n`);
  for (const failure of failures) console.error(`  - ${failure}`);
  console.error('');
  process.exit(1);
}

console.log(`✔ infrastructure invariants hold (${String(files.length)} Terraform files checked)`);
