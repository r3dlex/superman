import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import { exec } from "../src/exec.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

test("the process fixture uses the same exported seam", () => {
  expect(exec).toBeTypeOf("function");
});

test("the real Deno host proves argv/cwd/env, bounds, timeout and descendant cleanup", () => {
  const root = mkdtempSync(join(tmpdir(), "superman-exec-process-"));
  directories.push(root);
  const childCwd = join(root, "child-cwd");
  mkdirSync(childCwd);
  const denoDir = join(root, "deno-dir");
  const home = join(root, "home");
  mkdirSync(denoDir);
  mkdirSync(home);
  const seam = pathToFileURL(fileURLToPath(new URL("../src/exec.ts", import.meta.url))).href;
  writeFileSync(
    join(root, "child.ts"),
    'console.log(JSON.stringify({ args: Deno.args, cwd: Deno.cwd(), env: Deno.env.get("SUPERMAN_FIXTURE") }));\n',
  );
  writeFileSync(
    join(root, "grandchild.ts"),
    'await new Promise((resolve) => setTimeout(resolve, 500));\nawait Deno.writeTextFile(Deno.args[0], "alive");\n',
  );
  writeFileSync(
    join(root, "middle.ts"),
    `const child = new Deno.Command(Deno.execPath(), {
  args: ["run", "--no-config", "--no-lock", "--no-npm", "--no-remote", "--allow-write=" + Deno.args[0], new URL("./grandchild.ts", import.meta.url).pathname, Deno.args[0]],
  stdout: "null",
  stderr: "null",
}).spawn();
child.unref();
await new Promise((resolve) => setTimeout(resolve, 1000));
`,
  );
  writeFileSync(
    join(root, "driver.ts"),
    `import { exec, runOwned } from ${JSON.stringify(seam)};
const deno = Deno.execPath();
const root = ${JSON.stringify(root)};
const child = new URL("./child.ts", import.meta.url).pathname;
const env = {
  PATH: Deno.env.get("PATH") ?? "",
  SUPERMAN_FIXTURE: "yes",
  DENO_DIR: ${JSON.stringify(denoDir)},
  HOME: ${JSON.stringify(home)},
};
const argv = await exec(
  [deno, "run", "--no-config", "--no-lock", "--no-npm", "--no-remote", "--allow-env", child, "one", "two"],
  { cwd: ${JSON.stringify(childCwd)}, env, timeoutMs: 10_000 },
);
const overflow = await exec(
  [deno, "eval", "console.log('x'.repeat(200000))"],
  { env, maxBytes: 1024, timeoutMs: 10_000 },
);
const timeout = await exec(
  [deno, "eval", "setInterval(() => {}, 1000)"],
  { env, timeoutMs: 100 },
);
const marker = root + "/descendant.txt";
const middle = new URL("./middle.ts", import.meta.url).pathname;
const owned = await runOwned(
  [deno, "run", "--no-config", "--no-lock", "--no-npm", "--no-remote", "--allow-run", "--allow-read", middle, marker],
  { env, timeoutMs: 100 },
);
await new Promise((resolve) => setTimeout(resolve, 700));
const concurrent = await Promise.all([
  exec([deno, "eval", "console.log('left')"], { env, timeoutMs: 10_000 }),
  exec([deno, "eval", "console.log('right')"], { env, timeoutMs: 10_000 }),
]);
console.log(JSON.stringify({
  argv,
  overflow,
  timeout,
  owned,
  descendant: (() => { try { Deno.readTextFileSync(marker); return true; } catch { return false; } })(),
  concurrent: concurrent.map((entry) => entry.stdout),
}));
`,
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
      "--allow-run",
      "--allow-read",
      "--allow-env",
      `--allow-write=${root}`,
      join(root, "driver.ts"),
    ],
    { cwd: tmpdir(), encoding: "utf8", timeout: 30_000 },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `tool error: ${deno} could not run the process fixture (${result.error?.message ?? result.stderr})`,
    );
  }
  const observed = JSON.parse(result.stdout) as {
    argv: { status: number | null; stdout: string };
    overflow: { error?: { code?: string } };
    timeout: { error?: { code?: string } };
    descendant: boolean;
    concurrent: string[];
  };
  expect(observed.argv.status).toBe(0);
  expect(JSON.parse(observed.argv.stdout)).toEqual({ args: ["one", "two"], cwd: realpathSync(childCwd), env: "yes" });
  expect(observed.overflow.error?.code).toBe("ENOBUFS");
  expect(observed.timeout.error?.code).toBe("ETIMEDOUT");
  expect(observed.descendant).toBe(false);
  expect(observed.concurrent).toEqual(["left\n", "right\n"]);
});
