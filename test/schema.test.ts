import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  const source = readFileSync(new URL("../src/schema.ts", import.meta.url), "utf8");
  expect(source).toContain("new URL(`../schema/${name}.v1.json`, import.meta.url)");
  expect(source).not.toMatch(/process\.cwd|node_modules|import\.meta\.resolve/u);
});

test("a relocated source tree reads its own schema bytes from another cwd", () => {
  const root = mkdtempSync(join(tmpdir(), "superman-schema-"));
  directories.push(root);
  cpSync(new URL("../src/schema.ts", import.meta.url), join(root, "src/schema.ts"));
  cpSync(new URL("../schema", import.meta.url), join(root, "schema"), { recursive: true });
  writeFileSync(
    join(root, "driver.ts"),
    'import { readSchema } from "./src/schema.ts";\nconsole.log(JSON.stringify(readSchema("config")));\n',
  );
  const deno = process.env.SUPERMAN_DENO_BIN || "deno";
  const result = spawnSync(
    deno,
    [
      "run",
      "--no-prompt",
      "--no-config",
      "--no-lock",
      "--no-npm",
      "--no-remote",
      "--allow-read",
      join(root, "driver.ts"),
    ],
    { cwd: tmpdir(), encoding: "utf8", timeout: 30_000 },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `tool error: ${deno} could not read the relocated schema (${result.error?.message ?? result.stderr})`,
    );
  }
  const parsed = JSON.parse(result.stdout) as { $id?: string };
  expect(parsed.$id).toBe("https://superman.dev/schema/config.v1.json");
  expect(JSON.parse(readFileSync(join(root, "schema/config.v1.json"), "utf8")).$id).toBe(parsed.$id);
});
