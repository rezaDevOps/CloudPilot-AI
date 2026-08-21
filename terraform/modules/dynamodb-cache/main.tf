/**
 * The shared operation cache.
 *
 * Exists for a cost reason before a performance one. Cost Explorer bills $0.01
 * per request; the FinOps dashboard deduplicates five widgets onto three
 * operations, and a 15-minute TTL turns a refresh loop from three billed calls
 * into none. An in-process cache cannot do that across Lambda execution
 * environments, so the cache has to be shared.
 *
 * On-demand billing: the access pattern is a handful of reads per page load and
 * nothing overnight. Provisioned capacity would bill for the idle hours this
 * product exists to complain about.
 */

variable "environment" {
  description = "staging or prod."
  type        = string
}

resource "aws_dynamodb_table" "cache" {
  name         = "cloudpilot-${var.environment}-cache"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "key"

  attribute {
    name = "key"
    type = "S"
  }

  # DynamoDB sweeps expired items asynchronously — documented as up to 48 hours —
  # so this reclaims storage but is *not* the freshness guarantee. `DynamoDbCache`
  # also enforces expiry on read, which is what makes an operation's declared TTL
  # mean what it says.
  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  server_side_encryption {
    enabled = true
  }

  # Deliberately absent: point-in-time recovery. The contents are a cache — every
  # entry is re-derivable, and losing them costs Cost Explorer requests rather
  # than data. Paying for continuous backups of a cache would be exactly the
  # waste this product is built to find.
  point_in_time_recovery {
    enabled = false
  }

  tags = {
    Component = "cache"
  }
}

output "table_name" {
  description = "Table name, passed to the application as configuration."
  value       = aws_dynamodb_table.cache.name
}

output "table_arn" {
  description = "Table ARN, for the least-privilege policy."
  value       = aws_dynamodb_table.cache.arn
}
