/**
 * Log groups, retention and alarms.
 *
 * The application already emits structured JSON to stderr and EMF documents that
 * CloudWatch extracts into metrics. Nothing here invents a second telemetry
 * pipeline; it creates the destinations and decides how long things are kept.
 *
 * Retention is set explicitly because the CloudWatch default is *never expire*,
 * which for a FinOps product is both an embarrassment and a slowly compounding
 * bill.
 */

variable "environment" {
  description = "staging or prod."
  type        = string
}

variable "function_names" {
  description = "Lambda functions whose log groups this module owns."
  type        = list(string)
}

variable "operational_retention_days" {
  description = "Application log retention. A cost decision."
  type        = number
  default     = 30
}

variable "audit_retention_days" {
  description = <<-EOT
    Audit log retention. A *compliance* decision, deliberately a separate knob
    from operational retention so shortening one cannot quietly shorten the other.
  EOT
  type        = number
  default     = 365
}

variable "alarm_topic_arn" {
  description = "SNS topic for alarm notifications. Null disables alarm actions."
  type        = string
  default     = null
}

variable "cost_explorer_daily_request_budget" {
  description = <<-EOT
    Daily Cost Explorer request count that should never be exceeded.

    Cost Explorer bills $0.01 per request, so a caching regression is a billing
    incident rather than a latency one. This alarm is the tripwire.
  EOT
  type        = number
  default     = 500
}

locals {
  metric_namespace = "CloudPilot"
  alarm_actions    = var.alarm_topic_arn == null ? [] : [var.alarm_topic_arn]
}

# ── Log groups ───────────────────────────────────────────────────────────────

resource "aws_cloudwatch_log_group" "function" {
  for_each = toset(var.function_names)

  name              = "/aws/lambda/${each.value}"
  retention_in_days = var.operational_retention_days

  tags = { Component = "logs" }
}

resource "aws_cloudwatch_log_group" "audit" {
  name              = "/cloudpilot/${var.environment}/audit"
  retention_in_days = var.audit_retention_days

  # An audit trail an accidental apply can delete is not an audit trail.
  lifecycle {
    prevent_destroy = true
  }

  tags = { Component = "audit" }
}

# ── Alarms ───────────────────────────────────────────────────────────────────
# Four, all actionable. An alarm nobody acts on trains people to ignore alarms.

resource "aws_cloudwatch_metric_alarm" "weekly_report_missed" {
  alarm_name        = "cloudpilot-${var.environment}-weekly-report-missed"
  alarm_description = "The product's one scheduled promise did not run in 8 days."

  namespace   = local.metric_namespace
  metric_name = "operation.succeeded"
  statistic   = "Sum"

  dimensions = {
    operation = "finops.reports.weekly.get"
    transport = "rest"
  }

  # Eight days, not seven: a weekly job plus its retry window.
  period              = 691200
  evaluation_periods  = 1
  comparison_operator = "LessThanThreshold"
  threshold           = 1

  # Absent data means it did not run, which is precisely the failure.
  treat_missing_data = "breaching"

  alarm_actions = local.alarm_actions
  ok_actions    = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "operation_failures" {
  alarm_name        = "cloudpilot-${var.environment}-operation-failures"
  alarm_description = "Operations are failing — the user-visible symptom."

  namespace           = local.metric_namespace
  metric_name         = "operation.failed"
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 10

  # No failures reported is the healthy state, not a missing signal.
  treat_missing_data = "notBreaching"

  alarm_actions = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "cost_explorer_budget" {
  alarm_name        = "cloudpilot-${var.environment}-cost-explorer-requests"
  alarm_description = "Cost Explorer request volume suggests a caching regression."

  namespace           = local.metric_namespace
  metric_name         = "aws.request"
  statistic           = "Sum"
  dimensions          = { service = "cost-explorer" }
  period              = 86400
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = var.cost_explorer_daily_request_budget
  treat_missing_data  = "notBreaching"

  alarm_actions = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "lambda_errors" {
  for_each = toset(var.function_names)

  alarm_name        = "cloudpilot-${var.environment}-${each.value}-errors"
  alarm_description = "Unhandled Lambda errors — anything the pipeline did not catch."

  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  statistic           = "Sum"
  dimensions          = { FunctionName = each.value }
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"

  alarm_actions = local.alarm_actions
}

output "audit_log_group_name" {
  description = "Log group the AuditPort adapter writes to."
  value       = aws_cloudwatch_log_group.audit.name
}

output "audit_log_group_arn" {
  description = "For the append-only audit policy."
  value       = aws_cloudwatch_log_group.audit.arn
}
