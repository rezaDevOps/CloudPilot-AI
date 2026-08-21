# Production Readiness — Milestone 10

> ## STATUS: BLOCKED — NO DEDICATED STAGING ACCOUNT
>
> **M10 is not complete.** Phases 1, 2 and 13 are done. Phases 3–12 have not started and
> cannot start, because no AWS account exists that is identified as CloudPilot staging.
>
> Nothing in this document should be read as evidence that CloudPilot has run in AWS.
> It has not. Every AWS runtime behaviour listed in §4 is **unverified**.

Companion to [`./deployment.md`](./deployment.md) (the approved topology),
[`./deployment-review.md`](./deployment-review.md) (the M9 review) and
[`./README.md`](./README.md).

Date of verification: **2026-08-17**. Re-verify §1 before acting on it; the facts below are
a snapshot, and an account's identity is the one thing that must never be assumed to have
held since the last time someone looked.

---

## 0. Why this document exists

M10 was never a feature milestone. Its purpose was to prove that the infrastructure written
in M9 actually runs the real application — and specifically to close the one risk M9 could
not close on paper: **Lambda artefact packaging and invocation had not been verified.**

That risk was real. Phase 2 found three defects, one of which meant the web Lambda **could
not start at all** (§3.1). It would have failed on its first invocation in AWS, after a
deployment, which is the most expensive place to discover it.

The rest of M10 — everything that requires an AWS account — remains open. This document
separates what was actually verified from what was not, because the failure mode this
milestone exists to prevent is a team believing the second list is shorter than it is.

---

## 1. Phase 1 — Account verification: STOPPED

The M10 brief was explicit: _"AWS credentials being available does NOT mean deployment is
authorized"_, _"Never infer that an account is staging"_, and _"Do not use the previously
observed management account."_

Credentials **were** available. The account was verified anyway, and the verification is
what stopped the milestone.

| Check               | Command                                   | Result                                               |
| ------------------- | ----------------------------------------- | ---------------------------------------------------- |
| Profiles            | `aws configure list-profiles`             | one profile: `default`                               |
| Credential env vars | —                                         | none set                                             |
| Caller identity     | `aws sts get-caller-identity`             | `703671892588`, `arn:aws:iam::703671892588:user/dev` |
| Account alias       | `aws iam list-account-aliases`            | `{"AccountAliases": []}` — **no alias**              |
| Organization        | `aws organizations describe-organization` | master account = `703671892588`                      |
| Accounts in org     | `aws organizations list-accounts`         | exactly one: `703671892588 rezaDevOps`               |
| Region              | —                                         | `us-west-2`                                          |

### Conclusion

The only reachable account **is** the AWS Organizations management account. It has no alias,
no `staging` designation, and nothing distinguishing it as an environment. It is therefore:

- an AWS Organization management account
- **not** a dedicated staging account
- **not** approved for CloudPilot staging

**This account is BLOCKED for CloudPilot deployment.** No Terraform plan, no Terraform apply,
no resource creation, no modification of local AWS configuration was performed against it —
and none may be.

A management account is the worst possible deployment target: it holds the organization's
root of trust, its SCPs and its billing relationship to every account beneath it. A misapplied
IAM policy there is not an environment problem, it is an organization problem. That is the
reason for the rule, not merely tidiness about naming.

### What was deliberately not done

Read-only identity calls only. Specifically **not** done: creating a staging account,
modifying Organizations, creating IAM users or roles, creating buckets, tables, functions or
distributions, running `terraform plan` or `terraform apply`, writing credentials into files,
or asking for credentials to be provided.

---

## 2. Verified

Everything in this section was executed and observed on **2026-08-17**, locally. Each entry
states what the verification actually covers — several are narrower than their name suggests,
and saying so is the point of the section.

### 2.1 Architecture

| Area                  | How verified                                                                                      | Result   |
| --------------------- | ------------------------------------------------------------------------------------------------- | -------- |
| Layer boundaries      | `pnpm boundaries` (dependency-cruiser, with `dist` built)                                         | clean    |
| Plugin isolation      | boundary rules: no plugin imports another; no plugin imports React/Next/frontend                  | clean    |
| Anti-corruption layer | `packages/aws` `surface.test.ts` inspects emitted `.d.ts` for AWS SDK types crossing the boundary | clean    |
| Browser bans          | `apps/web` rules: no AWS SDK, no `packages/aws`, no plugin implementation imports                 | clean    |
| Composition root      | only `apps/web/src/server/composition/container.ts` may import a plugin                           | enforced |

Every one of these rules was, when written, verified by **planting a deliberate violation**
and confirming the build failed. That practice is the reason the rules are believed.

### 2.2 Terraform — static only

| Area                      | How verified                                                           | Result                   |
| ------------------------- | ---------------------------------------------------------------------- | ------------------------ |
| Formatting                | `terraform fmt -check -recursive terraform`                            | 21 files clean           |
| Validation                | `terraform validate` per root configuration                            | all configurations valid |
| Infrastructure invariants | `pnpm infra:verify` — 15 checks in `scripts/verify-infrastructure.mjs` | clean                    |

`verify-infrastructure.mjs` enforces, among others: no `AdministratorAccess`; no wildcard
action in an **Allow** statement (a wildcard in a **Deny** is the opposite of a privilege and
is permitted); wildcard _resources_ only for the documented `CostExplorerRead` statement;
every bucket has a public access block with all four settings true; every bucket encrypted;
no public-read ACL or website hosting; the cache table encrypted and `PAY_PER_REQUEST`; the
**default CloudFront behaviour uses `Managed-CachingDisabled`** — the most consequential
check here, since caching per-tenant HTML at the edge would serve one tenant's spend to
another; HTTPS-only viewers; TLS to origin; no public Function URL (`authorization_type` is
never `NONE`); no ALB, NAT Gateway, API Gateway, ECS, RDS or OpenSearch; no Lambda VPC
config; no secret literal in any `.tf`; and `ignore_changes = [value]` on every SSM parameter.

> **This is static analysis of Terraform source. It is not a plan, and it is not an apply.**
> It proves the configuration says the right things. It proves nothing about what AWS would
> do with it. IAM in particular is verified only as _written policy documents_ — see §4.1.

### 2.3 Lambda artefacts — built, scanned and **executed**

| Area                     | How verified                                                                     | Result                                                             |
| ------------------------ | -------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Build                    | `pnpm --filter @cloudpilot/web build:lambda` (esbuild, `node22`, ESM, bundled)   | `web.zip` 0.53 MB, `worker.zip` 0.41 MB                            |
| Security scanning        | `scripts/verify-artifacts.mjs` — archive listing + bundle contents               | clean                                                              |
| Secret scanning          | same, see §5.2 for the full rule set                                             | clean                                                              |
| Web archive execution    | `scripts/invoke-artifacts.mjs` — extracted zip, fresh temp dir, isolated process | `/` → 307 → `/dashboard`; `/dashboard` → 200, 12 751 bytes of HTML |
| Worker archive execution | same harness                                                                     | stored `local/2026-08-17.json`, total `814.3991463873`             |

The execution harness makes three deliberate choices, because a weaker version of it would
have proved nothing:

1. **The zip is extracted to a fresh temporary directory.** Running `dist/lambda/web/index.mjs`
   in place would let the bundle resolve `node_modules`, the source tree or a stray asset from
   the repository. Lambda unpacks into an empty `/var/task`, so the harness does the same.
2. **Each artefact runs in its own process.** They install different globals and build their
   own container; sharing a process would let one mask a failure in the other.
3. **AWS credentials are explicitly blanked** in the child environment. An inherited ambient
   profile would silently turn a packaging test into an unreviewed AWS API call.

The `awslambda` global — injected by the Node runtime, declared nowhere in any SDK — is
shimmed narrowly: it records response metadata, collects the body, and **throws if the handler
writes after ending the stream**, because a stream left open holds an invocation until it
times out and shows up only as a billing anomaly.

### 2.4 Offline application behaviour

Verified by executing the **built artefact**, not the dev server and not a mock. All of it ran
against the sample data source with no network and no AWS.

| Area              | What was observed                                                                                                                                                           |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SSR               | `/dashboard` returned a complete server-rendered document (12 751 bytes, `text/html`, `<html>` present)                                                                     |
| Routing           | `/` returned 307 with `location: /dashboard` — proving the router is wired, not merely that something answered                                                              |
| Hydration         | covered by the Playwright suite against the production build (M8.1); the visual dashboard scenarios photograph a hydrated page                                              |
| BFF               | the dashboard request dispatched `finops.reports.weekly.get` three times through the real dispatcher, logged with `durationMs`                                              |
| Authentication    | `LocalDevAuthentication` ran; it refuses to operate unless `allowInsecureLocalAuth` is set, and **ignores the request entirely** so identity cannot be chosen by the caller |
| Tenant resolution | `SingleTenantResolver` resolved `tenantId: local`, `accountId: 000000000000` — logged on the worker run                                                                     |
| Authorization     | the full dispatch pipeline ran: validate → authenticate → authorize → policy → cache → trace → handle → validate output → audit → measure                                   |
| Cache             | in-memory `CachePort`; authorization precedes the cache lookup, so a cache hit cannot bypass it                                                                             |
| Weekly report     | the worker resolved a tenant, dispatched the existing operation, and wrote through `StoragePort` to `local/2026-08-17.json`                                                 |

> **"Offline" is load-bearing in every row above.** These verify the code paths, the wiring and
> the ordering. They verify **no** AWS service behaviour, and the adapters exercised were the
> in-memory ones, not the DynamoDB, S3 or CloudWatch implementations. See §4.

### 2.5 Existing test suites

| Suite                                                                       | Result                                                                                                                                                                |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit and integration tests                                                  | **1 376 passing** across 15 packages                                                                                                                                  |
| `pnpm check` (format → lint → typecheck → boundaries → infra:verify → test) | **32/32 tasks green**                                                                                                                                                 |
| Coverage gates                                                              | all met                                                                                                                                                               |
| Visual regression                                                           | 21 scenarios × 2 platforms = 42 baselines, on pinned Chromium (`@playwright/test` at exact `1.62.1`), Linux baselines generated in the pinned CI-equivalent container |
| `pnpm report:weekly`                                                        | green                                                                                                                                                                 |

Per-package test counts: shared 187, kernel 277, aws 185, finops 142, agent 105, transport 97,
web 92, ui 70, logging 48, config 38, cloud 37, cli 37, mcp 27, plugin-example 20,
mcp-server 14.

---

## 3. Phase 2 production findings

Three real defects. All three were introduced by code that passed every existing test, every
type check and every boundary rule, and all three would have first appeared in AWS.

### 3.1 The web Lambda could not start — ESM bundle dynamic `require` failure

**Severity: complete failure of the web application on first invocation.**

```
Error: Dynamic require of "process" is not supported
```

The bundle is emitted as ESM, but the dependency graph is not. Several CommonJS packages —
inside the AWS SDK among others — call `require('process')` or `require('stream')` at runtime.
esbuild cannot rewrite those into static imports, so it emits a shim that **throws**. The
bundle builds successfully, scans clean, is the right size, has `index.mjs` at the archive
root, and fails the moment it is invoked.

**Fix** — a `createRequire` banner in `apps/web/scripts/build-lambda.mjs`:

```js
import { createRequire as __cloudpilotCreateRequire } from 'node:module';
const require = __cloudpilotCreateRequire(import.meta.url);
```

esbuild's shim checks `typeof require`; giving it a real one restores the built-ins. It
resolves only what the Node runtime already provides — the bundle carries no `node_modules`
for it to reach into — so this does not reopen the bundle to the filesystem.

**This fix is verified by planting a violation.** Removing the banner and re-running
`invoke-artifacts` fails **both** artefacts. That was executed, not assumed.

### 3.2 A developer's home directory shipped to production

**Severity: information disclosure; build reproducibility.**

TanStack Start's route manifest records an absolute `filePath` per route, which esbuild
faithfully bundled:

```
routes:{__root__:{filePath:"/Users/rezazamani/Documents/DEV/My Projects/CloudPilot AI/apps/web/src/routes/…"
```

A developer's username and local directory layout, compiled into a production artefact.
Nothing at runtime reads it — it exists for devtools — and it also makes the artefact
non-reproducible across machines.

**Fix** — the build rewrites the repository root to the stable marker `/cloudpilot` before
zipping, and `verify-artifacts.mjs` fails the build if any `/Users/…` or `/home/…` path
survives.

### 3.3 A false configuration warning on every deployed cold start

**Severity: erodes the one signal that catches deployment typos.**

`CLOUDPILOT_DATA_SOURCE` is set to `aws` by Terraform in **both** `staging` and `prod`
(`terraform/environments/*/main.tf`), and is read by `apps/web/src/server/composition/runtime.ts`
to select the data source. But `unrecognisedVariables()` only knew the config schema's
`ENV_MAPPING`, so every cold start would have logged:

```
Warning: CLOUDPILOT_DATA_SOURCE is not a variable CloudPilot reads
```

— about a variable that is entirely load-bearing.

This warning exists because a typo in a deployment variable is otherwise completely silent:
the value is ignored, the default applies, and nothing says why the setting had no effect.
A warning that fires on **correct** configuration is one operators learn to skip, and then it
no longer catches the typo it exists for. That is the same reasoning already applied to the
infrastructure checker's documented wildcard allowances.

**Fix** — `unrecognisedVariables(env, hostVariables)`. A composition root may read variables
that select _which adapters to build_, a decision made before a `PlatformConfig` exists, so
they cannot be fields on it. The host now declares what it reads
(`CLOUDPILOT_DATA_SOURCE`, `CLOUDPILOT_DEV_ROLES`, `CLOUDPILOT_DEV_FAIL_DAYS`) rather than
this package guessing. Covered by a new unit test asserting that a declared variable is
accepted **and a near-miss typo beside it is still reported**.

### 3.4 Two scanner findings that were false positives

Corrected by tightening the rules rather than adding exceptions — an exception list is how a
checker stops being read.

| Finding                                                | Reality                                                                                                         | Change                                                                                                                          |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| "embeds an AWS secret key assignment" (both artefacts) | matched `typeof e.aws_secret_access_key=="string"` — the SDK's shared-credentials **parser**                    | pattern now matches an assignment (`=` not followed by `=`, or `:` followed by a quote), never a comparison                     |
| "embeds an AWS account id" (both artefacts)            | matched `accountId:"000000000000"` — the offline sample tenant's placeholder; AWS reserves all-zeros as invalid | that exact value is allowed explicitly and **stripped before matching**, so a real account id sitting beside it is still caught |

### 3.5 Why execution caught these and static analysis could not

The three defects share a shape: **the artefact was correct in every property that can be
read, and wrong in what it does.**

| Check                                     | Would it have caught §3.1? | Why not                                                                                                                               |
| ----------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript (`strict`, no `any`)           | No                         | the failing `require` is inside third-party CJS the compiler never sees, and it is introduced by the **bundler**, after type checking |
| ESLint                                    | No                         | it does not exist in source; esbuild generates it                                                                                     |
| 1 376 unit/integration tests              | No                         | they import from `src`, resolved by the test runner. They never load the bundle                                                       |
| dependency-cruiser                        | No                         | it analyses source imports, not emitted output                                                                                        |
| `terraform validate` / `infra:verify`     | No                         | different artefact entirely                                                                                                           |
| Visual / Playwright suite                 | No                         | runs the Vite production build via `serve.mjs`, not the Lambda zip                                                                    |
| `verify-artifacts.mjs` (content scanning) | No                         | the bundle contains no forbidden string; it is the right size with `index.mjs` at the root. **It passes**                             |
| `invoke-artifacts.mjs`                    | **Yes**                    | it ran the handler                                                                                                                    |

Every layer above the last one answers _"is the artefact shaped correctly?"_ Only execution
answers _"does the artefact work?"_, and packaging bugs live exclusively in the gap between
those two questions. §3.2 is the mirror image: static scanning caught what execution could
not, because a leaked path breaks nothing at runtime.

The generalisation worth keeping: **the build output is a distinct artefact from the source,
and it needs its own tests.** A test suite that only ever imports from `src` has never tested
what is deployed.

---

## 4. Explicitly unverified

**None of the following has been tested. Nothing in §2 should be read as partial evidence for
anything here.** The offline verification in §2.4 exercised in-memory adapters; the AWS
adapters were compiled and scanned, never run.

### 4.1 AWS IAM runtime behaviour — UNVERIFIED

IAM policies exist as Terraform source and pass static checks (§2.2). **No policy has ever
been evaluated by AWS.** Unverified: whether the capability-driven role grants enough for
each operation to succeed, whether it grants more than intended, whether trust relationships
permit the intended assume-role, and whether least privilege holds in practice. Static
analysis of a policy document and IAM's actual evaluation are different things — the second
has not happened.

### 4.2 Cost Explorer runtime integration — UNVERIFIED

No `GetCostAndUsage` call has been made. Unverified: credentials and permissions, real
response shape versus the platform DTO mapping, pagination behaviour, throttling and retry,
`ce:GetCostAndUsage` cost per call, and the `us-east-1` endpoint requirement.

### 4.3 Bedrock runtime integration — UNVERIFIED

No model has been invoked. Unverified: model availability in the deployment region, the
inference profile, permissions, latency, token cost, real narrative output and its
structured-block projection, timeout behaviour, and throttling.

### 4.4 DynamoDB runtime integration — UNVERIFIED

`DynamoDbCache` has never talked to DynamoDB. Unverified: table access, the key schema
against the real `op:v1:{tenant}:{provider}:{account}:{operationId}:{hash}` layout, TTL
eviction actually occurring, item size limits, conditional write behaviour, and
`invalidatePrefix` — which by design is **not** a request-path operation and must not require
`dynamodb:Scan`.

### 4.5 S3 runtime integration — UNVERIFIED

`S3Storage` has never talked to S3. Unverified: bucket access, the `reports/*` prefix the IAM
policy names, versioning, encryption at rest in practice, and whether the worker's report
actually lands.

### 4.6 CloudWatch audit runtime integration — UNVERIFIED

`CloudWatchAudit` has never written a log event. Unverified: log group and stream creation,
sequence-token handling, throttling, retention, whether audit records are queryable, and
whether EMF metrics are parsed into CloudWatch metrics as intended.

### 4.7 EventBridge Scheduler — UNVERIFIED

No schedule has fired. Unverified: whether the schedule triggers, whether it can invoke the
worker, retry behaviour on failure, the dead-letter path, and whether the `Errors` alarm
actually fires when the worker throws.

### 4.8 Lambda deployed in AWS — UNVERIFIED

The artefacts have run **locally, from their archives** (§2.3). They have never run in AWS.
Unverified: cold start duration, memory sizing, the 15-minute timeout for the worker,
concurrency, the ESM handler resolving as `index.handler` under the real runtime, environment
variable delivery, and whether response streaming behaves as the local shim assumes.

### 4.9 Function URL — UNVERIFIED

Never created. Unverified: `AWS_IAM` authorization actually rejecting non-CloudFront callers,
the request event shape against `toRequest()` — which is covered by 13 unit tests against a
**hand-written** event, not a real one — and streaming over the Function URL.

### 4.10 CloudFront — UNVERIFIED

Never created. Unverified: distribution behaviour, the caching-disabled default behaviour in
practice, asset caching from S3, TLS termination, and the forwarded headers `toRequest()`
depends on.

### 4.11 OAC (Origin Access Control) — UNVERIFIED

Never created. Unverified: whether OAC correctly signs requests to the Lambda Function URL and
to S3, and whether direct access is genuinely blocked without it.

### 4.12 Real staging authentication — UNVERIFIED

Only `LocalDevAuthentication` has ever run, and it refuses to operate under
`NODE_ENV=production`. **There is no production authentication adapter in the deployed path
yet.** Unverified: any real identity provider, session handling, and what a deployed
environment does when authentication is required but unconfigured.

### 4.13 Real staging tenant isolation — UNVERIFIED

Only `SingleTenantResolver` has run, resolving one hard-coded tenant. Unverified: multi-tenant
resolution, cross-tenant cache isolation under real concurrency, and whether the cache key's
tenant component prevents leakage in practice. **The single most important security property
of this product is currently verified only by unit tests and reasoning.**

### 4.14 Real AWS cost behaviour — UNVERIFIED

No AWS spend has occurred. Unverified: every figure in the M9 cost model, Cost Explorer
per-call charges, Bedrock token cost, CloudFront egress, DynamoDB on-demand pricing under real
traffic, CloudWatch Logs ingestion, and whether the projected monthly total is remotely right.

---

## 5. Artefact verification — permanently enforced

### 5.1 The pipeline

```
vite build
  → node scripts/build-lambda.mjs      # bundle, strip build paths, zip
  → node scripts/verify-artifacts.mjs  # scan the archive and the bundle
  → node scripts/invoke-artifacts.mjs  # execute both handlers from their zips
```

Wired as a single chained `build:lambda` in `apps/web/package.json`, so **an artefact cannot
be produced without being scanned and executed.** It is not a separate step someone can
forget, and not a CI-only stage that a local build bypasses.

Both stages are also exposed standalone at the repository root: `pnpm verify:artifacts` and
`pnpm verify:invoke`.

### 5.2 What the scanner prevents from entering an artefact

`scripts/verify-artifacts.mjs` checks the **archive listing** and the **bundle contents**
separately, because the two failures are different in kind: a packaged `.env` is a packaging
mistake, an embedded `AKIA…` is a source mistake.

| Category                   | Rule                                                                                                                               |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Credentials                | `AKIA`/`ASIA` access key ids; `aws_secret_access_key` **assignments** (not comparisons)                                            |
| Secrets                    | Slack tokens (`xox[baprs]-…`), GitHub tokens (`gh[pousr]_…`)                                                                       |
| Private keys               | `-----BEGIN … PRIVATE KEY-----` in content; `.pem`, `.key`, `id_rsa`, `.p12`, `.pfx` in the listing                                |
| `.env` files               | any `.env` / `.env.*` entry                                                                                                        |
| AWS account IDs            | ARNs containing 12 digits; `account`/`accountId` assignments — with `000000000000` allowed explicitly and stripped before matching |
| Developer filesystem paths | `/Users/<name>/` or `/home/<name>/`                                                                                                |
| Development configuration  | `allowInsecureLocalAuth` hard-coded true                                                                                           |
| Other packaging mistakes   | `.aws/`, `.git/`, `node_modules/`, `.map` source maps, test files, `__screenshots__/`                                              |
| Runtime shape              | `index.mjs` must be at the archive root                                                                                            |
| Size                       | 25 MB zipped budget (Lambda's hard limit is 50 MB; size is cold-start latency)                                                     |

Two design decisions worth preserving:

- **The matched text is never printed.** If it is a credential, printing it puts it into CI
  logs, which is where the next leak comes from.
- **The scanner fails if it finds no artefacts at all.** A checker that silently scanned
  nothing is worse than no checker, because every rule above would pass vacuously.

### 5.3 The `createRequire` verification

Keep it. The banner in `build-lambda.mjs` is the fix for §3.1, and `invoke-artifacts.mjs` is
what proves it is still working. The pairing is the point: the fix is one line that looks
inert and deletable, and the check is the only thing standing between removing it and a
totally dead web application in production.

Confirmed on 2026-08-17 by removing the banner, rebuilding and re-running — **both artefacts
failed to execute** — then restoring it.

### 5.4 What the harness asserts

Beyond "it did not throw":

- `/` returns **307** with `location: /dashboard`, and `/dashboard` returns **200** with
  `text/html` and a real `<html>` document — routing, not merely a response.
- The response stream is **ended**, and writing after ending throws.
- The rendered HTML contains **no AWS access key** and **no `"permissions"` field** — the
  browser is an untrusted presentation layer, so SSR output is part of the security surface,
  and `PublicWidgetDescriptor` is an allow-list precisely to strip permissions. This is the
  same class of leak a previous milestone's security test caught.
- The worker reports success **and** a non-empty storage key.

---

## 6. Prerequisite for continuing M10

### The requirement

> **A dedicated AWS account must exist and be explicitly identified as CloudPilot staging.**

It must not be the management account `703671892588`. It must not be an account that merely
has credentials available. It must be an account the user names, deliberately, as CloudPilot
staging.

### Resuming Phase 3, once that account exists

**Do not continue automatically.** When the account exists and has been explicitly identified,
Phase 3 resumes in this order, stopping at any mismatch:

1. **Account identity verification** — `aws sts get-caller-identity`; confirm the account id
   matches the explicitly approved staging account, and confirm the account alias/name.
   Confirm it is **not** an Organizations management account.
2. **Region verification** — confirm the region matches the intended staging region.
3. **`terraform plan`** — against `terraform/environments/staging` only.
4. **Plan review** — read the plan in full. Confirm resource count, IAM policy contents, and
   that nothing outside the approved topology appears.
5. **Staging apply** — only after the plan has been reviewed and approved.

If **anything** does not explicitly match the intended staging environment: **STOP.** Do not
guess. Do not deploy. Do not run `terraform apply`.

After the apply, Phases 4–12 verify the items in §4, and this document is updated to move
them from "unverified" to "verified" **one at a time, with evidence** — not as a block.

---

## 7. Safety rules in force

### AWS

- Credential availability is **not** deployment authorization.
- Before any AWS deployment, verify: account id, account alias/name, region, environment.
- Account `703671892588` is **BLOCKED** for CloudPilot deployment.
- Do not create a staging account, modify Organizations, or create IAM users, IAM roles, S3
  buckets, DynamoDB tables, Lambda functions or CloudFront distributions.
- Do not run `terraform plan` or `terraform apply` against the management account.
- Do not write credentials into files.

### Docker

Never run blanket Docker cleanup. Specifically **never**:

```
docker kill $(docker ps -q)
docker rm $(docker ps -aq)
```

Only containers explicitly labelled `cloudpilot.managed=true` may be managed. If cleanup is
required, **inspect the target containers first** and filter exclusively by that ownership
label. Do not modify unrelated containers.

This rule exists because it was violated once, stopping 29 unrelated containers belonging to
other work. They were restarted, databases first, and all 29 confirmed running — but the rule
is absolute from here.

### Logging

Never log secrets, credentials or sensitive provider payloads. Redaction is driven by
`SENSITIVE_PATHS` rather than by inspecting values, so a new credential-bearing field is
protected by adding an entry rather than by hoping a heuristic catches it.

---

## 8. Summary

| Phase                               | Status                                        |
| ----------------------------------- | --------------------------------------------- |
| 1 — Account verification            | **Complete — STOPPED at a hard blocker**      |
| 2 — Lambda artefact verification    | **Complete** — 3 real defects found and fixed |
| 3–12 — All AWS runtime verification | **BLOCKED** — not started                     |
| 13 — This document                  | **Complete**                                  |

**Remaining blocker:** no AWS account exists that is identified as CloudPilot staging. The
only account in the organization is the management account `703671892588`, which is blocked.

**CloudPilot has never run in AWS.** The application is verified offline, its artefacts are
verified to build, scan clean and execute, and its infrastructure is verified as source. The
distance between that and production is §4, and it is not small.
