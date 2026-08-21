/**
 * Shared version constraints.
 *
 * Symlinked — not copied — into every environment, so a version can never drift
 * between staging and production. A provider that floats is a deployment that
 * differs between machines and between Mondays.
 */

terraform {
  # 1.10 introduced S3 native state locking, which removes the DynamoDB lock
  # table this project would otherwise pay for and have to reason about.
  required_version = "~> 1.15.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}
