import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

// The one process test: the entry under the real pinned Deno. G9 replays tests
// with only PATH from the caller, so Deno comes from PATH, where CI puts the
// verified binary; SUPERMAN_DENO_BIN wins when it is set. The expected version
// is the pin CI installs from, so a pin bump moves both.
//
// A missing entry, and a run that completes with a wrong exit code or output,
// fail an assertion, which G9 counts as red. A missing or wrong runtime and a
// launch that fails or is killed are tool errors, and a run that Deno ends with
// an error of its own (its own failure, a denial under §5.10, a syntax error,
// an uncaught exception or a panic) throws as it is: G9 never counts an error
// this file throws as red. The child gets its own home, temporary directory
// and Deno cache, and no other caller variable but PATH. spawnSync blocks
// Vitest's own timeout, so each spawn carries one.
test("superman --version exits 0 under the pinned Deno", () => {
  const assets = new URL("../.superman/ci/tool-assets.json", import.meta.url);
  const pinned: string = JSON.parse(readFileSync(assets, "utf8")).deno.version;
  const deno = process.env.SUPERMAN_DENO_BIN || "deno";
  const owned = mkdtempSync(join(tmpdir(), "superman-version-"));
  try {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: owned,
      TMPDIR: owned,
      DENO_DIR: join(owned, "deno-dir"),
      NO_COLOR: "1",
      DENO_NO_UPDATE_CHECK: "1",
      DENO_NO_PACKAGE_JSON: "1",
    };
    const options = { encoding: "utf8", env, timeout: 30_000 } as const;
    const probe = spawnSync(deno, ["--version"], options);
    if (probe.error || /^deno (\S+) /u.exec(probe.stdout)?.[1] !== pinned) {
      const ended = probe.signal ? `killed by ${probe.signal}` : `exit ${probe.status}`;
      const reported = probe.error?.message ?? (probe.stdout.split("\n")[0] || ended);
      throw new Error(`tool error: ${deno} is not Deno ${pinned} (${reported})`);
    }
    // A missing entry is the missing behavior, so it is an assertion.
    const entry = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    expect(existsSync(entry)).toBe(true);
    const result = spawnSync(
      deno,
      ["run", "--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote", entry, "--version"],
      options,
    );
    if (result.error || result.signal) {
      const cause = result.error?.message ?? `killed by ${result.signal}`;
      throw new Error(`tool error: ${deno} could not run the entry (${cause})`);
    }
    // When Deno itself ends the run, it exits 1 with an "error: " line or a
    // panic banner (NO_COLOR keeps them plain). The program's refusals exit 2,
    // and cli.test.ts and main.test.ts pin their text.
    if (result.status === 1 && /^(?:error: |Deno has panicked)/mu.test(result.stderr)) {
      throw new Error(`${deno} reported an error running the entry (${result.stderr.trim()})`);
    }
    expect({ status: result.status, stdout: result.stdout }, result.stderr.trim()).toEqual({
      status: 0,
      stdout: "superman 0.0.0\n",
    });
  } finally {
    rmSync(owned, { recursive: true, force: true });
  }
});
