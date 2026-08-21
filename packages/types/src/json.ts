/**
 * A value that is guaranteed to survive `JSON.stringify` / `JSON.parse`
 * unchanged.
 *
 * Used wherever data crosses a serialization boundary: domain event payloads,
 * MCP tool arguments, `UiContribution` props and audit-event attributes. Typing
 * these as `unknown` would push the problem to runtime; typing them as `object`
 * would silently admit `Date`, `Map`, `bigint` and class instances, all of
 * which serialize lossily or throw.
 */
export type JsonPrimitive = string | number | boolean | null;

export type JsonValue = JsonPrimitive | JsonArray | JsonObject;

export type JsonArray = readonly JsonValue[];

export interface JsonObject {
  readonly [key: string]: JsonValue | undefined;
}

/**
 * A JSON Schema document. Kept intentionally opaque: the platform generates
 * these from Zod schemas and passes them to MCP and OpenAPI without inspecting
 * their contents, so a precise structural type would add maintenance cost with
 * no safety benefit.
 */
export type JsonSchema = JsonObject;
