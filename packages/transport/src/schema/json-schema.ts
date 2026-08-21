import type { JsonSchema } from '@cloudpilot/types';
import type { ZodType } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

/**
 * Derives a JSON Schema from a Zod schema.
 *
 * Zod is the single source of truth for an operation's shape; every transport
 * derives its surface from it rather than restating it. That is what keeps the
 * MCP tool schema, the REST contract and the CLI's `--help` from drifting apart
 * as an operation evolves.
 *
 * Two settings matter, and both exist for the same reason — an MCP client hands
 * a tool's schema straight to a model, which has no resolver:
 *
 * - `$refStrategy: 'none'` inlines repeated sub-schemas instead of emitting
 *   internal `$ref` pointers.
 * - No `name` is passed. Naming the schema wraps the whole document in
 *   `{ $ref: '#/definitions/<name>', definitions: { … } }`, reintroducing at
 *   the top level exactly the indirection `$refStrategy` was set to avoid. A
 *   model shown that envelope sees a schema with no properties and produces
 *   worse tool calls.
 */
export function toJsonSchema(schema: ZodType<unknown>): JsonSchema {
  return zodToJsonSchema(schema, { $refStrategy: 'none' }) as JsonSchema;
}
