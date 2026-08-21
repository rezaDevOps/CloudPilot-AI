/**
 * The weekly report schedule.
 *
 * EventBridge Scheduler rather than an EventBridge rule: one service for cron
 * and one-shot schedules, a flexible window that avoids a thundering herd, and
 * built-in retry with a dead-letter queue. At 52 invocations a year the $1.00
 * per million is not a consideration; the retry and the DLQ are.
 *
 * The schedule carries no input. `plugins/finops` already declares what the
 * weekly report is; a payload here would be a second place its shape is decided.
 */

variable "environment" { type = string }
variable "worker_function_arn" { type = string }

variable "schedule_expression" {
  description = "The plugin declares `0 8 ? * MON *`; this mirrors it."
  type        = string
  default     = "cron(0 8 ? * MON *)"
}

variable "enabled" {
  description = "Staging may leave it off to avoid billed Cost Explorer requests on a schedule."
  type        = bool
  default     = true
}

data "aws_iam_policy_document" "assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }

    # Without this a confused deputy in another account could induce the
    # scheduler service to assume this role.
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

resource "aws_iam_role" "scheduler" {
  name               = "cloudpilot-${var.environment}-scheduler"
  assume_role_policy = data.aws_iam_policy_document.assume.json
  description        = "Invokes the weekly report worker, and nothing else."
}

data "aws_iam_policy_document" "invoke" {
  statement {
    sid    = "InvokeWorkerOnly"
    effect = "Allow"
    # One action, one function ARN. The scheduler cannot invoke the web
    # function, cannot read anything, and cannot reach any other resource.
    actions   = ["lambda:InvokeFunction"]
    resources = [var.worker_function_arn]
  }
}

resource "aws_iam_role_policy" "invoke" {
  name   = "invoke-worker"
  role   = aws_iam_role.scheduler.id
  policy = data.aws_iam_policy_document.invoke.json
}

resource "aws_sqs_queue" "dead_letter" {
  name = "cloudpilot-${var.environment}-scheduler-dlq"

  # A weekly job that failed every retry must leave evidence. Fourteen days is
  # longer than any plausible time-to-notice for a weekly cadence.
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true

  tags = { Component = "scheduler" }
}

data "aws_iam_policy_document" "dlq" {
  statement {
    sid       = "SchedulerMaySend"
    effect    = "Allow"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.dead_letter.arn]

    principals {
      type        = "AWS"
      identifiers = [aws_iam_role.scheduler.arn]
    }
  }
}

resource "aws_sqs_queue_policy" "dead_letter" {
  queue_url = aws_sqs_queue.dead_letter.id
  policy    = data.aws_iam_policy_document.dlq.json
}

resource "aws_scheduler_schedule" "weekly_report" {
  name        = "cloudpilot-${var.environment}-weekly-report"
  description = "Generates the FinOps weekly cost report."
  state       = var.enabled ? "ENABLED" : "DISABLED"

  # UTC, matching the plugin's declaration. A schedule in a local zone silently
  # moves twice a year.
  schedule_expression          = var.schedule_expression
  schedule_expression_timezone = "UTC"

  flexible_time_window {
    mode                      = "FLEXIBLE"
    maximum_window_in_minutes = 15
  }

  target {
    arn      = var.worker_function_arn
    role_arn = aws_iam_role.scheduler.arn

    # No input. The plugin declares what the weekly report is.
    retry_policy {
      maximum_retry_attempts       = 3
      maximum_event_age_in_seconds = 3600
    }

    dead_letter_config {
      arn = aws_sqs_queue.dead_letter.arn
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "dead_letter" {
  alarm_name        = "cloudpilot-${var.environment}-scheduler-dlq"
  alarm_description = "A scheduled run exhausted its retries."

  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  statistic           = "Maximum"
  dimensions          = { QueueName = aws_sqs_queue.dead_letter.name }
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"
}

data "aws_caller_identity" "current" {}

output "schedule_name" {
  value = aws_scheduler_schedule.weekly_report.name
}

output "dead_letter_queue_url" {
  value = aws_sqs_queue.dead_letter.id
}
