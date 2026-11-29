import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

// The one process test: the entry under the real pinned Deno. G9 replays tests
// with only PATH from the caller, so Deno comes from PATH, where CI puts the
// verified binary; SUPERMAN_DENO_BIN wins when it is set. The expected version
// is the pin CI installs from, so a pin bump moves both. A missing or wrong
// runtime, and a launch Deno refuses (a denial or a configuration error,
// §5.10), throw a tool error, which G9 never counts as red. The child gets an
// allowlisted environment, as the credited Deno launches do. spawnSync blocks
// Vitest's own timeout, so each spawn carries one.
test("superman --version exits 0 under the pinned Deno", () => {
  const assets = new URL("../.superman/ci/tool-assets.json", import.meta.url);
  const pinned: string = JSON.parse(readFileSync(assets, "utf8")).deno.version;
  const deno = process.env.SUPERMAN_DENO_BIN || "deno";
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NO_COLOR: "1",
    DENO_NO_UPDATE_CHECK: "1",
    DENO_NO_PACKAGE_JSON: "1",
  };
  const probe = spawnSync(deno, ["--version"], { encoding: "utf8", env, timeout: 30_000 });
  if (probe.error || /^deno (\S+) /u.exec(probe.stdout)?.[1] !== pinned) {
    const reported = probe.error?.message ?? probe.stdout.split("\n")[0];
    throw new Error(`tool error: ${deno} is not Deno ${pinned} (${reported})`);
  }
  // A missing entry is the missing behavior, so it is an assertion.
  const entry = fileURLToPath(new URL("../src/main.ts", import.meta.url));
  expect(existsSync(entry)).toBe(true);
  const result = spawnSync(
    deno,
    ["run", "--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote", entry, "--version"],
    { encoding: "utf8", env, timeout: 30_000 },
  );
  if (result.error || result.status !== 0) {
    const cause = result.error?.message ?? `exit ${result.status}: ${result.stderr.trim()}`;
    throw new Error(`tool error: ${deno} did not run the entry to exit 0 (${cause})`);
  }
  expect(result.stdout).toBe("superman 0.0.0\n");
});
