variable "name" {
  description = "Role name suffix, e.g. web or worker."
  type        = string
}

variable "environment" {
  description = "staging or prod."
  type        = string
}

variable "capabilities" {
  description = <<-EOT
    What this role may do, by name.

    Declaring capabilities rather than policy statements is what keeps the web
    role and the worker role from drifting: a capability's policy is written
    once, here, and every consumer gets the same statements. Adding a permission
    to one role by editing a JSON blob in an environment is not possible.
  EOT
  type        = list(string)

  validation {
    condition = alltrue([
      for capability in var.capabilities : contains([
        "cost-explorer-read",
        "bedrock-invoke",
        "parameters-read",
        "cache-read-write",
        "reports-write",
        "audit-write",
      ], capability)
    ])
    error_message = "Unknown capability. Add it to modules/iam with its policy, never inline in an environment."
  }
}

variable "bedrock_model_arns" {
  description = "Exact model ARNs this role may invoke. Never a wildcard."
  type        = list(string)
  default     = []
}

variable "parameter_path_arn" {
  description = "ARN pattern for SSM parameters this role may read."
  type        = string
  default     = null
}

variable "parameter_kms_key_arn" {
  description = "CMK protecting SecureString parameters."
  type        = string
  default     = null
}

variable "cache_table_arn" {
  description = "DynamoDB cache table ARN."
  type        = string
  default     = null
}

variable "reports_bucket_arn" {
  description = "S3 reports bucket ARN."
  type        = string
  default     = null
}

variable "audit_log_group_arn" {
  description = "CloudWatch log group ARN receiving audit records."
  type        = string
  default     = null
}

variable "region" {
  description = "Region this role operates in; constrains otherwise-unscoped actions."
  type        = string
}
