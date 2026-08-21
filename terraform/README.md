# CloudPilot AI — Infrastructure

> Approved in [`../docs/architecture/deployment.md`](../docs/architecture/deployment.md).

```
CloudFront ──▶ Lambda Function URL ──▶ apps/web BFF ──▶ FinOps plugin ──▶ Cost Explorer / Bedrock
EventBridge Scheduler ──▶ Worker Lambda ──▶ weekly report ──▶ S3
```

No VPC, no NAT Gateway, no ALB, no API Gateway. Every dependency is a regional AWS endpoint reached
over the AWS backbone with SigV4; a VPC would add cost and latency and could not make Cost Explorer
private, because it has no PrivateLink endpoint.

## Environments

| Environment | Infrastructure | Why                                                                                                                                                                                                   |
| ----------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dev`       | **none**       | Development runs offline: `pnpm dev:web` needs no AWS account, no network, no Bedrock and no auth vendor. A deployed dev environment would be a slower, costlier copy of something that already works |
| `staging`   | full stack     | Same modules as production, its own account                                                                                                                                                           |
| `prod`      | full stack     | Same modules, own account, stricter retention and alarms                                                                                                                                              |

There is deliberately no `environments/dev/`. Its absence is the design, and a test asserts it.

## Layout

```
terraform/
├── bootstrap/       state bucket + KMS + GitHub OIDC. Applied once, by a human
├── modules/         reusable, environment-agnostic
├── environments/    staging · prod — thin compositions of modules
└── versions.tf      the single source of version pins
```

## Usage

```bash
cd terraform/environments/staging
terraform init
terraform plan
terraform apply     # requires the staging account's credentials
```

`terraform/bootstrap` must be applied first, once per account: it creates the state bucket the
environments store their state in, so it necessarily keeps its state locally.

## Safety

- State: S3, versioned, SSE-KMS, public access blocked, **native S3 locking** (`use_lockfile`)
- Secrets: Terraform manages parameter _names_; values are seeded out of band and never appear in
  state, in a plan, or in this repository
- `prevent_destroy` on the state bucket, the reports bucket and the KMS keys
