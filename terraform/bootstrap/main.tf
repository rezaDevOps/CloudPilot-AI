/**
 * Bootstrap — applied once per AWS account, by a human, before anything else.
 *
 * Creates the things every environment's remote state depends on, which is why
 * this configuration necessarily keeps *its own* state locally: the bucket that
 * would hold it does not exist until this runs.
 *
 * It is deliberately tiny. Everything that can live in an environment does.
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
      Environment = var.environment
      ManagedBy   = "terraform"
      Component   = "bootstrap"
    }
  }
}

variable "region" {
  description = "AWS region for the state bucket."
  type        = string
  default     = "us-east-1"
}

variable "environment" {
  description = "Environment this account hosts."
  type        = string

  validation {
    # `dev` is absent on purpose: development is offline and creates no AWS
    # infrastructure. See terraform/README.md.
    condition     = contains(["staging", "prod"], var.environment)
    error_message = "environment must be staging or prod; dev deploys no infrastructure."
  }
}

variable "github_repository" {
  description = "owner/repo permitted to assume the deployment roles via OIDC."
  type        = string
  default     = "cloudpilot-ai/cloudpilot"
}

# ── State ────────────────────────────────────────────────────────────────────

resource "aws_kms_key" "state" {
  description             = "CloudPilot Terraform state encryption (${var.environment})"
  deletion_window_in_days = 30
  enable_key_rotation     = true

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_kms_alias" "state" {
  name          = "alias/cloudpilot-${var.environment}-tfstate"
  target_key_id = aws_kms_key.state.key_id
}

resource "aws_s3_bucket" "state" {
  bucket = "cloudpilot-${var.environment}-tfstate-${data.aws_caller_identity.current.account_id}"

  # Losing this bucket loses the record of what exists. Nothing about a normal
  # workflow should be able to remove it.
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "state" {
  bucket = aws_s3_bucket.state.id

  rule {
    apply_server_side_encryption_by_default {
      kms_master_key_id = aws_kms_key.state.arn
      sse_algorithm     = "aws:kms"
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_public_access_block" "state" {
  bucket = aws_s3_bucket.state.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# Terraform 1.10+ locks through an S3 conditional write, so the DynamoDB lock
# table this would otherwise need — and its bill, and its failure mode — is gone.
# Nothing else is required here for locking to work.

data "aws_caller_identity" "current" {}

output "state_bucket" {
  description = "Bucket name for environment backend configuration."
  value       = aws_s3_bucket.state.id
}

output "state_kms_key_arn" {
  description = "KMS key protecting state."
  value       = aws_kms_key.state.arn
}
