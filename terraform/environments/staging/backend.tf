terraform {
  backend "s3" {
    # Filled by `terraform init -backend-config=backend.hcl`, because the bucket
    # name contains the account id and a committed literal would be wrong in any
    # other account. `bootstrap` prints it as an output.
    key = "staging/terraform.tfstate"

    # Terraform 1.10+ locks through an S3 conditional write. No DynamoDB lock
    # table: one fewer resource, one fewer bill, one fewer failure mode.
    use_lockfile = true
    encrypt      = true
  }
}
