import { type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { configTemplate } from "../src/templates/config.ts";
import { gitIn } from "./support/affectedEnv.ts";

function probeDeno(deno: string, pinned: string, options: SpawnSyncOptionsWithStringEncoding): void {
  const probe = spawnSync(deno, ["--version"], options);
  if (probe.error || /^deno (\S+) /u.exec(probe.stdout)?.[1] !== pinned) {
    const ended = probe.signal ? `killed by ${probe.signal}` : `exit ${probe.status}`;
    const reported = probe.error?.message ?? (probe.stdout.split("\n")[0] || ended);
    throw new Error(`tool error: ${deno} is not Deno ${pinned} (${reported})`);
  }
}

function writeRepoFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

test("superman affected --json runs read-only under real pinned Deno without wiping child git env", () => {
  const assets = new URL("../.superman/ci/tool-assets.json", import.meta.url);
  const pinned: string = JSON.parse(readFileSync(assets, "utf8")).deno.version;
  const deno = process.env.SUPERMAN_DENO_BIN || "deno";
  const owned = mkdtempSync(join(tmpdir(), "superman-affected-deno-"));
  const repoDir = join(owned, "repo");
  mkdirSync(repoDir, { recursive: true });
  try {
    gitIn(repoDir, "init", "-b", "main");
    const cfg = JSON.parse(
      configTemplate({
        appId: 42,
        appSlug: "acme-agent",
        approver: "octo",
        repo: "acme/widgets",
        requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
      }),
    ) as Record<string, unknown>;
    cfg.affected = {
      enabled: true,
      providers: ["glob"],
      typecheck: { mode: "verified-projects" },
      globs: [{ match: "apps/widget/**", target: "widget", test: ["pnpm", "exec", "vitest", "run", "apps/widget"] }],
      ignore: ["docs/**", ".scratch/**"],
    };
    writeRepoFile(repoDir, "superman.config.json", `${JSON.stringify(cfg, null, 2)}\n`);
    writeRepoFile(repoDir, "apps/widget/index.ts", "export const v = 1;\n");
    gitIn(repoDir, "add", "-A");
    gitIn(repoDir, "commit", "-m", "base");
    const baseSha = gitIn(repoDir, "rev-parse", "HEAD");
    gitIn(repoDir, "checkout", "-b", "ticket/demo-01");
    writeRepoFile(repoDir, "apps/widget/index.ts", "export const v = 2;\n");
    gitIn(repoDir, "add", "apps/widget/index.ts");
    gitIn(repoDir, "commit", "-m", "edit widget");

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: owned,
      TMPDIR: owned,
      DENO_DIR: join(owned, "deno-dir"),
      NO_COLOR: "1",
      DENO_NO_UPDATE_CHECK: "1",
      DENO_NO_PACKAGE_JSON: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const probeOpts: SpawnSyncOptionsWithStringEncoding = { encoding: "utf8", env, timeout: 30_000 };
    probeDeno(deno, pinned, probeOpts);

    const entry = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    expect(existsSync(entry)).toBe(true);
    const flags = [
      "--no-prompt",
      "--no-config",
      "--no-lock",
      "--no-npm",
      "--no-remote",
      "--allow-read",
      "--allow-env",
      "--allow-run=git",
    ];
    const result = spawnSync(deno, ["run", ...flags, entry, "affected", "--base", baseSha, "--json"], {
      cwd: repoDir,
      encoding: "utf8",
      env,
      timeout: 30_000,
    });
    if (result.error || result.signal) {
      const cause = result.error?.message ?? `killed by ${result.signal}`;
      throw new Error(`tool error: ${deno} could not run the entry (${cause})`);
    }
    const denoError = result.status === 1 && result.stderr.startsWith("error: ");
    const denoPanic = result.status !== 0 && /^Deno has panicked/mu.test(result.stderr);
    if (denoError || denoPanic) {
      throw new Error(`${deno} reported an error running the entry (${result.stderr.trim()})`);
    }
    expect(result.status, result.stderr.trim()).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      mode: string;
      base: string;
      targets: { id: string; provider: string }[];
      runtimeIdentity: {
        engine: string;
        version: string;
        form: string;
        nodeToolHostVersion?: string;
      };
    };
    expect(parsed.mode).toBe("affected");
    expect(parsed.base).toBe(baseSha);
    expect(parsed.targets).toHaveLength(1);
    expect(parsed.targets[0]).toMatchObject({ id: "glob:widget", provider: "glob" });
    expect(parsed.runtimeIdentity.engine).toBe("deno");
    expect(parsed.runtimeIdentity.version).toBe(pinned);
    expect(parsed.runtimeIdentity.form).toBe("source");
    expect(parsed.runtimeIdentity.nodeToolHostVersion).toBeUndefined();
  } finally {
    rmSync(owned, { recursive: true, force: true });
  }
});
