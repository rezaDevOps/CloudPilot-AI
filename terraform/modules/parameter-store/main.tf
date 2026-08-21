/**
 * Production configuration and secrets.
 *
 * Terraform manages parameter *names*, never values. A secret is seeded out of
 * band — by a human, once — and `ignore_changes` keeps a later apply from
 * overwriting it. That is what keeps secrets out of state, out of a plan diff
 * and out of this repository.
 *
 * The application reads these through `packages/config`: non-secret values
 * arrive as Lambda environment variables, and anything sensitive is referenced
 * as `secret://cloudpilot/{env}/{name}` and resolved by the SSM-backed
 * `SecretsPort`. No new `process.env` reader is introduced anywhere.
 */

variable "environment" {
  description = "staging or prod."
  type        = string
}

variable "region" {
  description = "AWS region."
  type        = string
}

variable "secret_names" {
  description = <<-EOT
    Secrets to create as empty SecureString placeholders.

    Referenced from configuration as `secret://cloudpilot/{env}/{name}`.
  EOT
  type        = list(string)
  default     = ["session-signing-key"]
}

resource "aws_kms_key" "parameters" {
  description             = "CloudPilot SecureString parameters (${var.environment})"
  deletion_window_in_days = 30
  enable_key_rotation     = true

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_kms_alias" "parameters" {
  name          = "alias/cloudpilot-${var.environment}-parameters"
  target_key_id = aws_kms_key.parameters.key_id
}

resource "aws_ssm_parameter" "secret" {
  for_each = toset(var.secret_names)

  name   = "/cloudpilot/${var.environment}/${each.value}"
  type   = "SecureString"
  key_id = aws_kms_key.parameters.key_id

  # A placeholder, replaced out of band. Standard-tier parameters are free,
  # which is why this is not Secrets Manager: nothing here needs rotation or
  # cross-account sharing yet.
  value = "PLACEHOLDER-REPLACE-OUT-OF-BAND"

  lifecycle {
    # The whole point. Terraform owns the parameter's existence and its
    # encryption; it must never own, print or overwrite the value.
    ignore_changes = [value]
  }
}

output "path_arn" {
  description = "ARN pattern covering this environment's parameters."
  value       = "arn:aws:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:parameter/cloudpilot/${var.environment}/*"
}

output "kms_key_arn" {
  description = "CMK protecting SecureString parameters."
  value       = aws_kms_key.parameters.arn
}

output "secret_references" {
  description = "The `secret://` references configuration should use."
  value       = { for name in var.secret_names : name => "secret://cloudpilot/${var.environment}/${name}" }
}

data "aws_caller_identity" "current" {}
