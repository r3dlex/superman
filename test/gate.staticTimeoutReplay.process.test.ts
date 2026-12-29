import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const NODE_MODULES = fileURLToPath(new URL("../node_modules", import.meta.url));
const STRYKER = join(NODE_MODULES, "@stryker-mutator", "core", "bin", "stryker.js");
const RUN_LIMIT_MS = 45_000;

const LOOP_THAT_RUNS_ON_LOAD_AND_IN_A_TEST = `export function sumTo(limit: number): number {
  let total = 0;
  for (let index = 0; index < limit; index++) total += index;
  return total;
}
export const TOTAL = sumTo(4);
`;
const INDEX_INCREMENT = "src/total.ts:3:37-3:44";

const COVERING_TEST = `import { expect, test, vi } from "vitest";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
import { sumTo, TOTAL } from "../src/total.ts";
test("sums up", () => {
  expect(TOTAL).toBe(6);
  expect(sumTo(4)).toBe(6);
});
`;

const STRYKER_CONFIG = JSON.stringify({
  testRunner: "vitest",
  plugins: ["@stryker-mutator/vitest-runner"],
  vitest: { pool: "forks" },
  reporters: ["json"],
  jsonReporter: { fileName: "mutation.json" },
});

async function runStryker(cwd: string, args: string[]): Promise<{ status: number | null; output: string }> {
  const child = spawn(process.execPath, [STRYKER, "run", "stryker.config.json", ...args], {
    cwd,
    env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, NO_COLOR: "1" },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += String(chunk)));
  const stopWithWorkers = setTimeout(() => process.kill(-Number(child.pid), "SIGKILL"), RUN_LIMIT_MS);
  const [status] = await once(child, "close");
  clearTimeout(stopWithWorkers);
  return { status, output };
}

test("the pinned Stryker reports the hit limit for a static mutant when --testFiles names a test that runs into its endless loop", async () => {
  const project = mkdtempSync(join(tmpdir(), "superman-static-timeout-"));
  try {
    mkdirSync(join(project, "src"));
    mkdirSync(join(project, "test"));
    symlinkSync(NODE_MODULES, join(project, "node_modules"));
    writeFileSync(join(project, "src", "total.ts"), LOOP_THAT_RUNS_ON_LOAD_AND_IN_A_TEST);
    writeFileSync(join(project, "test", "total.test.ts"), COVERING_TEST);
    writeFileSync(join(project, "stryker.config.json"), STRYKER_CONFIG);

    const replay = ["--inPlace", "--force", "--mutate", INDEX_INCREMENT, "--concurrency", "1"];
    const run = await runStryker(project, [...replay, "--testFiles", "test/total.test.ts"]);
    expect(run.status, run.output).toBe(0);

    const report = JSON.parse(readFileSync(join(project, "mutation.json"), "utf8"));
    expect(report.files["src/total.ts"].mutants).toEqual([
      expect.objectContaining({
        replacement: "index--",
        static: true,
        status: "Timeout",
        statusReason: expect.stringMatching(/^Hit limit reached \(\d+\/\d+\)$/u),
      }),
    ]);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
