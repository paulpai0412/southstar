import Schema from "typebox/schema";

/**
 * A self-contained JSON Schema used by an approved Library object or a frozen
 * task-result contract.  Schemas are intentionally kept as data: TypeBox is
 * the single validator for both schema documents and values.
 */
export type JsonSchema = Schema.XSchema;

export class JsonSchemaError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "JsonSchemaError";
  }
}

export function assertJsonSchema(value: unknown, path = "schema"): JsonSchema {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new JsonSchemaError(`${path} must be a JSON Schema object`);
  }
  const schema = value as Record<string, unknown>;
  if (schema.type !== "object") {
    throw new JsonSchemaError(`${path}.type must be object`);
  }
  rejectExternalReferences(schema, path);
  try {
    Schema.Compile(schema as Schema.XSchema);
  } catch (error) {
    throw new JsonSchemaError(`${path} is not a valid JSON Schema: ${errorMessage(error)}`, { cause: error });
  }
  return schema as Schema.XSchema;
}

export function assertJsonSchemaValue<T = unknown>(schema: JsonSchema, value: unknown, path = "value"): T {
  const compiled = Schema.Compile(schema);
  if (compiled.Check(value)) return value as T;
  const [, errors] = compiled.Errors(value);
  const detail = errors.map((item) => `${item.instancePath || "/"}: ${item.message}`).join("; ");
  throw new JsonSchemaError(`${path} does not satisfy schema${detail ? ` (${detail})` : ""}`);
}

export function requiredPropertyNames(schema: JsonSchema): string[] {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return [];
  const required = (schema as Record<string, unknown>).required;
  return Array.isArray(required)
    ? required.filter((value): value is string => typeof value === "string" && value.length > 0)
    : [];
}

function rejectExternalReferences(value: object, path: string): void {
  for (const [key, nested] of Object.entries(value)) {
    if (key === "$ref" || key === "$dynamicRef") {
      throw new JsonSchemaError(`${path}.${key} is not allowed; schemas must be self-contained`);
    }
    if (nested && typeof nested === "object") {
      if (Array.isArray(nested)) {
        nested.forEach((item, index) => {
          if (item && typeof item === "object") rejectExternalReferences(item, `${path}.${key}[${index}]`);
        });
      } else {
        rejectExternalReferences(nested, `${path}.${key}`);
      }
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
