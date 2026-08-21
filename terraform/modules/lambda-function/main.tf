/**
 * A CloudPilot Lambda function.
 *
 * One module for both the web application and the worker: they are the same
 * artefact with different handlers, roles and environments, and two modules
 * would be two places for a runtime or an architecture to drift.
 *
 * ARM64 deliberately — cheaper per GB-second than x86 and, for this workload, no
 * slower. Node 22 matches the runtime the repository pins everywhere else.
 */

variable "name" { type = string }
variable "environment" { type = string }
variable "role_arn" { type = string }
variable "handler" { type = string }

variable "artifact_path" {
  description = "Path to the deployment package. Built by CI, never by Terraform."
  type        = string
}

variable "memory_mb" {
  description = <<-EOT
    Memory, which on Lambda also buys CPU.

    1024 MB is not generosity: SSR is CPU-bound, and a larger size finishes
    sooner often enough that the GB-second cost is roughly a wash while p99
    improves.
  EOT
  type        = number
  default     = 1024
}

variable "timeout_seconds" {
  type    = number
  default = 30
}

variable "environment_variables" {
  description = "Non-secret configuration. Secrets arrive as `secret://` references resolved through SSM."
  type        = map(string)
  default     = {}
}

variable "enable_function_url" {
  description = "Web functions expose one; the worker does not."
  type        = bool
  default     = false
}

variable "reserved_concurrency" {
  description = "-1 leaves the function unreserved. A ceiling caps a runaway bill."
  type        = number
  default     = -1
}

resource "aws_lambda_function" "this" {
  function_name = "cloudpilot-${var.environment}-${var.name}"
  role          = var.role_arn
  handler       = var.handler
  runtime       = "nodejs22.x"
  architectures = ["arm64"]

  filename         = var.artifact_path
  source_code_hash = filebase64sha256(var.artifact_path)

  memory_size = var.memory_mb
  timeout     = var.timeout_seconds

  reserved_concurrent_executions = var.reserved_concurrency

  environment {
    variables = var.environment_variables
  }

  # Deliberately absent: `vpc_config`. Every dependency is a regional AWS
  # endpoint reached over the AWS backbone with SigV4. A VPC would add ENI
  # cold-start latency and force a NAT Gateway, which still could not make Cost
  # Explorer private — it publishes no PrivateLink endpoint.

  tracing_config {
    mode = "Active"
  }

  tags = { Component = var.name }
}

resource "aws_lambda_function_url" "this" {
  count = var.enable_function_url ? 1 : 0

  function_name = aws_lambda_function.this.function_name

  # IAM, never public. CloudFront signs its origin requests, so a direct call to
  # the function URL without a signature is rejected and the origin is not a
  # second front door.
  authorization_type = "AWS_IAM"

  # SSR arrives progressively rather than buffering the whole document, and the
  # 6 MB buffered-payload limit does not apply.
  invoke_mode = "RESPONSE_STREAM"
}

output "function_name" {
  value = aws_lambda_function.this.function_name
}

output "function_arn" {
  value = aws_lambda_function.this.arn
}

output "function_url_domain" {
  description = "Host portion of the function URL, for the CloudFront origin."
  value = var.enable_function_url ? replace(
    replace(aws_lambda_function_url.this[0].function_url, "https://", ""),
    "/",
    "",
  ) : null
}
