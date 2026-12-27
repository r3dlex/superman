import { type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { RELEASE_VERSION_LINE } from "../src/version.ts";
import { isUnderStryker } from "./support/timingBudget.ts";

function requirePinnedDeno(deno: string, pinned: string, options: SpawnSyncOptionsWithStringEncoding): void {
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
    requirePinnedDeno(deno, pinned, options);
    const entry = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    expect(existsSync(entry)).toBe(true);
    const flags = [
      "--no-prompt",
      "--no-config",
      "--no-lock",
      "--no-npm",
      "--no-remote",
      ...(isUnderStryker() ? ["--allow-env=__STRYKER_ACTIVE_MUTANT__"] : []),
    ];
    const result = spawnSync(deno, ["run", ...flags, entry, "--version"], options);
    if (result.error || result.signal) {
      const cause = result.error?.message ?? `killed by ${result.signal}`;
      throw new Error(`tool error: ${deno} could not run the entry (${cause})`);
    }
    const denoError = result.status === 1 && result.stderr.startsWith("error: ");
    const denoPanic = result.status !== 0 && /^Deno has panicked/mu.test(result.stderr);
    if (denoError || denoPanic) {
      throw new Error(`${deno} reported an error running the entry (${result.stderr.trim()})`);
    }
    expect({ status: result.status, stdout: result.stdout }, result.stderr.trim()).toEqual({
      status: 0,
      stdout: RELEASE_VERSION_LINE,
    });
  } finally {
    rmSync(owned, { recursive: true, force: true });
  }
});
