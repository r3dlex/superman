import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll } from "vitest";

const directories: string[] = [];

afterAll(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

export function ownedDirectory(prefix: string): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  directories.push(directory);
  return directory;
}

export function writeTree(root: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
}

export const LASTING_EXCLUSIONS = [
  "**/*.test.ts",
  "**/*.d.ts",
  "test/**",
  ".superman/ci/raw-fixture.ts",
  "vitest.config.ts",
  "vitest.config.stryker.ts",
];

export const RETIRING_EXCLUSIONS = [
  ".scratch/superman-v0/deno-checker.manifest.ts",
  ".scratch/superman-v0/deno-coverage-independent.ts",
  ".scratch/superman-v0/deno-coverage-measurement.ts",
  ".scratch/superman-v0/gate1-loop-check.mjs",
  ".superman/ci/critical/fixture-context.ts",
  ".superman/deno-bootstrap/critical/bridge.ts",
  ".superman/deno-bootstrap/critical/vitest.config.mjs",
];

export type CoverageDocument = Record<string, unknown>;

export function coverageDocument(patch: CoverageDocument = {}): CoverageDocument {
  return {
    version: 1,
    testConcurrency: 2,
    minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
    target: 100,
    node: [".superman/ci/**/*.ts"],
    product: ["src/**/*.ts"],
    exclude: LASTING_EXCLUSIONS,
    tests: [".superman/ci/*.test.ts"],
    ...patch,
  };
}

export const PINNED_TOOLS = { node: "26", c8: "12.0.0", vitest: "5.1.2", coverageV8: "5.1.2" };

export const PINNED_PACKAGES = { c8: "12.0.0", vitest: "5.1.2", "@vitest/coverage-v8": "5.1.2" };

export function writeInstalledPackages(root: string, versions: Record<string, string> = PINNED_PACKAGES): void {
  for (const [name, version] of Object.entries(versions)) {
    writeTree(root, { [`node_modules/${name}/package.json`]: JSON.stringify({ version }) });
  }
}

export function coverageMetrics(covered: number) {
  const counts = { total: 10, covered, skipped: 0, pct: covered * 10 };
  return { lines: counts, statements: counts, branches: counts, functions: counts };
}

export const PREDECESSOR_COLLECTOR = ".superman/deno-bootstrap/coverage.ts";

export function denoScope(patch: CoverageDocument = {}): CoverageDocument {
  return {
    root: "lib",
    patterns: ["lib/**/*.ts"],
    members: ["lib/member.ts"],
    collector: PREDECESSOR_COLLECTOR,
    receipt: ".superman-ci/coverage-deno-*/coverage-receipt.json",
    ...patch,
  };
}

export function reportDirectories(root: string): string[] {
  return readdirSync(join(root, ".superman-ci"))
    .filter((name) => name.startsWith("coverage-deno-"))
    .map((name) => join(root, ".superman-ci", name));
}

type InventoryReport = { name: string; files: readonly string[]; total: unknown };

export function writeCoverageReports(root: string, inventories: readonly InventoryReport[], total: unknown): void {
  const [directory] = reportDirectories(root);
  if (!directory) throw new Error("the collector created no report directory");
  for (const { name, files, total: inventoryTotal } of inventories) {
    const entries = files.map((file) => [join(root, file), {}]);
    writeTree(directory, {
      [`${name}/coverage-final.json`]: JSON.stringify(Object.fromEntries(entries)),
      [`${name}/coverage-summary.json`]: JSON.stringify({ total: inventoryTotal }),
    });
  }
  writeTree(directory, { "coverage-summary.json": JSON.stringify({ total }) });
}

export function linkInstalledPackages(repository: string, root: string): void {
  const installed = realpathSync(join(repository, "node_modules"));
  mkdirSync(join(root, "node_modules"));
  for (const name of readdirSync(installed)) {
    if (!name.startsWith(".")) symlinkSync(join(installed, name), join(root, "node_modules", name));
  }
}

export function expectedInputsHash(root: string, revision: string, files: readonly string[]): string {
  const entries = files.map((file) => {
    const path = join(root, file);
    const { mode } = lstatSync(path);
    const content = lstatSync(path).isSymbolicLink() ? readlinkSync(path) : readFileSync(path);
    return [file, mode, createHash("sha256").update(content).digest("hex")];
  });
  return createHash("sha256").update(revision).update(JSON.stringify(entries)).digest("hex");
}

export function readJsonFile(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}
