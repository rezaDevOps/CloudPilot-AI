variable "region" {
  description = "AWS region."
  type        = string
  default     = "us-east-1"
}

variable "bedrock_models" {
  description = <<-EOT
    Foundation models this environment may invoke, most-preferred first.

    Listed here so the Bedrock policy can name exact ARNs instead of a wildcard.
    The first entry becomes the `reasoning` alias.
  EOT
  type        = list(string)
  default     = ["anthropic.claude-sonnet-4"]

  validation {
    condition     = length(var.bedrock_models) > 0
    error_message = "At least one model is required; an empty list would produce a policy granting nothing."
  }
}

variable "web_artifact_path" {
  description = "Deployment package for the web function. Built by CI."
  type        = string
}

variable "worker_artifact_path" {
  description = "Deployment package for the worker function. Built by CI."
  type        = string
}

variable "schedule_enabled" {
  description = "Whether the weekly report actually runs here. Off in staging by default; each run bills Cost Explorer."
  type        = bool
  default     = false
}
