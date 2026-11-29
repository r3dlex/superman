import { mkdtempSync, rmSync } from "node:fs";
import { afterEach, expect, test } from "vitest";
import { readSchema, schemaUrl } from "../src/schema.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

test("config, lock and receipt schemas ship and parse", () => {
  expect(readSchema("config")).toMatchObject({ title: "superman.config/1" });
  expect(readSchema("lock")).toMatchObject({ title: "superman.lock/1" });
  expect(readSchema("receipt")).toMatchObject({ title: "superman.receipt/1" });
});

test("the schema URL is module-relative and never cwd, npm or a package export", () => {
  expect(schemaUrl("config").pathname).toMatch(/\/schema\/config\.v1\.json$/u);
  expect(schemaUrl("lock").pathname).toMatch(/\/schema\/lock\.v1\.json$/u);
  expect(schemaUrl("receipt").pathname).toMatch(/\/schema\/receipt\.v1\.json$/u);
  expect(schemaUrl("config").protocol).toBe("file:");
  expect(schemaUrl("config").pathname).not.toContain("node_modules");
});
