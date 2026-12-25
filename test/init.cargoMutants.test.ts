import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  perPlatformPins?: Partial<Record<"macos-arm64" | "linux-x64" | "linux-arm64", string>>;
  broadMutation?: boolean;
}): Record<string, unknown> {
  const toolsFor = (id: "macos-arm64" | "linux-x64" | "linux-arm64"): Record<string, string> => {
    const pin = options.perPlatformPins ? options.perPlatformPins[id] : options.cargoMutantsPin;
    return {
      ...baseLockTools(),
      ...(pin !== undefined ? { "cargo-mutants": pin } : {}),
    };
  };
  const makeEntry = (
    id: "macos-arm64" | "linux-x64" | "linux-arm64",
    check: string,
    os: "macos" | "linux",
    arch: "x64" | "arm64",
    runsOn: string[],
  ) => {
    const tools = toolsFor(id);
    return {
      id,
      check,
      os,
      arch,
      runsOn,
      runnerGroup: "r3dlex-org/default",
      access: "public-pr-read-only",
      nativeInventory: { recordedAt: "2026-12-17", host: `runner-${id}`, tools },
      tools,
    };
  };
  return {
    version: 1,
    repository: "acme/rust-polyglot",
    scheduleCron: "17 3 * * *",
    actions: { checkout: "a".repeat(40) },
    profiles: [
      makeEntry("macos-arm64", "gates (macos-15)", "macos", "arm64", ["self-hosted", "macOS", "ARM64", "r3dlex-org"]),
      makeEntry("linux-x64", "gates (ubuntu-24.04)", "linux", "x64", ["self-hosted", "Linux", "X64", "r3dlex-org"]),
      makeEntry("linux-arm64", "gates (ubuntu-24.04-arm)", "linux", "arm64", [
        "self-hosted",
        "Linux",
        "ARM64",
        "r3dlex-org",
      ]),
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

const RUST_ENGINE_ARM64 = {
  language: "rust",
  tool: "cargo-mutants",
  scope: ["src/**/*.rs"],
  options: [],
  leg: "linux-arm64",
};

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
    expect(gatesJob.indexOf(installCmd)).toBeLessThan(gatesJob.indexOf("- run: exec superman doctor"));

    const slowCargoJob = sliceJob(workflow, "g6-slow-cargo-mutants");
    expect(slowCargoJob).toContain(installCmd);
    expect(slowCargoJob).not.toContain("if: matrix.platform");
    expect(slowCargoJob.indexOf(installCmd)).toBeLessThan(slowCargoJob.indexOf("- run: exec superman doctor"));

    const slowMuexJob = sliceJob(workflow, "g6-slow-muex");
    expect(slowMuexJob).not.toContain("cargo install");

    const nightlyJob = sliceJob(workflow, "nightly");
    expect(nightlyJob).toContain("if: matrix.platform == 'linux-arm64'");
    expect(nightlyJob).toContain(installCmd);
  });

  test("polyglot init with cargo-mutants exits 0 idempotently on immediate rerun", async () => {
    const cwd = makePolyglotRepo();
    const profilePath = writeProfileFile(makeProfile({ mutationEngines: [RUST_ENGINE_ARM64] }));
    expect(await runPolyglotInit(cwd, profilePath)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
    expect(await runPolyglotInit(cwd, profilePath)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  });

  test("renders cargo install only in broad-mutation-boundary when cargo-mutants targets linux-arm64", () => {
    const arm64Profile = makeProfile({
      broadMutation: true,
      mutationEngines: [RUST_ENGINE_ARM64],
    }) as unknown as CiProfile;
    const arm64Workflow = ciTemplate(arm64Profile);
    expect(sliceJob(arm64Workflow, "broad-mutation")).not.toContain("cargo install");
    const arm64Boundary = sliceJob(arm64Workflow, "broad-mutation-boundary");
    expect(arm64Boundary).toContain("if: matrix.platform == 'linux-arm64'");
    expect(arm64Boundary).toContain("cargo install --locked --version 27.1.0 cargo-mutants");
  });

  test("renders cargo install only in canonical broad-mutation when cargo-mutants targets linux-x64", () => {
    const x64Profile = makeProfile({
      broadMutation: true,
      mutationEngines: [{ ...RUST_ENGINE_ARM64, leg: "linux-x64" }],
    }) as unknown as CiProfile;
    const x64Workflow = ciTemplate(x64Profile);
    const x64Canonical = sliceJob(x64Workflow, "broad-mutation");
    expect(x64Canonical).toContain("cargo install --locked --version 27.1.0 cargo-mutants");
    expect(x64Canonical).not.toContain("if: matrix.platform");
    expect(sliceJob(x64Workflow, "broad-mutation-boundary")).not.toContain("cargo install");
  });

  test("omits cargo install in broad-mutation workflow when no cargo-mutants engine is declared", () => {
    const noRustBroad = makeProfile({ broadMutation: true }) as unknown as CiProfile;
    expect(ciTemplate(noRustBroad)).not.toContain("cargo install");
  });

  test("propagates reviewed cargo-mutants pin from target leg CI profile into lockfile and workflow", async () => {
    const cwd = makePolyglotRepo();
    const profilePath = writeProfileFile(
      makeProfile({
        perPlatformPins: { "linux-arm64": "27.2.0" },
        mutationEngines: [RUST_ENGINE_ARM64],
      }),
    );
    expect(await runPolyglotInit(cwd, profilePath)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
    expect(readFileSync(join(cwd, CI_WORKFLOW), "utf8")).toContain(
      "cargo install --locked --version 27.2.0 cargo-mutants",
    );
    const lock = JSON.parse(readFileSync(join(cwd, "superman.lock.json"), "utf8")) as {
      tools: Record<string, string>;
    };
    expect(lock.tools["cargo-mutants"]).toBe("27.2.0");
  });

  test("propagates reviewed cargo-mutants pin from existing superman.lock.json into workflow", async () => {
    const cwd = makePolyglotRepo();
    const renderLock = lockTemplate as (options?: Record<string, unknown>) => string;
    writeFileSync(join(cwd, "superman.lock.json"), renderLock({ cargoMutantsVersion: "27.3.0-rc.1" }));
    const profilePath = writeProfileFile(makeProfile({ mutationEngines: [RUST_ENGINE_ARM64] }));
    expect(await runPolyglotInit(cwd, profilePath, ["--force"])).toEqual({
      code: 0,
      stdout: "init: ok\n",
      stderr: "",
    });
    expect(readFileSync(join(cwd, CI_WORKFLOW), "utf8")).toContain(
      "cargo install --locked --version 27.3.0-rc.1 cargo-mutants",
    );
  });

  test.each([
    { label: "JSON null", rawLock: "null" },
    { label: "missing tools object", rawLock: "{}" },
    { label: "non-string cargo-mutants entry", rawLock: JSON.stringify({ tools: { "cargo-mutants": 123 } }) },
  ])("falls back to default 27.1.0 pin when existing lockfile has $label", async ({ rawLock }) => {
    const cwd = makePolyglotRepo();
    writeFileSync(join(cwd, "superman.lock.json"), rawLock);
    const profilePath = writeProfileFile(makeProfile({ mutationEngines: [RUST_ENGINE_ARM64] }));
    expect(await runPolyglotInit(cwd, profilePath, ["--force"])).toEqual({
      code: 0,
      stdout: "init: ok\n",
      stderr: "",
    });
    const updatedLock = JSON.parse(readFileSync(join(cwd, "superman.lock.json"), "utf8")) as {
      tools: Record<string, string>;
    };
    expect(updatedLock.tools["cargo-mutants"]).toBe("27.1.0");
  });

  test("omits cargo install step when rust language is declared n/a", () => {
    const naProfile = makeProfile({
      mutationEngines: [{ language: "rust", status: "n/a", reason: "no rust crate" }],
    }) as unknown as CiProfile;
    expect(ciTemplate(naProfile)).not.toContain("cargo install");
  });

  test("omits cargo install step and lock pin when only a sibling mutation engine is declared", async () => {
    const muexOnlyObj = makeProfile({
      mutationEngines: [{ language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [], leg: "linux-arm64" }],
    });
    expect(ciTemplate(muexOnlyObj as unknown as CiProfile)).not.toContain("cargo install");
    const cwd = makePolyglotRepo();
    expect(await runPolyglotInit(cwd, writeProfileFile(muexOnlyObj))).toEqual({
      code: 0,
      stdout: "init: ok\n",
      stderr: "",
    });
    const lock = JSON.parse(readFileSync(join(cwd, "superman.lock.json"), "utf8")) as {
      tools: Record<string, string>;
    };
    expect(lock.tools["cargo-mutants"]).toBeUndefined();
  });

  test("omits cargo install step when target leg platform is absent from profile", () => {
    const x64Only = makeProfile({ mutationEngines: [RUST_ENGINE_ARM64] }) as unknown as CiProfile;
    const filtered: CiProfile = { ...x64Only, profiles: x64Only.profiles.filter((p) => p.id === "linux-x64") };
    expect(ciTemplate(filtered)).not.toContain("cargo install");
  });
});

describe("cargo-mutants pin validation against injection and drift", () => {
  const UNSAFE_PINS = [
    { label: "shell command separator", pin: "27.1.0; rm -rf /" },
    { label: "YAML newline injection", pin: "27.1.0\n      - run: evil" },
    { label: "command substitution", pin: "$(whoami)" },
    { label: "empty pin string", pin: "" },
    { label: "non-semver word", pin: "latest" },
  ];

  test.each(UNSAFE_PINS)("ciProfileErrors rejects $label in profile tools", ({ pin }) => {
    const profileErrors = ciProfileErrors(
      makeProfile({ cargoMutantsPin: pin, mutationEngines: [RUST_ENGINE_ARM64] }),
      baseLockTools(),
    );
    expect(profileErrors.some((e) => e.includes("cargo-mutants version must be a strict semver"))).toBe(true);
  });

  test.each(UNSAFE_PINS)("ciProfileErrors rejects $label in lock tools", ({ pin }) => {
    const lockErrors = ciProfileErrors(makeProfile({}), { ...baseLockTools(), "cargo-mutants": pin });
    expect(lockErrors.some((e) => e.includes("lock pin for cargo-mutants must be a strict semver"))).toBe(true);
  });

  test("ciProfileErrors accepts matching profile and lock cargo-mutants pins", () => {
    expect(
      ciProfileErrors(makeProfile({ cargoMutantsPin: "27.1.0" }), {
        ...baseLockTools(),
        "cargo-mutants": "27.1.0",
      }),
    ).toEqual([]);
  });

  test("ciProfileErrors rejects drift between profile and lock cargo-mutants pins without duplicate conflict error", () => {
    const errors = ciProfileErrors(
      makeProfile({
        perPlatformPins: { "linux-arm64": "27.1.0", "linux-x64": "27.0.0" },
        mutationEngines: [RUST_ENGINE_ARM64],
      }),
      {
        ...baseLockTools(),
        "cargo-mutants": "27.1.0",
      },
    );
    expect(errors.some((e) => e.includes("cargo-mutants 27.0.0 is not the reviewed 27.1.0"))).toBe(true);
    expect(errors.some((e) => e.includes("conflicts with"))).toBe(false);
  });

  test.each([
    { label: "invalid non-semver string", value: "latest" as unknown },
    { label: "non-string array", value: ["27.2.0"] as unknown },
  ])(
    "ciProfileErrors omits duplicate conflict error when a platform declares $label cargo-mutants pin",
    ({ value }) => {
      const profile = makeProfile({
        perPlatformPins: { "linux-arm64": "27.1.0" },
        mutationEngines: [RUST_ENGINE_ARM64],
      });
      const profiles = profile.profiles as { id: string; tools: Record<string, unknown> }[];
      const x64 = profiles.find((p) => p.id === "linux-x64");
      if (x64) x64.tools["cargo-mutants"] = value;
      const errors = ciProfileErrors(profile, baseLockTools());
      expect(errors.some((e) => e.includes("must be a strict semver"))).toBe(true);
      expect(errors.some((e) => e.includes("conflicts with"))).toBe(false);
    },
  );

  test.each([
    {
      label: "declared Rust engine",
      mutationEngines: [RUST_ENGINE_ARM64] as unknown[] | undefined,
      perPlatformPins: { "linux-arm64": "27.2.0", "linux-x64": "27.0.0" },
      expected: "linux-x64: cargo-mutants 27.0.0 conflicts with 27.2.0",
    },
    {
      label: "no declared Rust engine",
      mutationEngines: undefined as unknown[] | undefined,
      perPlatformPins: { "linux-x64": "27.2.0", "linux-arm64": "27.0.0" },
      expected: "linux-arm64: cargo-mutants 27.0.0 conflicts with 27.2.0",
    },
  ])(
    "ciProfileErrors rejects conflicting per-platform cargo-mutants pins with $label when lockfile pin is absent",
    ({ mutationEngines, perPlatformPins, expected }) => {
      const errors = ciProfileErrors(
        makeProfile({
          perPlatformPins,
          mutationEngines,
        }),
        baseLockTools(),
      );
      expect(errors.some((e) => e.includes(expected))).toBe(true);
    },
  );

  test("ciProfileErrors returns structured errors without throwing when mutationEngines contains non-object entries", () => {
    const errors = ciProfileErrors(
      makeProfile({
        perPlatformPins: { "linux-x64": "27.2.0" },
        mutationEngines: [null, "rust"],
      }),
      baseLockTools(),
    );
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.includes("mutationEngines[0]"))).toBe(true);
  });

  test("ciProfileErrors rejects non-target platform cargo-mutants pin disagreeing with default effective pin on initial init", () => {
    const errors = ciProfileErrors(
      makeProfile({
        perPlatformPins: { "linux-x64": "27.2.0" },
        mutationEngines: [RUST_ENGINE_ARM64],
      }),
      baseLockTools(),
    );
    expect(errors.some((e) => e.includes("linux-x64: cargo-mutants 27.2.0 conflicts with 27.1.0"))).toBe(true);
  });

  test("ciProfileErrors accepts non-target platform pin matching default effective pin when target leg omits it", () => {
    const errors = ciProfileErrors(
      makeProfile({
        perPlatformPins: { "linux-x64": "27.1.0" },
        mutationEngines: [RUST_ENGINE_ARM64],
      }),
      baseLockTools(),
    );
    expect(errors).toEqual([]);
  });

  test("init exits 2 and writes no workflow or lockfile when per-platform cargo-mutants pins conflict", async () => {
    const cwd = makePolyglotRepo();
    const profilePath = writeProfileFile(
      makeProfile({
        perPlatformPins: { "linux-arm64": "27.2.0", "linux-x64": "27.0.0" },
        mutationEngines: [RUST_ENGINE_ARM64],
      }),
    );
    const res = await runPolyglotInit(cwd, profilePath);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("cargo-mutants 27.0.0 conflicts with 27.2.0");
    expect(existsSync(join(cwd, CI_WORKFLOW))).toBe(false);
    expect(existsSync(join(cwd, "superman.lock.json"))).toBe(false);
  });

  test("init exits 2 without writing files when superman.config.json declares cargo-mutants and non-target profile pin disagrees with resolved pin", async () => {
    const cwd = makePolyglotRepo();
    writeFileSync(
      join(cwd, "superman.config.json"),
      JSON.stringify({ gates: { mutation: { engines: [RUST_ENGINE_ARM64] } } }),
    );
    const profilePath = writeProfileFile(
      makeProfile({
        perPlatformPins: { "linux-x64": "27.2.0" },
      }),
    );
    const res = await runPolyglotInit(cwd, profilePath);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("init: ci profile: linux-x64: cargo-mutants 27.2.0 is not the reviewed 27.1.0");
    expect(existsSync(join(cwd, CI_WORKFLOW))).toBe(false);
    expect(existsSync(join(cwd, "superman.lock.json"))).toBe(false);
  });

  test("ciTemplate throws invalid cargo-mutants pin error on unsafe pin", () => {
    const unsafeProfile = makeProfile({
      cargoMutantsPin: "27.1.0; echo pwn",
      mutationEngines: [RUST_ENGINE_ARM64],
    }) as unknown as CiProfile;
    expect(() => ciTemplate(unsafeProfile)).toThrow("invalid cargo-mutants pin");
  });

  test("init exits 2 on unsafe profile cargo-mutants pin without writing workflow or lockfile", async () => {
    const cwd = makePolyglotRepo();
    const profilePath = writeProfileFile(
      makeProfile({
        cargoMutantsPin: "27.1.0; echo pwn",
        mutationEngines: [RUST_ENGINE_ARM64],
      }),
    );
    const res = await runPolyglotInit(cwd, profilePath);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("cargo-mutants version must be a strict semver");
    expect(existsSync(join(cwd, CI_WORKFLOW))).toBe(false);
    expect(existsSync(join(cwd, "superman.lock.json"))).toBe(false);
  });

  test("init exits 2 on unsafe existing lockfile cargo-mutants pin without modifying lockfile or writing workflow", async () => {
    const cwd = makePolyglotRepo();
    const badLockText = JSON.stringify({ tools: { "cargo-mutants": "27.1.0; bad" } });
    writeFileSync(join(cwd, "superman.lock.json"), badLockText);
    const profilePath = writeProfileFile(makeProfile({}));
    const res = await runPolyglotInit(cwd, profilePath);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("lock pin for cargo-mutants must be a strict semver");
    expect(readFileSync(join(cwd, "superman.lock.json"), "utf8")).toBe(badLockText);
    expect(existsSync(join(cwd, CI_WORKFLOW))).toBe(false);
  });
});
