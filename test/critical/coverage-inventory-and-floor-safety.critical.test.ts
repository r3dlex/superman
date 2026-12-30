import { expect, test, vi } from "vitest";
import type { ExecHost } from "../../src/exec.ts";
import { collectCoverage } from "../../src/gates/coverage/collector.ts";
import { CONVERSION_HOST } from "../../src/gates/coverage/hosts.ts";
import {
  coverageDocument,
  coverageMetrics,
  ownedDirectory,
  PINNED_PACKAGES,
  PINNED_TOOLS,
  readJsonFile,
  writeCoverageReports,
  writeInstalledPackages,
  writeTree,
} from "../support/coverageFixture.ts";
import { responderHost } from "../support/execHost.ts";

vi.setConfig({ testTimeout: 1_260_000, hookTimeout: 1_260_000 });

const SOURCES = {
  "src/feature.ts": "export const feature = 1;\n",
  ".superman/ci/tool.ts": "export const tool = 1;\n",
  "test/feature.test.ts": "export {};\n",
  ".superman/ci/tool.test.ts": "export {};\n",
};

function writeReports(root: string, productCovered: number): void {
  const inventories = [
    { name: "node", files: [".superman/ci/tool.ts"], total: coverageMetrics(10) },
    { name: "product", files: ["src/feature.ts"], total: coverageMetrics(productCovered) },
  ];
  writeCoverageReports(root, inventories, coverageMetrics(productCovered));
}

async function collect(productCovered: number, unmodeled: Record<string, string> = {}) {
  const root = ownedDirectory("superman-critical-coverage-");
  const tracked: Record<string, string> = {
    ...SOURCES,
    ...unmodeled,
    "package.json": JSON.stringify({ devDependencies: PINNED_PACKAGES }),
    ".superman/ci/coverage.json": JSON.stringify(coverageDocument()),
    ".superman/ci/bootstrap.json": JSON.stringify({
      tools: PINNED_TOOLS,
      test: { files: ["test/**/*.test.ts"] },
    }),
  };
  writeTree(root, tracked);
  writeInstalledPackages(root);
  const { host } = responderHost([
    [({ program, args }) => program === "git" && args[0] === "rev-parse", { stdout: `${"a".repeat(40)}\n` }],
    [
      ({ program, args }) => program === "git" && args[0] === "ls-files",
      { stdout: `${Object.keys(tracked).join("\0")}\0` },
    ],
    [({ args }) => args[0] === "--version", { stdout: "v26.5.0\n" }],
    [
      ({ args }) => args.includes(CONVERSION_HOST),
      () => {
        writeReports(root, productCovered);
        return {};
      },
    ],
    [({ program }) => program === "node", {}],
  ]);
  return collectCoverage({ cwd: root, mode: "full", host: host as ExecHost, env: { PATH: "/usr/bin" } });
}

test("an inventory below its floor fails the collection", async () => {
  const below = await collect(8);

  expect(below.stderr).toBe("");
  expect(below.code).toBe(1);
  expect(below.stdout).toContain("Coverage below the declared floor: lines 80% (product)");
  expect(readJsonFile(below.receipt as string)).toMatchObject({ schema: "superman.coverage/1", verdict: "fail" });
});

test("a source file outside every inventory is refused by name", async () => {
  const refused = await collect(10, { "tools/stray.ts": "export const stray = 1;\n" });

  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("Coverage scope does not model source file: tools/stray.ts");
  expect(refused.receipt).toBeUndefined();
});

test("a collection whose every inventory is exactly at its floor passes", async () => {
  const healthy = await collect(9);

  expect(healthy.code, healthy.stderr).toBe(0);
  expect(readJsonFile(healthy.receipt as string)).toMatchObject({ verdict: "pass" });
});
