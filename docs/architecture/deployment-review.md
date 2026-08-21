# M9 — Security and Cost Review

> **Status: complete for staging. Production is NOT deployed and NOT reviewed here** — that is a
> separate production-readiness review, per the milestone's own instruction.
>
> Companion to [`./deployment.md`](./deployment.md), which is the approved architecture.
> Prices are us-east-1 list, mid-2026, and are estimates for comparison rather than a quote.

---

## 1. What was built

| Layer               | Delivered                                                                                                                                      |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Port adapters**   | `DynamoDbCache` (CachePort), `CloudWatchAuditSink` (AuditPort), `S3Storage` (StoragePort) — all in `packages/aws`, all behind the existing ACL |
| **Runtime entries** | `lambda/web.mjs` (fetch handler → Function URL streaming), `lambda/worker.mjs` (EventBridge → weekly report)                                   |
| **Terraform**       | 9 modules, 2 environments, bootstrap. 21 files, all `fmt`-clean and `validate`-clean                                                           |
| **Enforcement**     | `scripts/verify-infrastructure.mjs` — 15 invariants, each verified by planting a violation, wired into `pnpm check`                            |

Production configuration binds real adapters only when it names a resource; absent, every port keeps
its in-memory binding. That is what lets one build run offline and deployed, and it is why
`pnpm dev:web` and `pnpm report:weekly` still need no AWS account.

---

## 2. Security review

### IAM

Five roles, each assembled from **declared capabilities** rather than hand-written policy, so the
web role and the worker role cannot drift:

| Role                | Capabilities                                                                       | Cannot                                                                 |
| ------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `web`               | cost-explorer-read, bedrock-invoke, parameters-read, cache-read-write, audit-write | write a report, delete anything, read another environment's parameters |
| `worker`            | the above, plus reports-write                                                      | read or delete a report — `s3:PutObject` only                          |
| `scheduler`         | `lambda:InvokeFunction` on one ARN                                                 | invoke the web function, read anything                                 |
| `deploy` (design)   | scoped to the stack                                                                | assume a runtime role                                                  |
| `bootstrap` (human) | applied once                                                                       | —                                                                      |

**Exactly two wildcards exist, both single-action, both because the service publishes no resource
ARNs:**

| Wildcard                        | Why unavoidable                                        | Narrowed by                                 |
| ------------------------------- | ------------------------------------------------------ | ------------------------------------------- |
| `ce:GetCostAndUsage` on `*`     | Cost Explorer has no resource-level permissions at all | one action; `aws:RequestedRegion` condition |
| X-Ray `PutTraceSegments` on `*` | X-Ray has no resource ARNs                             | one action; only present when tracing is on |

Everything else names an ARN. Bedrock is scoped to the exact model ARNs configuration binds to a
`ModelAlias`, never `bedrock:*`. `kms:Decrypt` carries a `kms:ViaService` condition so a leaked role
cannot decrypt anything that merely shares the key. The scheduler's trust policy carries an
`aws:SourceAccount` condition against the confused-deputy pattern.

**Verified by planting:** `AdministratorAccess`, a wildcard `Allow` action, and an undocumented
wildcard resource each fail `pnpm infra:verify`.

### Data protection

| Control                | State                                                                                                                                                                 |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S3 Block Public Access | on for every bucket — asserted per bucket, not globally                                                                                                               |
| S3 encryption          | reports and state SSE-KMS with rotating CMKs; assets SSE-S3 (public-by-intent JavaScript, and a KMS request per fetch would be a recurring charge)                    |
| S3 TLS                 | bucket policy denies `s3:*` when `aws:SecureTransport` is false                                                                                                       |
| DynamoDB               | encryption on; PITR deliberately **off** — every entry is a re-derivable cache, and paying for continuous backups of a cache is the waste this product exists to find |
| SSM                    | `SecureString` under a customer-managed CMK                                                                                                                           |
| CloudWatch             | audit in its own log group with `prevent_destroy`, retention separate from operational logs                                                                           |
| CloudFront             | TLS 1.2 minimum, `redirect-to-https`, origin reached `https-only`                                                                                                     |

### The two boundaries that matter most

**Personalised HTML is never cached at the edge.** The default CloudFront behaviour uses managed
_CachingDisabled_; only `/assets/*` — content-addressed and identical for everyone — is cached. This
is the single worst failure the product could have (one tenant's spend served to another), so it is
a mechanical check, and swapping the policy id makes `pnpm infra:verify` fail.

**The origin is not a second front door.** The Function URL is `AWS_IAM` with CloudFront OAC, and a
`NONE` authorization type fails the checker.

### No credential reaches the browser

Unchanged from M8 and re-verified: `packages/ui` imports no SDK, `RenderedWidget` cannot express a
permission, `PublicWidgetDescriptor` is an allow-list, dependency-cruiser forbids the edges, and the
E2E suite greps the served HTML for `AKIA`, `arn:aws:`, account ids and `"permissions"`.

Terraform adds no new browser surface: environment variables carry resource **names**, never ARNs or
credentials, and the SDK resolves identity from the execution role.

### No secret in state or in a plan

`aws_ssm_parameter` carries a placeholder with `ignore_changes = [value]`. Terraform owns the
parameter's existence and encryption and never its value, so a value cannot appear in state, in a
plan diff or in this repository. A parameter missing that lifecycle rule fails the checker.

### No SDK type crosses a package boundary

`CacheStore`, `AuditLogWriter` and `ObjectStore` are declared in `clients.ts` — still the only module
importing an SDK — so no DynamoDB, CloudWatch or S3 type reaches an adapter's constructor.
`surface.test.ts` inspects the emitted `.d.ts` and still passes.

### Known gaps, deliberately

| Gap                             | Trigger to close                                                                                                                       |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **WAF**                         | An unauthenticated write surface. Today every route requires authentication and CloudFront absorbs volumetric traffic. $5/mo + $1/rule |
| GuardDuty, Security Hub, Config | A compliance obligation. Config alone can exceed the whole infrastructure bill                                                         |
| Custom domain + ACM             | Cosmetic for staging; needed before production                                                                                         |
| CloudTrail data events          | Management events are on by default and free; data events are per-event and not yet worth it                                           |
| Deploy-role Terraform           | Designed in `deployment.md` §4, implemented with CI in M10                                                                             |

---

## 3. Cost review

### Recurring, before any traffic

| Item                   | Monthly    | Note                                                     |
| ---------------------- | ---------- | -------------------------------------------------------- |
| Lambda (web + worker)  | **$0**     | Scale to zero; free tier covers MVP volume               |
| CloudFront             | **$0**     | 1 TB egress + 10M requests perpetual free tier           |
| Function URL           | **$0**     | No charge, unlike API Gateway's $1.00/M                  |
| DynamoDB (on-demand)   | ~$0.10     | Pennies at this volume; no provisioned capacity to idle  |
| S3 (assets + reports)  | ~$0.15     |                                                          |
| SSM Parameter Store    | **$0**     | Standard tier; Secrets Manager would be $0.40/secret     |
| SQS DLQ                | **$0**     | Free tier                                                |
| EventBridge Scheduler  | **$0**     | 52 invocations/year                                      |
| KMS                    | ~$3        | 3 CMKs at $1/mo (state, parameters, reports)             |
| CloudWatch Logs        | ~$1        | Retention set explicitly — the default is _never expire_ |
| CloudWatch EMF metrics | ~$3        | ~10 metrics at $0.30                                     |
| **Total**              | **≈ $7–8** |                                                          |

**Avoided by design:** NAT Gateway ($33+), ALB ($21), API Gateway ($1/M), Secrets Manager, WAF ($5+),
provisioned concurrency, provisioned DynamoDB capacity, infinite log retention. The rejected
Fargate + ALB + NAT topology would have been ~$67–110/mo — roughly ten times this.

### Usage-driven, and where the real money is

| Driver                 | Rate                        | Control                                                                                                                                                                     |
| ---------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Cost Explorer**      | **$0.01 per request**       | The dominant lever. Five widgets deduplicate to three operations; a 900s TTL in a _shared_ DynamoDB cache turns a refresh loop into zero calls. Alarmed at 500 requests/day |
| **Bedrock**            | per token                   | One narrative per report. The worker's `reserved_concurrency = 1` stops a retry storm becoming a token bill                                                                 |
| CloudWatch EMF metrics | $0.30/metric/month          | A metric is one name × one dimension combination. The 9-dimension cap in `EmfMetrics` bounds it; `errorCode` is the only high-cardinality dimension permitted               |
| Lambda GB-seconds      | $0.0000166667               | ARM64 at 1024 MB — larger finishes sooner often enough that cost is roughly flat while p99 improves                                                                         |
| X-Ray                  | $5/M traces after 100k free | On in staging and production, off in dev                                                                                                                                    |

### Cost decisions worth naming

- **On-demand DynamoDB**, not provisioned: the access pattern is a few reads per page load and
  nothing overnight.
- **No PITR on the cache**: it is re-derivable by definition.
- **`bucket_key_enabled`** on the reports bucket cuts KMS request charges.
- **Non-current version expiry** at 30 days: versioning without it is the classic S3 bill nobody
  notices.
- **`PriceClass_100`**: edges outside North America and Europe cost more than they are worth here.
- **Staging's schedule is off by default** — each run bills Cost Explorer, and staging exists to
  prove the wiring rather than to report.

---

## 4. What is verified, and what is not

### Verified offline, on this machine

| Check                                                            | Result                                                       |
| ---------------------------------------------------------------- | ------------------------------------------------------------ |
| `terraform fmt -check -recursive`                                | clean                                                        |
| `terraform validate` — bootstrap, 9 modules, 2 environments      | all valid                                                    |
| `pnpm infra:verify` — 15 invariants                              | pass; **14 rules proven by planting a violation**            |
| `pnpm check` (format, lint, typecheck, boundaries, infra, tests) | green                                                        |
| `pnpm test:coverage`                                             | every gate met                                               |
| `pnpm report:weekly`                                             | green                                                        |
| Architecture boundaries with `dist` built                        | no violations                                                |
| Offline development                                              | unaffected — no AWS account, network, Bedrock or auth vendor |

### NOT verified — the real-AWS boundary

**No `terraform plan` was run, and no AWS resource was created or modified.**

Credentials are present on this machine, but they belong to account `703671892588`
(`rezaDevOps`) — the **management account of an AWS Organization**, with no account alias and
unrelated workloads running in it. It is not a dedicated CloudPilot staging account, and the
approved architecture calls for one account per environment. Running even a read-only plan there
would embed that account's id into computed bucket names and misrepresent where this stack belongs.

So this stops at the boundary, deliberately.

**To run the staging plan**, in an account designated for staging:

```bash
# 1. Once per account, by a human. Keeps its state locally — the bucket that
#    would hold it does not exist yet.
cd terraform/bootstrap
terraform init
terraform apply -var environment=staging
#    Note the `state_bucket` output.

# 2. Point the environment at that bucket.
cd ../environments/staging
cp backend.hcl.example backend.hcl   # fill in bucket + region
terraform init -backend-config=backend.hcl

# 3. Plan. Requires the two artefacts CI builds.
terraform plan \
  -var web_artifact_path=../../../dist/web-lambda.zip \
  -var worker_artifact_path=../../../dist/worker-lambda.zip
```

Expected: **~35 resources to add, 0 to change, 0 to destroy.** Nothing in the configuration reads
existing infrastructure, so a first plan in a clean account is entirely creates.

**Still to build before that plan can run** (M10): the artefact bundling step — `vite build` plus the
`lambda/` entries and their production dependencies, zipped. Terraform references an artefact; it
deliberately does not build one.

---

## 5. Risks carried into M10

| Risk                                                     | Severity | Note                                                                                                                                                                     |
| -------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Lambda artefact packaging unproven                       | **High** | The entries are written and the request conversion is tested, but no bundle has been produced or invoked. Cold-start size and native-dependency behaviour are unmeasured |
| Web Lambda streaming unverified against real Lambda      | Medium   | `awslambda.streamifyResponse` exists only in the Lambda runtime; the conversion either side of it is tested, the glue is not                                             |
| CloudFront + Function URL + OAC unverified               | Medium   | The most configuration-sensitive part of the topology                                                                                                                    |
| First cold-start latency for SSR                         | Medium   | Estimated, not measured                                                                                                                                                  |
| `CachePort.invalidatePrefix` returns empty               | Low      | Deliberate and documented — prefix invalidation is an operator action, not a request-path one                                                                            |
| Audit write-through adds a CloudWatch call per operation | Low      | Correct for Lambda's freeze semantics; batch behind an explicit flush if volume demands                                                                                  |

---

## 6. Production

**Not deployed. Not applied. No production resources exist.**

`environments/prod/` is composed and validates, and differs from staging only in retention and the
schedule being on. Applying it is gated on a separate production-readiness review, which should at
minimum cover: a real staging plan and apply, measured cold-start latency, the artefact pipeline,
a custom domain with ACM, the WAF decision, alarm delivery to a real SNS destination, and the
break-glass procedure for SSM secret values.
