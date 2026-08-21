# Milestone 9 — Deployment Architecture

> **Status: PROPOSED — awaiting approval. No Terraform written, no AWS resources created.**
>
> Companion to [`./README.md`](./README.md), [`./web.md`](./web.md), [`./ports.md`](./ports.md).
> Prices are us-east-1 list, mid-2026, and are approximations for comparison rather than a quote.

---

## 0. Three findings that change the shape of this proposal

I checked the repository rather than the brief. Three things are not what a deployment plan would
normally assume, and each one makes the answer **smaller**.

### F1 — `apps/mcp-server` speaks stdio. It is not a network service.

`main.ts` connects a `StdioServerTransport`. MCP hosts _launch_ it as a subprocess; nothing connects
to it over a socket. There is no HTTP or SSE transport in `packages/mcp`.

So it cannot be deployed behind a load balancer, and giving it one would mean adding a network
transport — new functionality, which the M8 freeze excludes. **It is not deployed in the MVP.** It
ships as an artefact that an agent host (Claude Desktop, an AgentCore Gateway target) launches.

This has a consequence the brief asks about directly, in §3.

### F2 — AgentCore has an adapter but no host to run.

`packages/agent/src/runtime/agentcore.ts` implements the hosting contract — `GET /ping` and
`POST /invocations` on port 8080 — but no application mounts it. There is no `apps/agent-runtime`.
**There is nothing to deploy to AgentCore Runtime yet**, and creating one is new functionality.

### F3 — Every production port binding is still in-memory.

`packages/aws` contains `bedrock/` and `cost-explorer/` and nothing else. `CachePort`, `StoragePort`,
`SecretsPort`, `AuditPort` and `SchedulerPort` have in-memory adapters only, and `apps/web` binds
`InMemoryAuditSink` and `InMemoryCache` today.

The infrastructure below is therefore only half the milestone. **M10 must write the AWS port
adapters**, and §17 lists them. In particular an in-memory audit sink in production means the audit
trail dies with the process — that is a blocker, not a nice-to-have.

---

## 1. Deployment architecture

```
                    ┌──────────────┐
                    │   Browser    │  HTML + hydration. No credentials, ever.
                    └──────┬───────┘
                           │ HTTPS (TLS 1.2+, ACM)
                    ┌──────▼───────┐
                    │  CloudFront  │  TLS · caching for /assets/* · security headers pass through
                    └──┬────────┬──┘
             /assets/* │        │ everything else
                    ┌──▼───┐ ┌──▼─────────────────────┐
                    │  S3  │ │ Lambda (Function URL)  │  the built fetch handler
                    │assets│ │  apps/web              │  SSR · BFF · API adapter
                    └──────┘ └──┬──────────┬──────────┘
                                │          │
             ┌──────────────────┘          └──────────────┐
             │                                            │
     ┌───────▼────────┐  ┌──────────────┐  ┌──────────────▼───┐
     │ Cost Explorer  │  │   Bedrock    │  │  DynamoDB cache  │  CachePort
     │ ce:GetCost…    │  │ InvokeModel  │  │  TTL-native      │
     └────────────────┘  └──────────────┘  └──────────────────┘

     ┌─────────────────────┐      ┌────────────────────────┐
     │ EventBridge         │─────▶│ Lambda (worker)        │ same code, own role
     │ Scheduler  Mon 08:00│      │ finops.reports.weekly  │
     └─────────────────────┘      └───────┬────────────────┘
                                          ▼
                                  ┌───────────────┐
                                  │ S3 reports    │  StoragePort · versioned · lifecycle
                                  └───────────────┘

     ┌──────────────────────────────────────────────────────────────┐
     │ CloudWatch Logs (structured JSON) · EMF metrics · alarms      │
     │ CloudTrail (management events) · SSM Parameter Store (config) │
     └──────────────────────────────────────────────────────────────┘

     Not deployed in the MVP:  apps/mcp-server (stdio, F1) ·
                               AgentCore Runtime (no host app, F2) · apps/cli (a tool)
```

**No VPC. No NAT Gateway. No ALB. No API Gateway.** §5 explains why each is absent rather than
merely unmentioned.

---

## 2. Component → AWS service

| Component                    | Runs where                                      | Why                                                                                                                                                                          |
| ---------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web` (SSR + BFF + API) | **Lambda**, Function URL, behind CloudFront     | The build already emits a Web-standard fetch handler; Lambda hosts it through a runtime entry of the same shape as `serve.mjs`. Scales to zero, which matters at MVP traffic |
| Static client bundle         | **S3** + CloudFront                             | Fingerprinted, immutable, and not worth paying compute to serve                                                                                                              |
| Weekly report                | **EventBridge Scheduler → Lambda (worker)**     | The plugin already declares the schedule; the scheduler replaces the in-memory `SchedulerPort`                                                                               |
| Report artefacts             | **S3**                                          | The only durable product output in the MVP                                                                                                                                   |
| Operation cache              | **DynamoDB**, TTL attribute                     | Must be shared: an in-process cache per Lambda environment multiplies Cost Explorer requests at $0.01 each                                                                   |
| Configuration + secrets      | **SSM Parameter Store**                         | `secret://` references resolve through `SecretsPort`; standard parameters are free                                                                                           |
| Logs, metrics, traces        | **CloudWatch Logs**, EMF, optional ADOT → X-Ray | The application already emits structured JSON and EMF; nothing new is invented                                                                                               |
| `apps/mcp-server`            | **ECR image, not deployed** (F1)                | stdio transport; an agent host launches it                                                                                                                                   |
| AgentCore runtime            | **Deferred** (F2)                               | No host application exists                                                                                                                                                   |
| `apps/cli`                   | **Not deployed**                                | An operator tool. Distribute via the repository                                                                                                                              |

### Options considered and rejected

| Option                                         | Verdict                    | Reasoning                                                                                                                                                                                                                                                                         |
| ---------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ECS Fargate + ALB**                          | rejected for MVP           | ~$34–43/mo before traffic against ~$5. Buys always-warm SSR and a long-lived in-process cache — neither decisive once the cache is in DynamoDB. **This is the migration target** if SSR latency becomes a complaint; the code is a fetch handler, so it is one runtime entry away |
| **Fargate + ALB + NAT + private subnets**      | rejected                   | Adds ~$33–66/mo for NAT alone and still cannot make Cost Explorer private — `ce` has no PrivateLink endpoint. Pays for the appearance of isolation                                                                                                                                |
| **API Gateway (HTTP API)** in front of Lambda  | rejected                   | $1.00/M requests for routing this application already does. Function URLs are free and support response streaming                                                                                                                                                                 |
| **App Runner**                                 | rejected (comparison only) | The Cloud Run-like option: ~$5/mo idle plus per-request, HTTPS included, no ALB. Genuinely competitive, but it never scales to zero and adds a service with no path to the Fargate migration                                                                                      |
| **EC2**                                        | rejected                   | Patching, capacity and an idle bill for a product whose selling point is not paying for idle                                                                                                                                                                                      |
| **Lambda@Edge / CloudFront Functions** for SSR | rejected                   | Region-locked model access and a 1 MB bundle limit that this application exceeds                                                                                                                                                                                                  |

---

## 3. The credential boundary

**What is already structurally true.** The browser cannot receive a credential: `packages/ui`
imports no SDK, `RenderedWidget` cannot express one, dependency-cruiser forbids the edges, and the
M8 security suites assert on the actual payload. Nothing in this deployment changes that, and
nothing needs to.

**What is not true, and the brief assumes it is.** The brief asks whether "the MCP server remains
the sole Cost Explorer credential holder". **It is not one today.** `apps/web`'s composition root
binds `AwsCostExplorerGateway` directly when `source: 'aws'`, and by F1 the MCP server is not
deployed at all. In the MVP the **Web/BFF Lambda execution role is the Cost Explorer credential
holder**, and the worker role is a second one.

Three ways forward. I recommend the first for the MVP and the third as the target.

|                                   | Cost Explorer held by | Cost                       | Verdict                                                                                                                                                                                                          |
| --------------------------------- | --------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. BFF holds it**               | Web + worker roles    | $0                         | **Recommended for MVP.** Two least-privilege roles, one API action each, no new code                                                                                                                             |
| **B. A dedicated "cost service"** | its own Lambda        | +compute, +latency         | Rejected: a second hop with no new boundary, since the BFF would still be the only caller                                                                                                                        |
| **C. MCP service holds it**       | MCP role only         | +an HTTP transport for MCP | **The target once MCP is a service.** `plugins/finops` already ships `McpCostDataAdapter`, so the BFF would bind that instead of the AWS gateway and lose `ce:*` entirely. Only the network transport is missing |

Option C is one piece of work away and worth doing, but it is new functionality and the M8 freeze
excludes it. Recorded as ADR-3 and listed in §17.

**Enforced regardless of option:** no role that the browser can reach has `ce:*` or `bedrock:*`
attached to anything the browser controls, no credential is ever placed in a response, and the CSP
`connect-src 'self'` means the browser cannot reach an AWS endpoint even if code tried.

---

## 4. IAM role matrix

Six roles. No `AdministratorAccess`, no `*` action.

| Role                                              | AWS API                                | Action                                        | Resource                                                                                                         |
| ------------------------------------------------- | -------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **`cloudpilot-{env}-web`**                        | Cost Explorer                          | `ce:GetCostAndUsage`                          | `*` — **unavoidable**, Cost Explorer supports no resource ARNs. Constrained by `aws:RequestedRegion` and account |
|                                                   | Bedrock                                | `bedrock:InvokeModel`                         | `arn:aws:bedrock:{region}::foundation-model/{configured model}` — one ARN per configured `ModelAlias`, never `*` |
|                                                   | SSM                                    | `ssm:GetParameter`, `ssm:GetParametersByPath` | `arn:…:parameter/cloudpilot/{env}/*`                                                                             |
|                                                   | KMS                                    | `kms:Decrypt`                                 | the parameter CMK only, `kms:ViaService` = `ssm.{region}.amazonaws.com`                                          |
|                                                   | DynamoDB                               | `GetItem`, `PutItem`, `DeleteItem`, `Query`   | the cache table ARN                                                                                              |
|                                                   | CloudWatch Logs                        | `CreateLogStream`, `PutLogEvents`             | its own log group ARN                                                                                            |
|                                                   | X-Ray _(if tracing on)_                | `PutTraceSegments`, `PutTelemetryRecords`     | `*` — unavoidable, X-Ray has no resource ARNs                                                                    |
| **`cloudpilot-{env}-worker`**                     | Cost Explorer, Bedrock, SSM, KMS, Logs | as above                                      | as above                                                                                                         |
|                                                   | S3                                     | `s3:PutObject`                                | `arn:…:{reports-bucket}/reports/*` — put only, no read, no delete                                                |
| **`cloudpilot-{env}-scheduler`**                  | Lambda                                 | `lambda:InvokeFunction`                       | the worker function ARN only                                                                                     |
| **`cloudpilot-{env}-mcp`** _(deferred, F1)_       | Cost Explorer                          | `ce:GetCostAndUsage`                          | `*`                                                                                                              |
| **`cloudpilot-{env}-agentcore`** _(deferred, F2)_ | Bedrock                                | `bedrock:InvokeModel`                         | the configured model ARNs                                                                                        |
| **`cloudpilot-{env}-deploy`**                     | —                                      | scoped to the stack's resource types          | GitHub OIDC trust, `sub` pinned to repo **and** ref. Separate plan (read-only) and apply roles                   |

**Documented wildcards.** Only two, both because the service supports nothing narrower:
`ce:GetCostAndUsage` and X-Ray writes. Both are single-action, and every other statement names an
ARN. Each is annotated in the Terraform policy document with the reason.

**Deliberately absent:** no role may `iam:PassRole` except the deploy role, and no runtime role has
any `iam:*`, `ec2:*`, `s3:DeleteObject` on reports, or `ssm:PutParameter`.

---

## 5. Network architecture

**Recommendation: no VPC for the MVP.**

Every component is a managed, internet-facing AWS service talking to other AWS APIs. Placing Lambda
in a VPC would add ENI cold-start latency and force a NAT Gateway (~$33/mo per AZ) to reach Cost
Explorer — which has **no PrivateLink endpoint**, so the traffic would leave the VPC anyway. That is
paying for the appearance of isolation.

| Component           | Private networking? | Why                                                                                                                                                                                                                             |
| ------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web Lambda          | **No**              | Talks to `ce`, `bedrock`, `ssm`, `dynamodb` — all public AWS endpoints over the AWS backbone, authenticated by SigV4 and encrypted in transit. A VPC adds cost and cold-start latency and removes nothing an attacker could use |
| Worker Lambda       | **No**              | Same                                                                                                                                                                                                                            |
| DynamoDB, S3, SSM   | n/a                 | Regional services; access is IAM, not network                                                                                                                                                                                   |
| CloudFront → Lambda | n/a                 | Function URL with `AWS_IAM` auth type and CloudFront OAC, so the URL is not directly callable                                                                                                                                   |

**Inbound paths.** Exactly one: `Browser → CloudFront → (OAC, SigV4) → Lambda Function URL`. The
Function URL is **not** public — origin access control means a direct request without a CloudFront
signature is rejected.

**Egress.** Lambda → AWS service endpoints over the AWS network. No arbitrary internet egress is
required; the application makes no third-party calls.

**When a VPC becomes justified:** a database with a private endpoint (RDS/ElastiCache), a customer
requirement for PrivateLink-only egress, or the Fargate migration. At that point the shape is two
private subnets, one NAT (single-AZ for non-prod), and interface endpoints for `bedrock-runtime`,
`ssm`, `secretsmanager`, `logs`, `ecr.api`, `ecr.dkr` plus the free S3/DynamoDB gateway endpoints —
noting that ~$7.20/mo per interface endpoint makes six of them more expensive than the NAT they
replace. Recorded as ADR-2.

---

## 6. Secrets and configuration

`packages/config` remains the source of configuration semantics. Nothing changes in the application:
`loadConfig` is still the only `process.env` reader, and `secret://` references still resolve through
`SecretsPort`.

| Mechanism                               | Used for                                                                                                                   | Why                                                                                                                                                                                                                           |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Lambda environment variables**        | non-secret settings — `NODE_ENV`, `AWS_REGION`, `CLOUDPILOT_LOG_LEVEL`, `CLOUDPILOT_MODEL_REASONING`, the cache table name | Free, visible in the console (which is _good_ for non-secrets), read once by `loadConfig` at cold start                                                                                                                       |
| **SSM Parameter Store, `SecureString`** | secrets — session signing key, any future provider key                                                                     | **Standard parameters are free**; Secrets Manager is $0.40/secret/mo for rotation and cross-account sharing we do not need. Referenced as `secret://cloudpilot/{env}/session-key` and resolved by an SSM-backed `SecretsPort` |
| **Secrets Manager**                     | nothing yet                                                                                                                | Adopt only when automatic rotation is required — a database credential, or a third-party API key with a rotation SLA                                                                                                          |
| **Never**                               | secrets in environment variables, in Terraform state as plaintext, or in the repository                                    | Terraform reads parameter _names_, never values; values are seeded out of band and marked `ignore_changes`                                                                                                                    |

**The one new adapter this needs:** `SsmSecretsProvider implements SecretsPort` in `packages/aws`.
Listed in §17.

---

## 7. Observability

Everything the application emits already maps onto AWS without a second pipeline.

| Existing                              | AWS destination                                       | Notes                                                                                                       |
| ------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `StructuredLogger` → stderr, JSON     | **CloudWatch Logs**                                   | Lambda captures stdout and stderr into the function's log group. No agent, no sidecar                       |
| `EmfMetrics` → EMF documents          | **CloudWatch Metrics**, extracted from the log stream | The reason EMF was chosen in M6: metrics without an SDK, an agent or a second network path                  |
| Correlation ids (`AsyncLocalStorage`) | a field on every log line                             | Already joined to the browser's `x-correlation-id` and to a failed widget's `correlationId`                 |
| `OtelTracing` (**API only**)          | **ADOT Lambda layer → X-Ray**                         | The runtime registers the provider; the application binds nothing. Off in dev, on in staging and production |

**Cost control, which is a product-credibility issue here.** EMF creates _custom metrics_ at
**$0.30 per metric per month**, and a metric is one name × one dimension combination. `operation.*`
is dimensioned by operation, transport and error code, so a careless dimension multiplies the bill.
The 9-dimension cap already in `EmfMetrics` limits the blast radius; the deployment adds a rule that
`errorCode` is the only high-cardinality dimension permitted, and log retention is set explicitly
(30 days non-prod, 90 production) because the default is _never expire_.

**MVP alarms** — four, all actionable:

| Alarm                     | Condition                                                                | Why                                          |
| ------------------------- | ------------------------------------------------------------------------ | -------------------------------------------- |
| Weekly report did not run | `operation.succeeded{operation=finops.reports.weekly.get}` < 1 in 8 days | The product's one scheduled promise          |
| Dashboard error rate      | `operation.failed` / `operation.succeeded` > 10% over 15 min             | The user-visible symptom                     |
| Cost Explorer spend       | `ce` request count > a daily budget                                      | A caching regression is a _billing_ incident |
| Function errors           | Lambda `Errors` > 0 over 5 min                                           | Anything the pipeline did not catch          |

**Dashboards:** one CloudWatch dashboard per environment — operation latency p50/p99, success/failure
counts, Cost Explorer request count, Bedrock token usage, Lambda duration and cold starts.

---

## 8. Weekly report scheduling

```
EventBridge Scheduler  ──▶  Worker Lambda  ──▶  OperationDispatcher
  cron(0 8 ? * MON *)        (its own role)      finops.reports.weekly.get
  UTC, flexible window 15m                              │
                                                        ▼
                                          S3  reports/{tenant}/{date}.md
```

The plugin already declares this schedule (`finops-weekly-report`, `enabled: false`). EventBridge
Scheduler replaces the in-memory `SchedulerPort`; the plugin does not change.

**Why EventBridge Scheduler over an EventBridge rule:** one-shot and cron schedules in one service,
a flexible time window that avoids a thundering herd, built-in retry with a dead-letter queue, and
`$1.00 per million invocations` — which at 52 invocations a year rounds to nothing.

**Why a separate worker function rather than the web function:** a different role (the web role has
no `s3:PutObject`), a different timeout and memory profile, and a scheduled failure that cannot
degrade the interactive path.

**Not in the browser, and structurally cannot be:** scheduling is a `SchedulerPort` binding in the
composition root, and `packages/ui` cannot import the kernel.

---

## 9. Environment strategy

Three environments, two of which cost almost nothing.

| Environment    | What runs                                             | Data source                                                      | Monthly |
| -------------- | ----------------------------------------------------- | ---------------------------------------------------------------- | ------- |
| **dev**        | **Nothing deployed.** `pnpm dev:web` locally, offline | sample adapters                                                  | **$0**  |
| **staging**    | The full stack, smallest sizes, own AWS account       | real Cost Explorer against a sandbox payer account; real Bedrock | ~$5     |
| **production** | The full stack                                        | real                                                             | ~$5–15  |

**dev deploys nothing on purpose.** The offline path proven in M6–M8 — no AWS account, no network,
no Bedrock, no auth vendor — is a better development environment than a deployed one: faster,
deterministic, and free. A `dev` _AWS account_ still exists for Terraform experimentation, but it
holds no always-on compute.

Because every environment is scale-to-zero, "duplicating expensive infrastructure three times" does
not arise: three environments cost roughly what one always-on ALB would.

**Separation:** one AWS account per environment (Organizations), which is the only boundary that
actually prevents a staging change from touching production. Same Terraform modules, different
variables.

---

## 10. Terraform structure

```
terraform/
├── modules/
│   ├── web-service/        Lambda + Function URL + CloudFront + S3 assets + OAC
│   ├── scheduled-job/      EventBridge Scheduler + worker Lambda + DLQ
│   ├── data/               DynamoDB cache + S3 reports bucket
│   ├── config/             SSM parameters + KMS key (names only, never values)
│   ├── observability/      log groups + retention + alarms + dashboard
│   ├── iam-runtime/        one composable least-privilege role factory
│   └── ci-oidc/            GitHub OIDC provider + plan/apply roles
│
├── environments/
│   ├── dev/                backend.tf · main.tf · terraform.tfvars
│   ├── staging/
│   └── production/
│
├── bootstrap/              state bucket + KMS + OIDC. Applied once, locally
└── versions.tf             shared version pins
```

**Decisions:**

- **No duplicated IAM policy.** `iam-runtime` takes a list of declared capabilities
  (`cost-explorer-read`, `bedrock-invoke`, `parameters-read`, `cache-read-write`,
  `reports-write`) and emits exactly those statements. A capability's policy is written once, so the
  web role and the worker role cannot drift.
- **Remote state:** S3 with versioning, SSE-KMS, and public access blocked. **Locking via S3
  conditional writes** (`use_lockfile = true`) rather than a DynamoDB lock table — one fewer
  resource, one fewer bill, and it is the supported mechanism in current Terraform.
- **Pinning:** `required_version = "~> 1.13"`, `hashicorp/aws ~> 6.0` with a committed
  `.terraform.lock.hcl`. A provider that floats is a deployment that differs between machines.
- **Variables vs secrets:** `.tfvars` carries names, sizes and toggles. Secret _values_ are seeded
  out of band into SSM; Terraform manages the parameter resource with `ignore_changes = [value]` so
  a plan never prints a secret and an apply never overwrites one.
- **Outputs:** the CloudFront domain, the function ARNs, the role ARNs, the reports bucket and the
  log group names — consumed by CI and by the runbook, not by application code.
- **Plan/apply safety:** plan runs under a read-only role on every PR with the diff posted as a
  comment; apply is a protected environment requiring review. `prevent_destroy` on the state bucket,
  the reports bucket and the KMS key.

---

## 11. Cost analysis

Three topologies, at MVP traffic (a few thousand dashboard loads a month).

| Line item                | **A. Lambda + CloudFront** _(recommended)_ | **B. Fargate + ALB, no NAT** | **C. Fargate + ALB + NAT**  |
| ------------------------ | ------------------------------------------ | ---------------------------- | --------------------------- |
| Load balancer            | —                                          | $16.43 + LCU ≈ **$21**       | **$21**                     |
| NAT Gateway              | —                                          | —                            | **$33** (1 AZ) / $66 (2 AZ) |
| Compute                  | ~$0 (free tier)                            | $9/task ≈ **$9–18**          | **$9–18**                   |
| CloudFront               | $0 (1 TB + 10M req free)                   | $0                           | $0                          |
| S3 assets + reports      | ~$0.15                                     | ~$0.15                       | ~$0.15                      |
| DynamoDB cache           | ~$0.10                                     | ~$0.10                       | ~$0.10                      |
| SSM Parameter Store      | $0 (standard)                              | $0                           | $0                          |
| ECR                      | —                                          | ~$0.10                       | ~$0.10                      |
| CloudWatch Logs          | ~$1                                        | ~$1                          | ~$1                         |
| CloudWatch EMF metrics   | ~$3 (10 metrics)                           | ~$3                          | ~$3                         |
| **Infrastructure total** | **≈ $4–5**                                 | **≈ $34–43**                 | **≈ $67–110**               |

**Usage-driven, identical across topologies:** Cost Explorer at **$0.01 per request** and Bedrock per
token. These dominate once the product is used, which is why the DynamoDB cache is not an
optimisation but part of the design: five widgets deduplicate to three operations, and a 15-minute
TTL turns a refresh loop from three billed calls into zero.

**Recurring costs deliberately avoided:** NAT Gateway ($33+), ALB ($21), API Gateway ($1/M),
Secrets Manager ($0.40/secret), WAF ($5 + $1/rule), provisioned concurrency, a NAT per AZ, and
CloudWatch Logs with default infinite retention.

**The honest trade:** Option A costs roughly a tenth of B and pays for it with cold-start latency on
an idle dashboard. For a product whose pitch is not paying for idle, that is the right trade — and
B remains one runtime entry away if it stops being.

---

## 12. Security analysis

**Required for the MVP:**

| Control               | How                                                                                                                                                                                           |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TLS                   | ACM certificate on CloudFront, TLS 1.2 minimum, HTTP redirected to HTTPS                                                                                                                      |
| Security headers      | Already emitted by the application (CSP with per-response nonce, HSTS in production, `frame-ancestors 'none'`, `nosniff`, Referrer-Policy, Permissions-Policy) and verified in a real browser |
| Origin protection     | Function URL with `AWS_IAM` auth and CloudFront OAC, so the origin is not directly reachable                                                                                                  |
| IAM                   | Six least-privilege roles, two documented single-action wildcards, no `AdministratorAccess`                                                                                                   |
| Secrets               | SSM `SecureString` with a customer-managed KMS key; never in state, never in a response                                                                                                       |
| Encryption at rest    | S3 SSE-KMS, DynamoDB default encryption, CloudWatch Logs KMS, SSM `SecureString`                                                                                                              |
| Encryption in transit | TLS everywhere; AWS SDK SigV4 to all service endpoints                                                                                                                                        |
| Audit logging         | CloudTrail management events (free tier) + **a durable `AuditPort` binding** — see the blocker below                                                                                          |
| Dependency scanning   | Already: pnpm supply-chain policy, `minimumReleaseAge`, blocked install scripts. CI adds `pnpm audit` and Dependabot                                                                          |
| Least privilege in CI | GitHub OIDC with `sub` pinned to repository **and** ref; separate plan and apply roles                                                                                                        |

**Blocker before production traffic:** `apps/web` binds `InMemoryAuditSink`. Audit records are the
compliance artefact the platform promised in M2, and today they die with the execution environment.
A DynamoDB or S3 `AuditPort` binding is required — listed in §17 as the highest-priority M10 item.

**Deliberately deferred, with the trigger for each:**

| Deferred                                | Adopt when                                                                                                                                    |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **AWS WAF** ($5/mo + $1/rule + $0.60/M) | There is public sign-up or an unauthenticated write path. Today every route requires authentication and CloudFront absorbs volumetric traffic |
| GuardDuty, Security Hub, Config         | A compliance obligation exists. Config alone can exceed the entire infrastructure bill                                                        |
| Container hardening / image scanning    | Only if the Fargate migration happens. Lambda ships a zip; ECR scan-on-push applies to the MCP image when it is published                     |
| Multi-account SCPs                      | More than three accounts                                                                                                                      |
| Private networking                      | See §5                                                                                                                                        |

---

## 13. Disaster recovery

|                                         |                                                                                                            |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| **Stateless — recreate from Terraform** | Lambda functions, CloudFront, S3 asset bucket contents (rebuilt by CI), IAM, alarms, schedules, log groups |
| **Stateful — genuinely**                | S3 reports bucket, SSM secret _values_, Terraform state, CloudWatch Logs history                           |
| **Stateful but disposable**             | DynamoDB cache. Losing it costs Cost Explorer requests, not data                                           |

**Backup:** S3 versioning plus a lifecycle rule on the reports bucket; Terraform state bucket
versioned with `prevent_destroy`; SSM secret values documented in a break-glass procedure because
they are the one thing Terraform deliberately does not hold.

**RTO ≈ 30 minutes** — `terraform apply` into a clean account plus a deploy. **RPO = 0 for
configuration** (it is code) and **one week for reports** (the last successful scheduled run), with
the underlying data always re-derivable from Cost Explorer.

**Failure modes:**

| If this is unavailable | Result                                                                                                                                                                            |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **MCP server**         | No impact in the MVP — it is not deployed (F1). Under option C, `McpCostDataAdapter` fails and the cost widgets render `status: 'error'` while the page survives, which M8 proves |
| **AgentCore**          | No impact in the MVP (F2). Once adopted, the summariser fails and the use case _degrades_ rather than failing — the report renders without its narrative, proven in M6            |
| **Bedrock**            | AI Insights shows "Unavailable"; the other three widgets are unaffected                                                                                                           |
| **Cost Explorer**      | Every cost widget fails gracefully with a correlation id; the page, navigation and shell survive                                                                                  |
| **DynamoDB cache**     | Every request recomputes. Slower and more expensive, never incorrect                                                                                                              |
| **A whole region**     | Accepted outage. Multi-region is explicitly out of scope: it would multiply cost and complexity for a product whose data is re-derivable and whose RTO tolerance is hours         |

---

## 14. CI/CD integration plan _(design only — not implemented)_

```
push / PR
  └─ verify        format · lint · typecheck · boundaries · test:coverage · build   [exists]
  └─ visual        widget + dashboard baselines, pinned Linux container             [exists]
  └─ security      pnpm audit · Dependabot · (ECR scan when an image exists)        [new]
  └─ artefact      pnpm build → Lambda bundle; assets → S3                          [new]
  └─ terraform plan   read-only OIDC role, diff posted to the PR                    [new]
        └─ approval   protected environment, human review
              └─ apply   staging → smoke → production                               [new]
```

**Principles:** OIDC only, no long-lived AWS keys in GitHub; the plan role is read-only and distinct
from the apply role; production apply requires review; the deployed artefact is the one that was
tested, identified by commit SHA; and the smoke test after staging is the existing E2E suite pointed
at the deployed URL.

---

## 15. ADRs

**ADR-1 — Lambda over Fargate for the MVP.** A tenth of the cost, scale to zero, and the build
already emits a fetch handler. Accepted cost: cold-start latency on an idle dashboard, and a
per-environment in-process cache that the DynamoDB `CachePort` neutralises. Fargate remains one
runtime entry away.

**ADR-2 — No VPC.** Every dependency is a public AWS endpoint reached over the AWS backbone with
SigV4. A VPC would add NAT cost and ENI latency, and could not make Cost Explorer private because
it has no PrivateLink endpoint.

**ADR-3 — The BFF holds Cost Explorer credentials in the MVP.** Because the MCP server is a stdio
process and is not deployed (F1). Option C — MCP as the sole holder — needs only a network transport
for MCP, since `McpCostDataAdapter` already exists. Revisit when MCP becomes a service.

**ADR-4 — SSM Parameter Store over Secrets Manager.** Standard parameters are free; nothing yet
needs rotation or cross-account sharing. Revisit on the first credential with a rotation SLA.

**ADR-5 — S3 native state locking.** Terraform's `use_lockfile` removes the DynamoDB lock table:
one fewer resource and one fewer failure mode.

**ADR-6 — dev deploys nothing.** The offline path is faster, deterministic and free. Deploying a dev
environment would buy a worse copy of what already exists locally.

**ADR-7 — WAF deferred.** No unauthenticated write path exists. Adopt at public sign-up.

**ADR-8 — One AWS account per environment.** The only boundary that actually prevents cross-environment
damage, and free.

---

## 16. Risks and trade-offs

| Risk                                              | Severity | Mitigation                                                                                                                  |
| ------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------- |
| **In-memory `AuditPort` in production**           | **High** | Blocker. A durable binding before production traffic — §17 item 1                                                           |
| Cold-start latency on SSR                         | Medium   | Small bundle, ARM64, 1024 MB (faster CPU, often cheaper overall). Provisioned concurrency only if measured p99 justifies it |
| Cost Explorer spend from a cache regression       | Medium   | Shared DynamoDB cache, a CloudWatch alarm on request count, and the existing post-authorization cache tests                 |
| EMF metric cardinality                            | Medium   | $0.30/metric/month; dimension discipline and the existing 9-dimension cap                                                   |
| `ce:GetCostAndUsage` on `*`                       | Low      | Unavoidable — no resource ARNs exist. Single action, region and account constrained, documented in policy                   |
| Function URL misconfiguration exposing the origin | Medium   | `AWS_IAM` auth plus OAC; a smoke test asserts a direct call is rejected                                                     |
| Terraform state as a single point of failure      | Medium   | Versioned, encrypted, `prevent_destroy`, separate bootstrap                                                                 |
| Lambda 6 MB response payload limit                | Low      | Streaming responses are exempt; the dashboard is ~13 KB                                                                     |
| No production adapters yet (F3)                   | **High** | §17 — this is most of M10                                                                                                   |

---

## 17. What is intentionally NOT implemented

**Required before production traffic** (M10, in order):

1. **`AuditPort` → DynamoDB or S3.** The in-memory sink loses the compliance trail. _Blocker._
2. **`SecretsPort` → SSM.** Needed for `secret://` resolution in a deployed environment.
3. **`CachePort` → DynamoDB.** Needed for correctness across Lambda environments and for Cost
   Explorer spend control.
4. **`StoragePort` → S3.** Where the weekly report is written.
5. **A Lambda runtime entry** for `apps/web` — the same shape as `serve.mjs`, hosting the built
   fetch handler.
6. **A worker entry** that resolves one operation and exits.

**Deliberately deferred, not forgotten:**

|                                                    | Why                                                             |
| -------------------------------------------------- | --------------------------------------------------------------- |
| `apps/mcp-server` as a service                     | Needs an HTTP/SSE transport (F1) — new functionality, M8 frozen |
| AgentCore Runtime                                  | Needs a host application (F2)                                   |
| Cost Explorer behind MCP (option C)                | Depends on the above                                            |
| WAF, GuardDuty, Security Hub, Config               | §12 triggers                                                    |
| Multi-region, blue/green, canary                   | Single region, single environment per account is the honest MVP |
| `NotificationPort` (SES/SNS) for the weekly report | The report lands in S3; delivery is a product decision          |
| VPC, NAT, PrivateLink                              | §5                                                              |
| Provisioned concurrency                            | Only if measured latency demands it                             |
| CI/CD implementation                               | §14 is a design; M11                                            |
| Chat, new agents, new providers                    | Out of scope by standing instruction                            |

---

## 18. Recommended implementation order

| Step  | Deliverable                                             | Proves                                                             |
| ----- | ------------------------------------------------------- | ------------------------------------------------------------------ |
| **1** | `terraform/bootstrap` — state bucket, KMS, GitHub OIDC  | Remote state and CI identity exist before anything depends on them |
| **2** | AWS port adapters (§17 items 1–4) in `packages/aws`     | The application can run without an in-memory anything              |
| **3** | Lambda + worker runtime entries (§17 items 5–6)         | The built artefact runs on the target host                         |
| **4** | `modules/data`, `modules/config`, `modules/iam-runtime` | The stateful and identity foundation                               |
| **5** | `modules/web-service` → staging                         | Browser → CloudFront → Lambda → BFF → Cost Explorer, deployed      |
| **6** | `modules/scheduled-job` → staging                       | The weekly report runs on a schedule                               |
| **7** | `modules/observability` + alarms                        | The four alarms fire on real signals                               |
| **8** | Production environment                                  | Same modules, different account                                    |
| **9** | CI/CD (§14)                                             | Deployment stops being manual                                      |

Each step ends with `terraform plan` clean, the existing test suites green, and — from step 5 — the
E2E suite passing against the deployed URL.

---

## Acceptance trace

| Requirement                 | Section |
| --------------------------- | ------- |
| Deployment diagram          | §1      |
| Component → service mapping | §2      |
| IAM role matrix             | §4      |
| Network architecture        | §5      |
| Secrets architecture        | §6      |
| Observability architecture  | §7      |
| Weekly scheduler            | §8      |
| Environment strategy        | §9      |
| Terraform structure         | §10     |
| Cost analysis               | §11     |
| Security analysis           | §12     |
| Disaster recovery           | §13     |
| CI/CD plan                  | §14     |
| ADRs                        | §15     |
| Risks and trade-offs        | §16     |
| Implementation order        | §18     |
| Not implemented             | §17     |
