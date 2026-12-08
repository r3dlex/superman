import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { embeddedSchemaDigests, readSchema, schemaUrl, verifyEmbeddedSchemaParity } from "../src/schema.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

test("config, lock, receipt and vault schemas ship and parse", () => {
  expect(readSchema("config")).toMatchObject({ title: "superman.config/1" });
  expect(readSchema("lock")).toMatchObject({ title: "superman.lock/1" });
  expect(readSchema("receipt")).toMatchObject({ title: "superman.receipt/1" });
  expect(readSchema("vault")).toMatchObject({ title: "superman.vault/1" });
});

test("the schema URL is module-relative and never cwd, npm or a package export", () => {
  expect(schemaUrl("config").pathname).toMatch(/\/schema\/config\.v1\.json$/u);
  expect(schemaUrl("lock").pathname).toMatch(/\/schema\/lock\.v1\.json$/u);
  expect(schemaUrl("receipt").pathname).toMatch(/\/schema\/receipt\.v1\.json$/u);
  expect(schemaUrl("vault").pathname).toMatch(/\/schema\/vault\.v1\.json$/u);
  expect(schemaUrl("config").protocol).toBe("file:");
  expect(schemaUrl("config").pathname).not.toContain("node_modules");
});

test("embeddedSchemaDigests hashes all five shipped schema files deterministically", () => {
  const digests = embeddedSchemaDigests();
  expect(Object.keys(digests)).toEqual([
    "schema/config.v1.json",
    "schema/hook.v1.json",
    "schema/lock.v1.json",
    "schema/receipt.v1.json",
    "schema/vault.v1.json",
  ]);
  for (const [rel, hex] of Object.entries(digests)) {
    const expected = createHash("sha256")
      .update(readFileSync(join(REPO_ROOT, rel)))
      .digest("hex");
    expect(hex).toBe(expected);
  }
});

test("verifyEmbeddedSchemaParity checks exact on-disk parity and fails loudly on missing, symlink, dir, mismatch, and ENOTDIR", () => {
  const matching = tempDir("superman-schema-ok-");
  mkdirSync(join(matching, "schema"), { recursive: true });
  for (const name of ["config", "hook", "lock", "receipt", "vault"]) {
    cpSync(join(REPO_ROOT, "schema", `${name}.v1.json`), join(matching, "schema", `${name}.v1.json`));
  }
  expect(verifyEmbeddedSchemaParity(matching).ok).toBe(true);

  const tampered = tempDir("superman-schema-tampered-");
  mkdirSync(join(tampered, "schema"), { recursive: true });
  for (const name of ["config", "hook", "lock", "receipt", "vault"]) {
    cpSync(join(REPO_ROOT, "schema", `${name}.v1.json`), join(tampered, "schema", `${name}.v1.json`));
  }
  writeFileSync(join(tampered, "schema", "config.v1.json"), '{"tampered":true}\n');
  const mismatch = verifyEmbeddedSchemaParity(tampered);
  expect(mismatch.ok).toBe(false);
  expect(mismatch.issues.some((i: string) => i.includes("embedded schema mismatch for schema/config.v1.json"))).toBe(
    true,
  );

  const edgeRoot = tempDir("superman-schema-edge-");
  mkdirSync(join(edgeRoot, "schema", "lock.v1.json"), { recursive: true });
  const realFile = join(tempDir("superman-schema-real-"), "hook.v1.json");
  writeFileSync(realFile, "{}\n");
  symlinkSync(realFile, join(edgeRoot, "schema", "hook.v1.json"));
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const edge = verifyEmbeddedSchemaParity(edgeRoot, {
    "schema/config.v1.json": hash("{}"),
    "schema/lock.v1.json": hash("{}"),
    "schema/hook.v1.json": hash("{}"),
  });
  expect(edge.ok).toBe(false);
  expect(edge.issues).toContain("embedded schema digest is missing: schema/receipt.v1.json");
  expect(edge.issues).toContain("embedded schema digest is missing: schema/vault.v1.json");
  expect(edge.issues).toContain("on-disk schema is missing: schema/config.v1.json");
  expect(edge.issues).toContain("on-disk schema is not a regular file: schema/lock.v1.json");
  expect(edge.issues).toContain("on-disk schema must not be a symlink: schema/hook.v1.json");

  const enotdirRoot = tempDir("superman-schema-enotdir-");
  writeFileSync(join(enotdirRoot, "schema"), "not-a-dir");
  expect(() => verifyEmbeddedSchemaParity(enotdirRoot)).toThrow();
});
