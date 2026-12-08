// Schema assets are resolved from this module's own URL, never from the
// caller's cwd or an installed package. A source checkout and a
// `deno compile --include schema` artifact therefore read the same relative
// `schema/<name>.v1.json` path.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";

export const SCHEMA_NAMES = ["config", "hook", "lock", "receipt", "vault"] as const;
export type SchemaName = (typeof SCHEMA_NAMES)[number];
export type SchemaError = { pointer: string; message: string };
export type SchemaParityResult = {
  ok: boolean;
  embedded: Record<string, string>;
  onDisk: Record<string, string>;
  issues: string[];
};
type Schema = Record<string, unknown>;

const METADATA = new Set([
  "$schema",
  "$id",
  "$defs",
  "$comment",
  "title",
  "description",
  "default",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
  "format",
]);
const KEYWORDS = new Set([
  "$ref",
  "type",
  "const",
  "enum",
  "oneOf",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "minItems",
  "minLength",
  "pattern",
  "minimum",
  "maximum",
  "x-superman-argv",
]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "cmd", "cmd.exe"]);

export function schemaUrl(name: SchemaName): URL {
  return new URL(`../schema/${name}.v1.json`, import.meta.url);
}

function readSchemaBytes(name: SchemaName): Buffer {
  return readFileSync(schemaUrl(name));
}

export function readSchema(name: SchemaName): Schema {
  return JSON.parse(readSchemaBytes(name).toString("utf8")) as Schema;
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function embeddedSchemaDigests(): Record<string, string> {
  const digests: Record<string, string> = {};
  for (const name of SCHEMA_NAMES) {
    digests[`schema/${name}.v1.json`] = sha256Hex(readSchemaBytes(name));
  }
  return digests;
}

function readDiskSchemaDigest(releaseRoot: string, rel: string): { digest?: string; issue?: string } {
  const full = join(releaseRoot, rel);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { issue: `on-disk schema is missing: ${rel}` };
    throw error;
  }
  if (stat.isSymbolicLink()) return { issue: `on-disk schema must not be a symlink: ${rel}` };
  if (!stat.isFile()) return { issue: `on-disk schema is not a regular file: ${rel}` };
  return { digest: sha256Hex(readFileSync(full)) };
}

export function verifyEmbeddedSchemaParity(
  releaseRoot: string,
  expectedEmbedded: Record<string, string> = embeddedSchemaDigests(),
): SchemaParityResult {
  const root = resolvePath(releaseRoot);
  const embedded: Record<string, string> = {};
  const onDisk: Record<string, string> = {};
  const issues: string[] = [];
  for (const name of SCHEMA_NAMES) {
    const rel = `schema/${name}.v1.json`;
    const expected = Object.hasOwn(expectedEmbedded, rel) ? expectedEmbedded[rel] : undefined;
    if (!expected) {
      issues.push(`embedded schema digest is missing: ${rel}`);
      continue;
    }
    embedded[rel] = expected;
    const disk = readDiskSchemaDigest(root, rel);
    if (disk.issue) {
      issues.push(disk.issue);
      continue;
    }
    const observed = disk.digest as string;
    onDisk[rel] = observed;
    if (observed !== expected) {
      issues.push(`embedded schema mismatch for ${rel}: embedded ${expected} !== on-disk ${observed}`);
    }
  }
  return { ok: issues.length === 0, embedded, onDisk, issues };
}

function escapePointer(value: string): string {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

function child(pointer: string, key: string | number): string {
  return `${pointer}/${escapePointer(String(key))}`;
}

function equal(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function matchesType(value: unknown, type: unknown): boolean {
  if (Array.isArray(type)) return type.some((entry) => matchesType(value, entry));
  switch (type) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    default:
      return false;
  }
}

function typeLabel(type: unknown): string {
  return Array.isArray(type) ? type.map(String).join(", ") : String(type);
}

function resolve(reference: unknown, root: Schema): Schema {
  if (typeof reference !== "string" || !reference.startsWith("#/$defs/")) {
    throw new Error(`unsupported schema reference: ${String(reference)}`);
  }
  const segments = reference
    .slice("#/".length)
    .split("/")
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
  let current: unknown = root;
  for (const segment of segments) {
    if (typeof current !== "object" || current === null || !Object.hasOwn(current, segment)) {
      throw new Error(`unresolved schema reference: ${reference}`);
    }
    current = (current as Record<string, unknown>)[segment];
  }
  if (typeof current !== "object" || current === null) throw new Error(`invalid schema reference: ${reference}`);
  return current as Schema;
}

function argvErrors(value: unknown, pointer: string): SchemaError[] {
  if (typeof value === "string") {
    return [{ pointer, message: "expected an argv array, not a shell string" }];
  }
  if (!Array.isArray(value)) return [{ pointer, message: "expected an argv array" }];
  if (!value.length) return [{ pointer, message: "expected a non-empty argv array" }];
  if (!value.every((entry) => typeof entry === "string")) {
    return [{ pointer, message: "expected argv items to be strings" }];
  }
  const shell = value.some((entry) => {
    const executable = String(entry).split(/[\\/]/u).at(-1)?.toLowerCase() ?? "";
    return SHELLS.has(executable);
  });
  if (shell) {
    return [{ pointer, message: "shell interpreter is not allowed; pass an argv array without a shell" }];
  }
  return [];
}

function assertKeywords(schema: Schema): void {
  for (const key of Object.keys(schema)) {
    if (!KEYWORDS.has(key) && !METADATA.has(key)) throw new Error(`unsupported schema keyword: ${key}`);
  }
}

function scalarErrors(value: unknown, schema: Schema, pointer: string): SchemaError[] {
  if (Object.hasOwn(schema, "const") && !equal(value, schema.const)) {
    return [{ pointer, message: `expected ${JSON.stringify(schema.const)}` }];
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => equal(value, entry))) {
    return [{ pointer, message: `expected one of ${schema.enum.map((entry) => JSON.stringify(entry)).join(", ")}` }];
  }
  if (schema.type !== undefined && !matchesType(value, schema.type)) {
    return [{ pointer, message: `expected ${typeLabel(schema.type)}` }];
  }
  return [];
}

function stringErrors(value: unknown, schema: Schema, pointer: string): SchemaError[] {
  if (typeof value !== "string") return [];
  const errors: SchemaError[] = [];
  if (typeof schema.minLength === "number" && value.length < schema.minLength) {
    errors.push({ pointer, message: `expected at least ${schema.minLength} characters` });
  }
  if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) {
    errors.push({ pointer, message: `does not match ${schema.pattern}` });
  }
  return errors;
}

function numberErrors(value: unknown, schema: Schema, pointer: string): SchemaError[] {
  if (typeof value !== "number") return [];
  const errors: SchemaError[] = [];
  if (typeof schema.minimum === "number" && value < schema.minimum) {
    errors.push({ pointer, message: `expected at least ${schema.minimum}` });
  }
  if (typeof schema.maximum === "number" && value > schema.maximum) {
    errors.push({ pointer, message: `expected at most ${schema.maximum}` });
  }
  return errors;
}

function arrayErrors(value: unknown, schema: Schema, root: Schema, pointer: string): SchemaError[] {
  if (!Array.isArray(value)) return [];
  const errors: SchemaError[] = [];
  if (typeof schema.minItems === "number" && value.length < schema.minItems) {
    errors.push({ pointer, message: `expected at least ${schema.minItems} items` });
  }
  if (schema.items !== undefined) {
    value.forEach((entry, index) => {
      errors.push(...validate(entry, schema.items as Schema, root, child(pointer, index)));
    });
  }
  return errors;
}

function objectErrors(value: unknown, schema: Schema, root: Schema, pointer: string): SchemaError[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
  const object = value as Record<string, unknown>;
  const properties = (schema.properties ?? {}) as Record<string, Schema>;
  const required = Array.isArray(schema.required) ? schema.required : [];
  const errors: SchemaError[] = [];
  for (const key of required) {
    if (!Object.hasOwn(object, key)) errors.push({ pointer: child(pointer, key), message: "required" });
  }
  for (const [key, entry] of Object.entries(object)) {
    if (Object.hasOwn(properties, key)) {
      errors.push(...validate(entry, properties[key], root, child(pointer, key)));
    } else if (schema.additionalProperties === false) {
      errors.push({ pointer: child(pointer, key), message: "unknown key" });
    } else if (typeof schema.additionalProperties === "object" && schema.additionalProperties !== null) {
      errors.push(...validate(entry, schema.additionalProperties as Schema, root, child(pointer, key)));
    }
  }
  return errors;
}

function oneOfErrors(value: unknown, schema: Schema, root: Schema, pointer: string): SchemaError[] {
  if (!Array.isArray(schema.oneOf)) return [];
  const branches = schema.oneOf.map((branch) => validate(value, branch as Schema, root, pointer));
  const matching = branches.filter((errors) => errors.length === 0);
  if (matching.length === 1) return [];
  if (matching.length > 1) return [{ pointer, message: "matches more than one declared shape" }];
  return branches.reduce((best, errors) => (errors.length < best.length ? errors : best));
}

function validate(value: unknown, schema: Schema, root: Schema, pointer: string): SchemaError[] {
  assertKeywords(schema);
  if (schema.$ref !== undefined) return validate(value, resolve(schema.$ref, root), root, pointer);
  if (schema["x-superman-argv"] === true) {
    const errors = argvErrors(value, pointer);
    if (errors.length) return errors;
  }
  if (schema.oneOf !== undefined) return oneOfErrors(value, schema, root, pointer);
  const scalar = scalarErrors(value, schema, pointer);
  if (scalar.length) return scalar;
  return [
    ...stringErrors(value, schema, pointer),
    ...numberErrors(value, schema, pointer),
    ...arrayErrors(value, schema, root, pointer),
    ...objectErrors(value, schema, root, pointer),
  ];
}

export function validateSchema(value: unknown, schema: Schema, root: Schema = schema): SchemaError[] {
  return validate(value, schema, root, "").sort((left, right) => {
    if (left.pointer !== right.pointer) return left.pointer < right.pointer ? -1 : 1;
    return left.message < right.message ? -1 : left.message > right.message ? 1 : 0;
  });
}
