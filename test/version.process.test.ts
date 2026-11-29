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
// Only a run that completes can fail an assertion, as G9 counts only an
// assertion as red: a missing entry, or a wrong exit code or output. A missing
// or wrong runtime and a launch that fails or is killed are tool errors, and
// whatever Deno reports as an error (its own failure, a denial under §5.10, a
// syntax error or an uncaught exception) throws as it is. The child gets its
// own home, temporary directory and Deno cache, and no other caller variable
// but PATH. spawnSync blocks Vitest's own timeout, so each spawn carries one.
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
      throw new Error(`tool error: ${deno} could not run the entry (${result.error?.message ?? result.signal})`);
    }
    // Deno starts every error it reports with "error: " (NO_COLOR keeps the
    // line plain); the program's own output never does.
    if (result.status !== 0 && /^error: /mu.test(result.stderr)) {
      throw new Error(`${deno} did not complete the entry (${result.stderr.trim()})`);
    }
    expect({ status: result.status, stdout: result.stdout }, result.stderr).toEqual({
      status: 0,
      stdout: "superman 0.0.0\n",
    });
  } finally {
    rmSync(owned, { recursive: true, force: true });
  }
});
