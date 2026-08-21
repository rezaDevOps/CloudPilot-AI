output "site_url" {
  description = "Where the dashboard is served. Consumed by the smoke test."
  value       = "https://${module.cdn.domain_name}"
}

output "assets_bucket" {
  description = "Where CI uploads the client bundle."
  value       = module.assets.bucket_name
}

output "web_function_name" {
  value = module.web.function_name
}

output "worker_function_name" {
  value = module.worker.function_name
}

output "audit_log_group" {
  description = "Where the durable audit trail lands."
  value       = module.observability.audit_log_group_name
}

output "secret_references" {
  description = "The `secret://` references configuration should use for this environment."
  value       = module.parameters.secret_references
}
