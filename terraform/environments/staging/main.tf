/**
 * Staging.
 *
 * A thin composition. Every decision lives in a module; this file says which
 * modules exist, what they are called and which capabilities each role holds.
 * Production is the same file with different variables — if the two ever need to
 * differ structurally, that belongs in a module rather than here.
 */

terraform {
  required_version = "~> 1.15.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = {
      Project     = "cloudpilot"
      Environment = local.environment
      ManagedBy   = "terraform"
    }
  }
}

locals {
  environment = "staging"

  # Exactly the models configuration binds to a ModelAlias. Naming them here is
  # what lets the Bedrock policy avoid a wildcard.
  bedrock_model_arns = [
    for model in var.bedrock_models :
    "arn:aws:bedrock:${var.region}::foundation-model/${model}"
  ]
}

# ── Data and configuration ───────────────────────────────────────────────────

module "cache" {
  source      = "../../modules/dynamodb-cache"
  environment = local.environment
}

module "reports" {
  source      = "../../modules/s3-reports"
  environment = local.environment
}

module "assets" {
  source             = "../../modules/s3-assets"
  environment        = local.environment
  bucket_policy_json = module.cdn.assets_bucket_policy_json
}

module "parameters" {
  source      = "../../modules/parameter-store"
  environment = local.environment
  region      = var.region
}

module "observability" {
  source      = "../../modules/observability"
  environment = local.environment

  function_names = [
    "cloudpilot-${local.environment}-web",
    "cloudpilot-${local.environment}-worker",
  ]

  # Shorter than production: staging logs are for debugging a deployment, not
  # for answering a question in six months.
  operational_retention_days = 14
  audit_retention_days       = 30
}

# ── Roles ────────────────────────────────────────────────────────────────────
# Capabilities, not policy statements. The web role cannot write a report and the
# worker role cannot be reached from the internet.

module "web_role" {
  source      = "../../modules/iam"
  name        = "web"
  environment = local.environment
  region      = var.region

  capabilities = [
    "cost-explorer-read",
    "bedrock-invoke",
    "parameters-read",
    "cache-read-write",
    "audit-write",
  ]

  bedrock_model_arns    = local.bedrock_model_arns
  parameter_path_arn    = module.parameters.path_arn
  parameter_kms_key_arn = module.parameters.kms_key_arn
  cache_table_arn       = module.cache.table_arn
  audit_log_group_arn   = module.observability.audit_log_group_arn
}

module "worker_role" {
  source      = "../../modules/iam"
  name        = "worker"
  environment = local.environment
  region      = var.region

  capabilities = [
    "cost-explorer-read",
    "bedrock-invoke",
    "parameters-read",
    "cache-read-write",
    "reports-write",
    "audit-write",
  ]

  bedrock_model_arns    = local.bedrock_model_arns
  parameter_path_arn    = module.parameters.path_arn
  parameter_kms_key_arn = module.parameters.kms_key_arn
  cache_table_arn       = module.cache.table_arn
  reports_bucket_arn    = module.reports.bucket_arn
  audit_log_group_arn   = module.observability.audit_log_group_arn
}

# ── Compute ──────────────────────────────────────────────────────────────────

module "web" {
  source      = "../../modules/lambda-function"
  name        = "web"
  environment = local.environment
  role_arn    = module.web_role.role_arn

  handler       = "lambda/web.handler"
  artifact_path = var.web_artifact_path

  enable_function_url = true
  timeout_seconds     = 30

  # Non-secret configuration only. It enters through `packages/config`, which
  # remains the single reader of the environment.
  environment_variables = {
    NODE_ENV                   = "production"
    CLOUDPILOT_LOG_LEVEL       = "info"
    CLOUDPILOT_SERVICE_NAME    = "cloudpilot-web"
    CLOUDPILOT_METRICS_ENABLED = "true"
    CLOUDPILOT_DATA_SOURCE     = "aws"
    CLOUDPILOT_CACHE_TABLE     = module.cache.table_name
    CLOUDPILOT_AUDIT_LOG_GROUP = module.observability.audit_log_group_name
    CLOUDPILOT_MODEL_REASONING = var.bedrock_models[0]
  }
}

module "worker" {
  source      = "../../modules/lambda-function"
  name        = "worker"
  environment = local.environment
  role_arn    = module.worker_role.role_arn

  handler       = "lambda/worker.handler"
  artifact_path = var.worker_artifact_path

  # A report generates a narrative through Bedrock; 30 seconds is not enough and
  # the interactive path's budget has nothing to do with this one.
  timeout_seconds = 300

  # A scheduled job has no reason to run more than once at a time, and a ceiling
  # is what stops a retry storm becoming a Cost Explorer bill.
  reserved_concurrency = 1

  environment_variables = {
    NODE_ENV                   = "production"
    CLOUDPILOT_LOG_LEVEL       = "info"
    CLOUDPILOT_SERVICE_NAME    = "cloudpilot-worker"
    CLOUDPILOT_METRICS_ENABLED = "true"
    CLOUDPILOT_DATA_SOURCE     = "aws"
    CLOUDPILOT_CACHE_TABLE     = module.cache.table_name
    CLOUDPILOT_REPORTS_BUCKET  = module.reports.bucket_name
    CLOUDPILOT_AUDIT_LOG_GROUP = module.observability.audit_log_group_name
    CLOUDPILOT_MODEL_REASONING = var.bedrock_models[0]
  }
}

module "schedule" {
  source              = "../../modules/scheduler"
  environment         = local.environment
  worker_function_arn = module.worker.function_arn

  # Off by default in staging: a weekly run against real Cost Explorer bills for
  # requests, and staging exists to prove the wiring rather than to report.
  enabled = var.schedule_enabled
}

module "cdn" {
  source      = "../../modules/cloudfront"
  environment = local.environment

  lambda_function_url_domain    = module.web.function_url_domain
  lambda_function_arn           = module.web.function_arn
  assets_bucket_regional_domain = module.assets.bucket_regional_domain_name
  assets_bucket_arn             = module.assets.bucket_arn
}
