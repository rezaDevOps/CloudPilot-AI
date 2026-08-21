/**
 * The public edge.
 *
 * Two origins: S3 for fingerprinted assets, and the web Lambda for everything
 * else. The split is the whole reason CloudFront is here — assets are cached at
 * the edge forever and the application is never cached at all.
 *
 * **The caching decision is a security decision.** A dashboard is per-user,
 * per-tenant HTML; caching it would serve one tenant's spend to another, which
 * is the single worst failure this product could have. The default behaviour
 * therefore uses AWS's managed *CachingDisabled* policy, and the only cached
 * path is `/assets/*`, whose contents are content-addressed and identical for
 * everyone.
 */

variable "environment" { type = string }
variable "lambda_function_url_domain" { type = string }
variable "lambda_function_arn" { type = string }
variable "assets_bucket_regional_domain" { type = string }
variable "assets_bucket_arn" { type = string }

variable "price_class" {
  description = "PriceClass_100 covers North America and Europe. Edges elsewhere cost more than they are worth at MVP traffic."
  type        = string
  default     = "PriceClass_100"
}

locals {
  lambda_origin_id = "web-lambda"
  assets_origin_id = "assets"
}

# ── Origin access ────────────────────────────────────────────────────────────

resource "aws_cloudfront_origin_access_control" "lambda" {
  name        = "cloudpilot-${var.environment}-lambda-oac"
  description = "Signs origin requests so the function URL is not publicly callable."

  origin_access_control_origin_type = "lambda"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_origin_access_control" "assets" {
  name        = "cloudpilot-${var.environment}-assets-oac"
  description = "Reads the assets bucket without making it public."

  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# ── Response headers ─────────────────────────────────────────────────────────

/**
 * A safety net, not the source of truth.
 *
 * The application already sets its own CSP with a per-response nonce, HSTS,
 * frame-ancestors and the rest — verified in a real browser by
 * `apps/web/tests/e2e/csp.spec.ts`. `override = false` means CloudFront adds a
 * header only when the origin did not, so a static asset served straight from S3
 * still gets the basics while the application's own nonce is never replaced by a
 * static policy that would break hydration.
 */
resource "aws_cloudfront_response_headers_policy" "security" {
  name = "cloudpilot-${var.environment}-security"

  security_headers_config {
    content_type_options {
      override = false
    }

    frame_options {
      frame_option = "DENY"
      override     = false
    }

    referrer_policy {
      referrer_policy = "strict-origin-when-cross-origin"
      override        = false
    }

    strict_transport_security {
      access_control_max_age_sec = 31536000
      include_subdomains         = true
      override                   = false
    }
  }
}

# ── Distribution ─────────────────────────────────────────────────────────────

resource "aws_cloudfront_distribution" "this" {
  enabled         = true
  is_ipv6_enabled = true
  comment         = "CloudPilot ${var.environment}"
  price_class     = var.price_class

  origin {
    origin_id                = local.lambda_origin_id
    domain_name              = var.lambda_function_url_domain
    origin_access_control_id = aws_cloudfront_origin_access_control.lambda.id

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  origin {
    origin_id                = local.assets_origin_id
    domain_name              = var.assets_bucket_regional_domain
    origin_access_control_id = aws_cloudfront_origin_access_control.assets.id
  }

  # ── The application. Never cached. ─────────────────────────────────────────
  default_cache_behavior {
    target_origin_id       = local.lambda_origin_id
    viewer_protocol_policy = "redirect-to-https"
    compress               = true

    allowed_methods = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods  = ["GET", "HEAD"]

    # Managed-CachingDisabled. Personalised HTML and tenant-scoped API responses
    # must never be shared between viewers; the application's own DynamoDB cache
    # is where reuse belongs, because it is keyed by tenant.
    cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"

    # Managed-AllViewerExceptHostHeader. Forwards cookies, headers and the query
    # string so authentication, the correlation id and operation input reach the
    # application intact — while leaving Host as the origin's, which a Lambda
    # function URL requires.
    origin_request_policy_id = "b689b0a8-53d0-40ab-baf2-68738e2966ac"

    response_headers_policy_id = aws_cloudfront_response_headers_policy.security.id
  }

  # ── Fingerprinted assets. Cached hard. ─────────────────────────────────────
  ordered_cache_behavior {
    path_pattern           = "/assets/*"
    target_origin_id       = local.assets_origin_id
    viewer_protocol_policy = "redirect-to-https"
    compress               = true

    allowed_methods = ["GET", "HEAD"]
    cached_methods  = ["GET", "HEAD"]

    # Managed-CachingOptimized. Safe precisely because Vite fingerprints these:
    # a changed file is a changed URL, so nothing can be stale.
    cache_policy_id = "658327ea-f89d-4fab-a63d-7e88639e58f6"

    response_headers_policy_id = aws_cloudfront_response_headers_policy.security.id
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    # The default CloudFront certificate. A custom domain adds an ACM
    # certificate in us-east-1 and an alias; neither changes the topology, and
    # neither is needed to prove it.
    cloudfront_default_certificate = true
    minimum_protocol_version       = "TLSv1.2_2021"
  }

  tags = { Component = "cdn" }
}

# ── Origin permissions ───────────────────────────────────────────────────────

# The function URL is IAM-authenticated; this is what lets exactly this
# distribution call it, and nothing else.
resource "aws_lambda_permission" "cloudfront" {
  statement_id           = "AllowCloudFrontInvoke"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = var.lambda_function_arn
  principal              = "cloudfront.amazonaws.com"
  source_arn             = aws_cloudfront_distribution.this.arn
  function_url_auth_type = "AWS_IAM"
}

data "aws_iam_policy_document" "assets" {
  statement {
    sid       = "CloudFrontReadOnly"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["${var.assets_bucket_arn}/*"]

    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }

    # Scoped to this distribution: the bucket stays private, and no other
    # distribution — in this account or another — can read it.
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.this.arn]
    }
  }
}

output "assets_bucket_policy_json" {
  description = "Applied by the caller, which owns the bucket."
  value       = data.aws_iam_policy_document.assets.json
}

output "domain_name" {
  value = aws_cloudfront_distribution.this.domain_name
}

output "distribution_arn" {
  value = aws_cloudfront_distribution.this.arn
}
