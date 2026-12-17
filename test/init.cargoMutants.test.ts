import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import { CI_WORKFLOW, type CiProfile, ciProfileErrors, ciTemplate } from "../src/templates/ci.ts";
import { lockTemplate } from "../src/templates/lock.ts";
import { DENO_VERSION } from "../src/templates/runtime.ts";
import { nodeHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

const directories: string[] = [];

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makePolyglotRepo(): string {
  const dir = initRepo("superman-cm-init-");
  directories.push(dir);
  writeFileSync(join(dir, ".gitignore"), "node_modules\n");
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(dir, "node_modules", ".bin", "superman"), "#!/usr/bin/env node\nprocess.exit(0);\n", {
    mode: 0o755,
  });
  writeFileSync(join(dir, "README.md"), "# polyglot\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

function baseLockTools(): Record<string, string> {
  return { ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools, deno: DENO_VERSION };
}

function makeProfile(options: {
  mutationEngines?: unknown[];
  cargoMutantsPin?: string;
  broadMutation?: boolean;
}): Record<string, unknown> {
  const tools: Record<string, string> = {
    ...baseLockTools(),
    ...(options.cargoMutantsPin !== undefined ? { "cargo-mutants": options.cargoMutantsPin } : {}),
  };
  const base = {
    check: "",
    os: "linux",
    arch: "x64",
    runsOn: ["self-hosted", "Linux", "X64", "r3dlex-org"],
    runnerGroup: "r3dlex-org/default",
    access: "public-pr-read-only",
    nativeInventory: { recordedAt: "2026-12-17", host: "runner-x64", tools },
    tools,
  };
  return {
    version: 1,
    repository: "acme/rust-polyglot",
    scheduleCron: "17 3 * * *",
    actions: { checkout: "a".repeat(40) },
    profiles: [
      {
        ...base,
        id: "macos-arm64",
        check: "gates (macos-15)",
        os: "macos",
        arch: "arm64",
        runsOn: ["self-hosted", "macOS", "ARM64", "r3dlex-org"],
      },
      { ...base, id: "linux-x64", check: "gates (ubuntu-24.04)" },
      {
        ...base,
        id: "linux-arm64",
        check: "gates (ubuntu-24.04-arm)",
        arch: "arm64",
        runsOn: ["self-hosted", "Linux", "ARM64", "r3dlex-org"],
      },
    ],
    ...(options.broadMutation
      ? { broadMutation: { canonicalPlatform: "linux-x64", weeklyCron: "0 4 * * 0", nativeBoundaryChecks: true } }
      : {}),
    ...(options.mutationEngines !== undefined ? { mutationEngines: options.mutationEngines } : {}),
  };
}

function writeProfileFile(profile: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "superman-cm-prof-"));
  directories.push(dir);
  const file = join(dir, "profile.json");
  writeFileSync(file, `${JSON.stringify(profile, null, 2)}\n`);
  return file;
}

async function runPolyglotInit(cwd: string, profilePath: string, extra: string[] = []) {
  const previous = process.env.SUPERMAN_APP_ID;
  process.env.SUPERMAN_APP_ID = "123456";
  try {
    return await run(
      [
        "init",
        "--repo-kind",
        "polyglot",
        "--ci-profile",
        profilePath,
        "--approver",
        "octo-approver",
        "--app-slug",
        "acme-agent",
        ...extra,
      ],
      { cwd, host: nodeHost() },
    );
  } finally {
    if (previous === undefined) delete process.env.SUPERMAN_APP_ID;
    else process.env.SUPERMAN_APP_ID = previous;
  }
}

function sliceJob(workflow: string, jobKey: string): string {
  const start = workflow.indexOf(`  ${jobKey}:\n`);
  expect(start).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const nextJob = rest.search(/\n {2}[a-z0-9_-]+:\n/u);
  return nextJob === -1 ? workflow.slice(start) : workflow.slice(start, start + 1 + nextJob);
}

describe("polyglot init cargo-mutants workflow rendering", () => {
  test("renders job-local cargo install step in gates, g6-slow-cargo-mutants, and nightly, and omits it in g6-slow-muex", async () => {
    const cwd = makePolyglotRepo();
    const profilePath = writeProfileFile(
      makeProfile({
        mutationEngines: [
          {
            language: "elixir",
            tool: "muex",
            scope: ["lib/**/*.ex"],
            options: [],
            leg: "linux-arm64",
            normalLane: { budget: 20, p95TargetSeconds: 20, hardSeconds: 60 },
          },
          {
            language: "rust",
            tool: "cargo-mutants",
            scope: ["crates/*/src/**/*.rs"],
            options: [],
            leg: "linux-arm64",
            normalLane: { budget: 25, p95TargetSeconds: 30, hardSeconds: 90 },
          },
        ],
      }),
    );

    expect(await runPolyglotInit(cwd, profilePath)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
    const lock = JSON.parse(readFileSync(join(cwd, "superman.lock.json"), "utf8")) as {
      tools: Record<string, string>;
    };
    expect(lock.tools["cargo-mutants"]).toBe("27.1.0");

    const workflow = readFileSync(join(cwd, CI_WORKFLOW), "utf8");
    const installCmd = 'cargo install --locked --version 27.1.0 cargo-mutants --root "$CARGO_MUTANTS_ROOT"';

    const gatesJob = sliceJob(workflow, "gates");
    expect(gatesJob).toContain("if: matrix.platform == 'linux-arm64'");
    expect(gatesJob).toContain(installCmd);
    expect(gatesJob.indexOf(installCmd)).toBeLessThan(gatesJob.indexOf("- run: superman doctor"));

    const slowCargoJob = sliceJob(workflow, "g6-slow-cargo-mutants");
    expect(slowCargoJob).toContain(installCmd);
    expect(slowCargoJob).not.toContain("if: matrix.platform");
    expect(slowCargoJob.indexOf(installCmd)).toBeLessThan(slowCargoJob.indexOf("- run: superman doctor"));

    const slowMuexJob = sliceJob(workflow, "g6-slow-muex");
    expect(slowMuexJob).not.toContain("cargo install");

    const nightlyJob = sliceJob(workflow, "nightly");
    expect(nightlyJob).toContain("if: matrix.platform == 'linux-arm64'");
    expect(nightlyJob).toContain(installCmd);

    expect(await runPolyglotInit(cwd, profilePath)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  });

  test("renders job-local cargo install step in broad-mutation or broad-mutation-boundary matching target leg", () => {
    const arm64Profile = makeProfile({
      broadMutation: true,
      mutationEngines: [
        { language: "rust", tool: "cargo-mutants", scope: ["src/**/*.rs"], options: [], leg: "linux-arm64" },
      ],
    }) as unknown as CiProfile;
    const arm64Workflow = ciTemplate(arm64Profile);
    expect(sliceJob(arm64Workflow, "broad-mutation")).not.toContain("cargo install");
    const arm64Boundary = sliceJob(arm64Workflow, "broad-mutation-boundary");
    expect(arm64Boundary).toContain("if: matrix.platform == 'linux-arm64'");
    expect(arm64Boundary).toContain("cargo install --locked --version 27.1.0 cargo-mutants");

    const x64Profile = makeProfile({
      broadMutation: true,
      mutationEngines: [
        { language: "rust", tool: "cargo-mutants", scope: ["src/**/*.rs"], options: [], leg: "linux-x64" },
      ],
    }) as unknown as CiProfile;
    const x64Workflow = ciTemplate(x64Profile);
    const x64Canonical = sliceJob(x64Workflow, "broad-mutation");
    expect(x64Canonical).toContain("cargo install --locked --version 27.1.0 cargo-mutants");
    expect(x64Canonical).not.toContain("if: matrix.platform");
    expect(sliceJob(x64Workflow, "broad-mutation-boundary")).not.toContain("cargo install");

    const noRustBroad = makeProfile({ broadMutation: true }) as unknown as CiProfile;
    expect(ciTemplate(noRustBroad)).not.toContain("cargo install");
  });

  test("propagates reviewed cargo-mutants pin from target leg CI profile or existing superman.lock.json", async () => {
    const cwdFromProfile = makePolyglotRepo();
    const rawProfile = makeProfile({
      mutationEngines: [
        { language: "rust", tool: "cargo-mutants", scope: ["src/**/*.rs"], options: [], leg: "linux-arm64" },
      ],
    });
    const profiles = rawProfile.profiles as { id: string; tools: Record<string, string> }[];
    for (const p of profiles) {
      if (p.id === "linux-arm64") p.tools["cargo-mutants"] = "27.2.0";
    }
    const profileWithPin = writeProfileFile(rawProfile);
    expect(await runPolyglotInit(cwdFromProfile, profileWithPin)).toEqual({
      code: 0,
      stdout: "init: ok\n",
      stderr: "",
    });
    expect(readFileSync(join(cwdFromProfile, CI_WORKFLOW), "utf8")).toContain(
      "cargo install --locked --version 27.2.0 cargo-mutants",
    );
    const lockFromProfile = JSON.parse(readFileSync(join(cwdFromProfile, "superman.lock.json"), "utf8")) as {
      tools: Record<string, string>;
    };
    expect(lockFromProfile.tools["cargo-mutants"]).toBe("27.2.0");

    const cwdFromLock = makePolyglotRepo();
    const renderLock = lockTemplate as (options?: Record<string, unknown>) => string;
    writeFileSync(join(cwdFromLock, "superman.lock.json"), renderLock({ cargoMutantsVersion: "27.3.0-rc.1" }));
    const profileNoPin = writeProfileFile(
      makeProfile({
        mutationEngines: [
          { language: "rust", tool: "cargo-mutants", scope: ["src/**/*.rs"], options: [], leg: "linux-arm64" },
        ],
      }),
    );
    expect(await runPolyglotInit(cwdFromLock, profileNoPin, ["--force"])).toEqual({
      code: 0,
      stdout: "init: ok\n",
      stderr: "",
    });
    expect(readFileSync(join(cwdFromLock, CI_WORKFLOW), "utf8")).toContain(
      "cargo install --locked --version 27.3.0-rc.1 cargo-mutants",
    );

    for (const rawLock of ["null", "{}", JSON.stringify({ tools: { "cargo-mutants": 123 } })]) {
      const edgeRepo = makePolyglotRepo();
      writeFileSync(join(edgeRepo, "superman.lock.json"), rawLock);
      expect(await runPolyglotInit(edgeRepo, profileNoPin, ["--force"])).toEqual({
        code: 0,
        stdout: "init: ok\n",
        stderr: "",
      });
      const updatedLock = JSON.parse(readFileSync(join(edgeRepo, "superman.lock.json"), "utf8")) as {
        tools: Record<string, string>;
      };
      expect(updatedLock.tools["cargo-mutants"]).toBe("27.1.0");
    }
  });

  test("omits cargo-mutants install step and lock pin when rust is n/a, only sibling engine is declared, or leg is absent", async () => {
    const naProfile = makeProfile({
      mutationEngines: [{ language: "rust", status: "n/a", reason: "no rust crate" }],
    }) as unknown as CiProfile;
    expect(ciTemplate(naProfile)).not.toContain("cargo install");

    const muexOnlyObj = makeProfile({
      mutationEngines: [{ language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [], leg: "linux-arm64" }],
    });
    expect(ciTemplate(muexOnlyObj as unknown as CiProfile)).not.toContain("cargo install");
    const muexCwd = makePolyglotRepo();
    expect(await runPolyglotInit(muexCwd, writeProfileFile(muexOnlyObj))).toEqual({
      code: 0,
      stdout: "init: ok\n",
      stderr: "",
    });
    const muexLock = JSON.parse(readFileSync(join(muexCwd, "superman.lock.json"), "utf8")) as {
      tools: Record<string, string>;
    };
    expect(muexLock.tools["cargo-mutants"]).toBeUndefined();

    const x64Only = makeProfile({
      mutationEngines: [
        { language: "rust", tool: "cargo-mutants", scope: ["src/**/*.rs"], options: [], leg: "linux-arm64" },
      ],
    }) as unknown as CiProfile;
    const filtered: CiProfile = { ...x64Only, profiles: x64Only.profiles.filter((p) => p.id === "linux-x64") };
    expect(ciTemplate(filtered)).not.toContain("cargo install");
  });
});

describe("cargo-mutants pin validation against injection and drift", () => {
  test.each([
    { label: "shell command separator", pin: "27.1.0; rm -rf /" },
    { label: "YAML newline injection", pin: "27.1.0\n      - run: evil" },
    { label: "command substitution", pin: "$(whoami)" },
    { label: "empty pin string", pin: "" },
    { label: "non-semver word", pin: "latest" },
  ])("ciProfileErrors rejects $label in profile tools and lock tools", ({ pin }) => {
    const profileErrors = ciProfileErrors(
      makeProfile({
        cargoMutantsPin: pin,
        mutationEngines: [
          { language: "rust", tool: "cargo-mutants", scope: ["src/**/*.rs"], options: [], leg: "linux-arm64" },
        ],
      }),
      baseLockTools(),
    );
    expect(profileErrors.some((e) => e.includes("cargo-mutants version must be a strict semver"))).toBe(true);

    const lockErrors = ciProfileErrors(makeProfile({}), { ...baseLockTools(), "cargo-mutants": pin });
    expect(lockErrors.some((e) => e.includes("lock pin for cargo-mutants must be a strict semver"))).toBe(true);
  });

  test("ciProfileErrors accepts matching profile and lock cargo-mutants pins and rejects drift", () => {
    expect(
      ciProfileErrors(makeProfile({ cargoMutantsPin: "27.1.0" }), {
        ...baseLockTools(),
        "cargo-mutants": "27.1.0",
      }),
    ).toEqual([]);
    const errors = ciProfileErrors(makeProfile({ cargoMutantsPin: "27.0.0" }), {
      ...baseLockTools(),
      "cargo-mutants": "27.1.0",
    });
    expect(errors.some((e) => e.includes("cargo-mutants 27.0.0 is not the reviewed 27.1.0"))).toBe(true);
  });

  test("ciTemplate throws on unsafe cargo-mutants pin and init refuses before writing files", async () => {
    const unsafeProfile = makeProfile({
      cargoMutantsPin: "27.1.0; echo pwn",
      mutationEngines: [
        { language: "rust", tool: "cargo-mutants", scope: ["src/**/*.rs"], options: [], leg: "linux-arm64" },
      ],
    }) as unknown as CiProfile;
    expect(() => ciTemplate(unsafeProfile)).toThrow("invalid cargo-mutants pin");

    const cwd = makePolyglotRepo();
    const profilePath = writeProfileFile(unsafeProfile as unknown as Record<string, unknown>);
    const res = await runPolyglotInit(cwd, profilePath);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("cargo-mutants version must be a strict semver");

    const badLockRepo = makePolyglotRepo();
    writeFileSync(
      join(badLockRepo, "superman.lock.json"),
      JSON.stringify({ tools: { "cargo-mutants": "27.1.0; bad" } }),
    );
    const validProfile = writeProfileFile(makeProfile({}));
    const badLockRes = await runPolyglotInit(badLockRepo, validProfile);
    expect(badLockRes.code).toBe(2);
    expect(badLockRes.stderr).toContain("lock pin for cargo-mutants must be a strict semver");
  });
});
