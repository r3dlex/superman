import { expect, test } from "vitest";
import { validateSchema } from "../src/schema.ts";

const messages = (value: unknown, schema: Record<string, unknown>): string[] =>
  (validateSchema(value, schema) as { message: string }[]).map((entry) => entry.message);

test("type arrays and type labels", () => {
  expect(messages("x", { type: ["string", "null"] })).toEqual([]);
  expect(messages(null, { type: ["string", "null"] })).toEqual([]);
  expect(messages(1, { type: ["string", "null"] })).toEqual(["expected string, null"]);
  expect(messages(true, { type: "bogus" })).toEqual(["expected bogus"]);
});

test("unsupported and unresolved references throw", () => {
  expect(() => validateSchema(1, { $ref: "#/nope" })).toThrow("unsupported schema reference");
  expect(() => validateSchema(1, { $ref: "#/$defs/missing" }, { $defs: {} })).toThrow("unresolved schema reference");
  expect(() => validateSchema(1, { $ref: "#/$defs/scalar" }, { $defs: { scalar: 1 } })).toThrow(
    "invalid schema reference",
  );
});

test("argv values are checked before the generic array rules", () => {
  const schema = { type: "array", "x-superman-argv": true };
  expect(messages(5, schema)).toEqual(["expected an argv array"]);
  expect(messages([], schema)).toEqual(["expected a non-empty argv array"]);
  expect(messages([1], schema)).toEqual(["expected argv items to be strings"]);
  expect(messages(["env", "sh", "-c", "x"], schema)).toEqual([
    "shell interpreter is not allowed; pass an argv array without a shell",
  ]);
  expect(messages(["ok"], schema)).toEqual([]);
});

test("unsupported schema keywords throw", () => {
  expect(() => validateSchema(1, { unknownKeyword: true })).toThrow("unsupported schema keyword: unknownKeyword");
});

test("const, enum and scalar types", () => {
  expect(messages({ a: 1 }, { const: { a: 1 } })).toEqual([]);
  expect(messages({ a: 2 }, { const: { a: 1 } })).toEqual(['expected {"a":1}']);
  expect(messages("x", { enum: ["a", "b"] })).toEqual(['expected one of "a", "b"']);
  expect(messages("x", { type: "integer" })).toEqual(["expected integer"]);
});

test("string, number and array limits", () => {
  expect(messages("a", { minLength: 2 })).toEqual(["expected at least 2 characters"]);
  expect(messages("a", { pattern: "^b" })).toEqual(["does not match ^b"]);
  expect(messages(1, { minimum: 2 })).toEqual(["expected at least 2"]);
  expect(messages(3, { maximum: 2 })).toEqual(["expected at most 2"]);
  expect(messages([1], { minItems: 2 })).toEqual(["expected at least 2 items"]);
  expect(messages([1, "x"], { type: "array", items: { type: "number" } })).toEqual(["expected number"]);
  expect(messages("not-an-array", { minItems: 2 })).toEqual([]);
  expect(messages("not-a-number", { minimum: 2 })).toEqual([]);
});

test("objects require keys and reject or validate extra keys", () => {
  const required = { type: "object", required: ["a"], properties: { a: { type: "number" } } };
  expect(messages({}, required)).toEqual(["required"]);
  expect(messages({ a: "x" }, required)).toEqual(["expected number"]);
  expect(
    messages({ a: 1, b: 2 }, { type: "object", properties: { a: { type: "number" } }, additionalProperties: false }),
  ).toEqual(["unknown key"]);
  expect(messages({ b: "x" }, { type: "object", additionalProperties: { type: "number" } })).toEqual([
    "expected number",
  ]);
  expect(messages({ a: 1 }, { type: "object", properties: { a: { type: "number" } } })).toEqual([]);
  expect(messages("not-an-object", { required: ["a"] })).toEqual([]);
});

test("oneOf accepts one, reports the closest branch for none, and rejects two", () => {
  expect(messages("x", { oneOf: [{ type: "string" }, { type: "number" }] })).toEqual([]);
  expect(messages(true, { oneOf: [{ type: "string" }, { type: "number" }] })).toEqual(["expected string"]);
  expect(messages(1, { oneOf: [{}, {}] })).toEqual(["matches more than one declared shape"]);
});

test("errors sort by pointer and then message", () => {
  const schema = {
    type: "object",
    properties: {
      b: { type: "number" },
      a: { type: "number" },
    },
  };
  expect(validateSchema({ a: "x", b: "y" }, schema)).toEqual([
    { pointer: "/a", message: "expected number" },
    { pointer: "/b", message: "expected number" },
  ]);
});
