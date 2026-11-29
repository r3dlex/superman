import { type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

// The one process test: the entry under the real pinned Deno. G9 replays tests
// with only PATH from the caller, so Deno comes from PATH, where CI puts the
// verified binary; SUPERMAN_DENO_BIN wins when it is set. The expected Deno
// version is the pin CI installs from, so a pin bump moves both.
//
// A missing entry, and a run that completes with a wrong exit code or output,
// fail an assertion, which G9 counts as red. Everything else throws, and G9
// never counts an error this file throws as red: a missing or wrong runtime
// and a launch that fails or is killed are tool errors, and a run Deno ends
// itself throws as it is. That covers Deno's own failures, a denial under
// §5.10, a syntax error, an uncaught exception (a missing export included,
// which tsrs and G9 count for the in-process tests) and a panic. The child
// gets its own home, temporary directory and Deno cache, and no other caller
// variable but PATH. spawnSync blocks Vitest's own timeout, so each spawn
// carries one.

// Throws a tool error unless `deno` reports the pinned version.
function probeDeno(deno: string, pinned: string, options: SpawnSyncOptionsWithStringEncoding): void {
  const probe = spawnSync(deno, ["--version"], options);
  if (probe.error || /^deno (\S+) /u.exec(probe.stdout)?.[1] !== pinned) {
    const ended = probe.signal ? `killed by ${probe.signal}` : `exit ${probe.status}`;
    const reported = probe.error?.message ?? (probe.stdout.split("\n")[0] || ended);
    throw new Error(`tool error: ${deno} is not Deno ${pinned} (${reported})`);
  }
}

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
    const options: SpawnSyncOptionsWithStringEncoding = { encoding: "utf8", env, timeout: 30_000 };
    probeDeno(deno, pinned, options);
    // A missing entry is the missing behavior, so it is an assertion.
    const entry = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    expect(existsSync(entry)).toBe(true);
    const flags = ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"];
    const result = spawnSync(deno, ["run", ...flags, entry, "--version"], options);
    if (result.error || result.signal) {
      const cause = result.error?.message ?? `killed by ${result.signal}`;
      throw new Error(`tool error: ${deno} could not run the entry (${cause})`);
    }
    // Deno ends a run itself with exit 1 and stderr starting "error: ", or with
    // its panic banner at any exit (NO_COLOR keeps both plain). The program's
    // refusals exit 2, and cli.test.ts and main.test.ts pin their text; a
    // program that exits 1 with stderr starting "error: " would be taken for
    // Deno, which --version never does.
    const denoError = result.status === 1 && result.stderr.startsWith("error: ");
    const denoPanic = result.status !== 0 && /^Deno has panicked/mu.test(result.stderr);
    if (denoError || denoPanic) {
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
