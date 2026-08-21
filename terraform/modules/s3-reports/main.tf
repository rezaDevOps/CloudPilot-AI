/**
 * The reports bucket.
 *
 * Holds the one artefact the product persists: the Markdown the scheduled worker
 * generates. Everything else is re-derivable from Cost Explorer or is a cache.
 *
 * The browser never reads from here. Reports reach a user through the
 * application, which means this bucket needs no public access, no website
 * configuration and no CORS — and has none.
 */

variable "environment" {
  description = "staging or prod."
  type        = string
}

variable "retention_days" {
  description = "How long a generated report is kept before expiry."
  type        = number
  default     = 400
}

resource "aws_kms_key" "reports" {
  description             = "CloudPilot report encryption (${var.environment})"
  deletion_window_in_days = 30
  enable_key_rotation     = true

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_kms_alias" "reports" {
  name          = "alias/cloudpilot-${var.environment}-reports"
  target_key_id = aws_kms_key.reports.key_id
}

resource "aws_s3_bucket" "reports" {
  bucket = "cloudpilot-${var.environment}-reports-${data.aws_caller_identity.current.account_id}"

  lifecycle {
    prevent_destroy = true
  }

  tags = { Component = "reports" }
}

# Four separate resources rather than one, because that is how the provider
# models it and because each is independently assertable in a policy test.
resource "aws_s3_bucket_public_access_block" "reports" {
  bucket = aws_s3_bucket.reports.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "reports" {
  bucket = aws_s3_bucket.reports.id

  rule {
    apply_server_side_encryption_by_default {
      kms_master_key_id = aws_kms_key.reports.arn
      sse_algorithm     = "aws:kms"
    }
    # Reduces KMS request charges on a bucket written weekly and read rarely.
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_versioning" "reports" {
  bucket = aws_s3_bucket.reports.id

  # A report is generated once a week and never edited. Versioning exists for
  # the case that matters: an accidental overwrite by a re-run.
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "reports" {
  bucket = aws_s3_bucket.reports.id

  rule {
    id     = "expire-old-reports"
    status = "Enabled"

    filter {
      prefix = "reports/"
    }

    expiration {
      days = var.retention_days
    }

    # Without this, versioning quietly accumulates forever — the classic S3
    # bill nobody notices until it is large.
    noncurrent_version_expiration {
      noncurrent_days = 30
    }
  }
}

# Deny anything that is not TLS. The bucket policy is the only place this can be
# enforced for every principal, including future ones.
data "aws_iam_policy_document" "reports" {
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.reports.arn, "${aws_s3_bucket.reports.arn}/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "reports" {
  bucket = aws_s3_bucket.reports.id
  policy = data.aws_iam_policy_document.reports.json

  # The public access block must exist before a policy is attached, or the
  # policy can briefly be evaluated without it.
  depends_on = [aws_s3_bucket_public_access_block.reports]
}

data "aws_caller_identity" "current" {}

output "bucket_name" {
  description = "Bucket name, passed to the application as configuration."
  value       = aws_s3_bucket.reports.id
}

output "bucket_arn" {
  description = "For the write-only report policy."
  value       = aws_s3_bucket.reports.arn
}

output "kms_key_arn" {
  description = "CMK protecting reports."
  value       = aws_kms_key.reports.arn
}
