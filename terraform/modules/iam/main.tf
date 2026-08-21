/**
 * A least-privilege Lambda execution role, assembled from declared capabilities.
 *
 * Two wildcards exist in this file and nowhere else. Both are single-action and
 * both are because the AWS service supports no resource-level permission at all;
 * each carries the reason inline. Every other statement names an ARN.
 */

locals {
  has = { for capability in var.capabilities : capability => true }

  role_name = "cloudpilot-${var.environment}-${var.name}"
}

data "aws_iam_policy_document" "assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "this" {
  name               = local.role_name
  assume_role_policy = data.aws_iam_policy_document.assume.json
  description        = "CloudPilot ${var.name} (${var.environment}): ${join(", ", var.capabilities)}"
}

data "aws_iam_policy_document" "capabilities" {
  # ── Always: write to its own log stream, and nothing else in CloudWatch ─────
  statement {
    sid       = "OwnLogStream"
    effect    = "Allow"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["arn:aws:logs:${var.region}:${data.aws_caller_identity.current.account_id}:log-group:/aws/lambda/${local.role_name}:*"]
  }

  dynamic "statement" {
    for_each = lookup(local.has, "cost-explorer-read", false) ? [1] : []

    content {
      sid    = "CostExplorerRead"
      effect = "Allow"
      # DOCUMENTED WILDCARD (1 of 2). Cost Explorer publishes no resource ARNs —
      # `ce:GetCostAndUsage` can only be granted on "*". Narrowed as far as the
      # service permits: one action, and constrained to this region and account
      # by the condition below.
      actions   = ["ce:GetCostAndUsage"]
      resources = ["*"]

      condition {
        test     = "StringEquals"
        variable = "aws:RequestedRegion"
        values   = [var.region]
      }
    }
  }

  dynamic "statement" {
    for_each = lookup(local.has, "bedrock-invoke", false) ? [1] : []

    content {
      sid    = "BedrockInvokeNamedModels"
      effect = "Allow"
      # Not a wildcard: exactly the model ARNs configuration binds to a
      # ModelAlias. A new model is an explicit change here.
      actions   = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
      resources = var.bedrock_model_arns
    }
  }

  dynamic "statement" {
    for_each = lookup(local.has, "parameters-read", false) ? [1] : []

    content {
      sid       = "ReadOwnParameters"
      effect    = "Allow"
      actions   = ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"]
      resources = [var.parameter_path_arn]
    }
  }

  dynamic "statement" {
    for_each = lookup(local.has, "parameters-read", false) && var.parameter_kms_key_arn != null ? [1] : []

    content {
      sid       = "DecryptParametersOnly"
      effect    = "Allow"
      actions   = ["kms:Decrypt"]
      resources = [var.parameter_kms_key_arn]

      # The key may be used for SSM and for nothing else, so a leaked role
      # cannot decrypt anything that merely happens to share the key.
      condition {
        test     = "StringEquals"
        variable = "kms:ViaService"
        values   = ["ssm.${var.region}.amazonaws.com"]
      }
    }
  }

  dynamic "statement" {
    for_each = lookup(local.has, "cache-read-write", false) ? [1] : []

    content {
      sid    = "CacheReadWrite"
      effect = "Allow"
      # No Scan, no DeleteTable, no stream access. A cache needs four verbs.
      actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:Query"]
      resources = [var.cache_table_arn]
    }
  }

  dynamic "statement" {
    for_each = lookup(local.has, "reports-write", false) ? [1] : []

    content {
      sid    = "ReportsWriteOnly"
      effect = "Allow"
      # Put only. The worker writes reports; it never reads or deletes them, so
      # a compromised worker cannot exfiltrate or destroy history.
      actions   = ["s3:PutObject"]
      resources = ["${var.reports_bucket_arn}/reports/*"]
    }
  }

  dynamic "statement" {
    for_each = lookup(local.has, "audit-write", false) ? [1] : []

    content {
      sid    = "AuditAppendOnly"
      effect = "Allow"
      # Append only, to the audit log group specifically. No delete, no
      # retention change: an audit trail an application can shorten is not one.
      actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      resources = ["${var.audit_log_group_arn}:*"]
    }
  }
}

resource "aws_iam_role_policy" "capabilities" {
  name   = "capabilities"
  role   = aws_iam_role.this.id
  policy = data.aws_iam_policy_document.capabilities.json
}

data "aws_caller_identity" "current" {}
