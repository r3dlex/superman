import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

// The one process test: the entry under the real pinned Deno. G9 replays tests
// with only PATH from the caller, so Deno comes from PATH, where CI puts the
// verified 2.9.8; SUPERMAN_DENO_BIN wins when it is set. A missing or wrong
// runtime throws a tool error, which G9 never counts as red. spawnSync blocks
// Vitest's own timeout, so each spawn carries one.
test("superman --version exits 0 under the pinned Deno 2.9.8", () => {
  const deno = process.env.SUPERMAN_DENO_BIN || "deno";
  const probe = spawnSync(deno, ["--version"], { encoding: "utf8", timeout: 30_000 });
  if (probe.error || !/^deno 2\.9\.8 /u.test(probe.stdout)) {
    throw new Error(`tool error: ${deno} is not Deno 2.9.8 (${probe.error?.message ?? probe.stdout.split("\n")[0]})`);
  }
  const entry = fileURLToPath(new URL("../src/main.ts", import.meta.url));
  const result = spawnSync(
    deno,
    ["run", "--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote", entry, "--version"],
    { encoding: "utf8", env: { ...process.env, NO_COLOR: "1" }, timeout: 30_000 },
  );
  if (result.error) throw new Error(`tool error: ${deno} did not run the entry (${result.error.message})`);
  expect({ status: result.status, stdout: result.stdout }).toEqual({ status: 0, stdout: "superman 0.0.0\n" });
});
