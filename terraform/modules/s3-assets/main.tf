/**
 * The client bundle.
 *
 * Private. CloudFront reads it through an origin access control, so the bucket
 * needs no public access, no website configuration and no CORS — and has none.
 * Contents are fingerprinted by Vite and rebuilt by CI, which is why this is the
 * one bucket with no versioning and no `prevent_destroy`: everything in it is
 * reproducible from a commit.
 */

variable "environment" { type = string }

variable "bucket_policy_json" {
  description = "Produced by the CloudFront module, which knows its own distribution ARN."
  type        = string
  default     = null
}

resource "aws_s3_bucket" "assets" {
  bucket = "cloudpilot-${var.environment}-assets-${data.aws_caller_identity.current.account_id}"

  tags = { Component = "assets" }
}

resource "aws_s3_bucket_public_access_block" "assets" {
  bucket = aws_s3_bucket.assets.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "assets" {
  bucket = aws_s3_bucket.assets.id

  rule {
    apply_server_side_encryption_by_default {
      # SSE-S3 rather than KMS: these are public-by-intent JavaScript files
      # served through CloudFront, and a KMS request per object fetch would be
      # a recurring charge for encrypting something the browser then displays.
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_policy" "assets" {
  count = var.bucket_policy_json == null ? 0 : 1

  bucket = aws_s3_bucket.assets.id
  policy = var.bucket_policy_json

  depends_on = [aws_s3_bucket_public_access_block.assets]
}

data "aws_caller_identity" "current" {}

output "bucket_name" {
  value = aws_s3_bucket.assets.id
}

output "bucket_arn" {
  value = aws_s3_bucket.assets.arn
}

output "bucket_regional_domain_name" {
  value = aws_s3_bucket.assets.bucket_regional_domain_name
}
