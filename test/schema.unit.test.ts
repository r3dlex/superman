import { expect, test } from "vitest";
import { validateSchema } from "../src/schema.ts";

type Schema = Parameters<typeof validateSchema>[1];

const messages = (value: unknown, schema: Schema): string[] =>
  validateSchema(value, schema).map((entry) => entry.message);

test("a value that does not fit its declared type is refused", () => {
  expect(messages("x", { type: "boolean" })).toEqual(["expected boolean"]);
  expect(messages("x", { type: "object" })).toEqual(["expected object"]);
  expect(messages(Number.NaN, { type: "number" })).toEqual(["expected number"]);
});

test("a limit does not apply to a value of another kind", () => {
  expect(messages(5, { pattern: "^a" })).toEqual([]);
  expect(messages("1", { minimum: 2 })).toEqual([]);
  expect(messages("x", { minItems: 2 })).toEqual([]);
});

test("a limit that is declared with the wrong kind of value is ignored", () => {
  expect(messages("a", { minLength: "5" })).toEqual([]);
  expect(messages("a", { pattern: 5 })).toEqual([]);
  expect(messages(1, { minimum: "5" })).toEqual([]);
  expect(messages(1, { maximum: "0" })).toEqual([]);
  expect(messages([1], { minItems: "2" })).toEqual([]);
  expect(messages({ a: 1 }, { additionalProperties: null })).toEqual([]);
  expect(messages(1, { oneOf: 5 })).toEqual([]);
});

test("a value below or equal to its maximum is allowed", () => {
  expect(messages(1, { maximum: 2 })).toEqual([]);
  expect(messages(2, { maximum: 2 })).toEqual([]);
});

test("a reference has to be text that leads to a schema object", () => {
  const root = { $defs: { none: null, text: "abc" } };
  expect(() => validateSchema(1, { $ref: 5 }, root)).toThrow("unsupported schema reference: 5");
  expect(() => validateSchema(1, { $ref: "#/$defs/none" }, root)).toThrow("invalid schema reference: #/$defs/none");
  expect(() => validateSchema(1, { $ref: "#/$defs/none/deeper" }, root)).toThrow(
    "unresolved schema reference: #/$defs/none/deeper",
  );
  expect(() => validateSchema(1, { $ref: "#/$defs/text/length" }, root)).toThrow(
    "unresolved schema reference: #/$defs/text/length",
  );
});

test("one argv item that is not text refuses the whole argv", () => {
  expect(messages(["ok", 1], { "x-superman-argv": true })).toEqual(["expected argv items to be strings"]);
});

test("oneOf without a match reports the branch with the fewest errors, wherever it stands", () => {
  const two = { required: ["a", "b"] };
  const one = { required: ["c"] };
  expect(validateSchema({}, { oneOf: [two, one] })).toEqual([{ pointer: "/c", message: "required" }]);
  expect(validateSchema({}, { oneOf: [one, two] })).toEqual([{ pointer: "/c", message: "required" }]);
});

test("errors of one value are ordered by their message, not by the order of the checks", () => {
  expect(messages("a", { minLength: 2, pattern: "^b" })).toEqual([
    "does not match ^b",
    "expected at least 2 characters",
  ]);
  expect(messages(3, { minimum: 5, maximum: 2 })).toEqual(["expected at least 5", "expected at most 2"]);
});
