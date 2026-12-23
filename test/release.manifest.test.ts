import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { SHA256_HEX, sha256Hex } from "../src/core/hash.ts";
import {
  assertSafeRelPath,
  isSafeSingleFilename,
  OVERLAY_SHA256,
  requireStringArray,
  sameStringArray,
} from "../src/release/common.ts";
import {
  assertNoForbiddenFlags,
  buildEnvILaunchArgv,
  buildNeutralizedEnv,
  loadReleasePolicy,
  RELEASE_ASSETS_SCHEMA,
  RELEASE_PLATFORMS,
  RELEASE_PROVENANCE_SCHEMA,
  ReleasePolicyError,
  type ReleaseStartupNeutralization,
} from "../src/release/manifest.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_MANIFESTS = (
  JSON.parse(readFileSync(join(REPO_ROOT, ".superman/release/manifest.json"), "utf8")) as {
    toolchain: { runtimeManifests: { config: string; capabilities: string; env: string; declaration: string } };
  }
).toolchain.runtimeManifests;
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function clonePolicyFixture(): string {
  const root = makeTempDir("superman-policy-fixture-");
  const files = [
    ".superman/release/manifest.json",
    ".superman/ci/tool-assets.json",
    RUNTIME_MANIFESTS.config,
    RUNTIME_MANIFESTS.capabilities,
    RUNTIME_MANIFESTS.env,
    RUNTIME_MANIFESTS.declaration,
  ];
  for (const rel of files) {
    const dest = join(root, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(REPO_ROOT, rel), dest);
  }
  return root;
}

function mutateJson(root: string, rel: string, mutate: (obj: Record<string, unknown>) => void): void {
  const full = join(root, rel);
  const parsed = JSON.parse(readFileSync(full, "utf8")) as Record<string, unknown>;
  mutate(parsed);
  writeFileSync(full, `${JSON.stringify(parsed, null, 2)}\n`);
}

function rehashRuntimeManifestInToolAssets(root: string, rel: string): void {
  const digest = sha256Hex(readFileSync(join(root, rel)));
  mutateJson(root, ".superman/ci/tool-assets.json", (assets: Record<string, unknown>) => {
    const deno = assets.deno as { digests: Array<{ path: string; sha256: string }> };
    for (const item of deno.digests) {
      if (item.path === rel) item.sha256 = digest;
    }
  });
}

test("loadReleasePolicy loads the adopted manifest, tool-assets, and 4 runtime manifests unchanged", () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  expect(policy.manifest.schema).toBe(RELEASE_ASSETS_SCHEMA);
  expect(policy.manifest.version).toBe(1);
  expect(policy.manifest.product.license).toBe("MIT");
  expect(policy.manifest.distribution.npmDistribution).toBe(false);
  expect(policy.manifest.distribution.jsrDistribution).toBe(false);
  expect(policy.manifest.distribution.nodeFallback).toBe(false);
  expect(policy.manifest.distribution.controlledHookRequiresDeno).toBe(true);
  expect(policy.manifest.distribution.externalGateToolsRequired).toBe(true);
  expect(policy.manifest.distribution.uploadWorkflowInstalled).toBe(false);
  expect(policy.manifest.distribution.signing.claimed).toBe(false);
  expect(policy.manifest.distribution.byteReproducibility.claimed).toBe(false);
  expect(policy.manifest.allowlist.platformArchive.embeddedVfsReplacesOnDiskHarnessFiles).toBe(false);
  expect(policy.manifest.allowlist.overlaySkills.upstreamPocockVendored).toBe(false);
  expect(policy.manifest.allowlist.pathSafety.forbidSymlinks).toBe(true);
  expect(policy.manifest.allowlist.pathSafety.forbidTraversal).toBe(true);
  expect(policy.manifest.allowlist.pathSafety.forbidBackslashes).toBe(true);
  expect(policy.manifest.compileRecipe.requireVerifiedDenortDigest).toBe(true);
  expect(policy.manifest.compileRecipe.forbidCompileTimeDownload).toBe(true);
  expect(policy.manifest.compileRecipe.noDevModulesEmbedded).toBe(true);
  expect(policy.manifest.compileRecipe.startupNeutralization.neutralizedBeforeDenoEntry).toBe(true);
  expect(policy.manifest.compileRecipe.capabilities).toMatchObject({
    profileRef: "forgeCli",
    blanketGrantForbidden: true,
    allowRead: true,
    allowWrite: true,
    allowEnv: true,
    allowRun: true,
    allowNet: ["api.github.com"],
    allowFfi: false,
    allowSys: false,
    allowImport: false,
    claimsRepositoryLeastPrivilege: false,
    claimsFilesystemSandbox: false,
    claimsSubprocessSandbox: false,
    fixedCompileTimeCeiling: true,
  });
  expect(policy.manifest.sourceLaunch.requiresProvisionedDeno).toBe(true);
  expect(policy.manifest.sourceLaunch.startupNeutralization.neutralizedBeforeDenoEntry).toBe(true);
  expect(policy.manifest.provenanceSchema.schema).toBe(RELEASE_PROVENANCE_SCHEMA);
  expect(policy.manifest.provenanceSchema.uploadAuthorityInBuildJobs).toBe(false);
  expect(policy.manifestSha256).toBe(sha256Hex(readFileSync(join(REPO_ROOT, ".superman/release/manifest.json"))));
  expect(policy.toolAssetsSha256).toBe(sha256Hex(readFileSync(join(REPO_ROOT, ".superman/ci/tool-assets.json"))));
  expect(Object.keys(policy.runtimeManifestDigests)).toEqual(["capabilities", "config", "declaration", "env"]);
  expect(policy.manifest.targets.map((t: { platform: string }) => t.platform)).toEqual([...RELEASE_PLATFORMS]);
  for (const platform of RELEASE_PLATFORMS) {
    expect(policy.targetsByPlatform[platform].platform).toBe(platform);
  }
  expect(policy.targetsByPlatform["darwin-arm64"].signingAndQuarantineNote).toContain("macOS");
  expect(policy.targetsByPlatform["linux-x64"].signingAndQuarantineNote).toBeUndefined();
});

test("assertSafeRelPath and file-integrity checks reject missing, corrupt, non-object, and symlinked policy files", () => {
  for (const bad of ["", "/abs", "a\\b", "a\0b", "a\nb", "a//b", "./a", "a/../b"]) {
    expect(() => assertSafeRelPath(bad, "test")).toThrow("unsafe relative path");
  }
  expect(assertSafeRelPath("a/b/c.json", "test")).toEqual(["a", "b", "c.json"]);
  expect(SHA256_HEX.test("a".repeat(64))).toBe(true);
  expect(SHA256_HEX.test(`x${"a".repeat(64)}`)).toBe(false);
  expect(SHA256_HEX.test(`${"a".repeat(64)}x`)).toBe(false);
  expect(() => requireStringArray([123], "arr")).toThrow("non-empty array of non-empty strings");
  expect(() => requireStringArray([["a"]], "arr")).toThrow("non-empty array of non-empty strings");
  expect(() => requireStringArray(["ok", 123], "arr")).toThrow("non-empty array of non-empty strings");
  expect(() => requireStringArray(["ok", ""], "arr")).toThrow("non-empty array of non-empty strings");
  expect(sameStringArray(["a", "b"], ["a", "c"])).toBe(false);
  expect(sameStringArray(["a", "b"], ["a", "b"])).toBe(true);

  const missingDir = makeTempDir("superman-empty-policy-");
  expect(() => loadReleasePolicy(missingDir)).toThrow("missing policy directory");

  const missingFile = clonePolicyFixture();
  rmSync(join(missingFile, ".superman/release/manifest.json"));
  expect(() => loadReleasePolicy(missingFile)).toThrow("missing required release policy file");

  const invalidJson = clonePolicyFixture();
  writeFileSync(join(invalidJson, ".superman/release/manifest.json"), "{bad");
  expect(() => loadReleasePolicy(invalidJson)).toThrow("invalid JSON");

  const arrayJson = clonePolicyFixture();
  writeFileSync(join(arrayJson, ".superman/release/manifest.json"), "[]\n");
  expect(() => loadReleasePolicy(arrayJson)).toThrow("must be a JSON object");

  const symlinkFile = clonePolicyFixture();
  const realManifest = join(makeTempDir("superman-outside-"), "manifest.json");
  cpSync(join(REPO_ROOT, ".superman/release/manifest.json"), realManifest);
  rmSync(join(symlinkFile, ".superman/release/manifest.json"));
  symlinkSync(realManifest, join(symlinkFile, ".superman/release/manifest.json"));
  expect(() => loadReleasePolicy(symlinkFile)).toThrow("symlink");

  const symlinkDir = clonePolicyFixture();
  const outsideRelease = makeTempDir("superman-outside-rel-");
  cpSync(join(REPO_ROOT, ".superman/release/manifest.json"), join(outsideRelease, "manifest.json"));
  rmSync(join(symlinkDir, ".superman/release"), { recursive: true, force: true });
  symlinkSync(outsideRelease, join(symlinkDir, ".superman/release"));
  expect(() => loadReleasePolicy(symlinkDir)).toThrow("symlink");
});

test("loadReleasePolicy fails closed on top-level, product, distribution, toolchain, and provenance incompatibilities", () => {
  const cases: Array<[string, (obj: Record<string, unknown>) => void, string]> = [
    [
      "wrong schema",
      (m: Record<string, unknown>) => {
        m.schema = "other/1";
      },
      "unsupported release manifest schema",
    ],
    [
      "wrong version",
      (m: Record<string, unknown>) => {
        m.version = 2;
      },
      "unsupported release manifest version",
    ],
    [
      "non-object product",
      (m: Record<string, unknown>) => {
        m.product = null;
      },
      "product must be an object",
    ],
    [
      "non-MIT license",
      (m: Record<string, unknown>) => {
        (m.product as Record<string, unknown>).license = "Apache-2.0";
      },
      "product.license must be MIT",
    ],
    [
      "licenseFile path traversal",
      (m: Record<string, unknown>) => {
        (m.product as Record<string, unknown>).licenseFile = "../../outside/LICENSE";
      },
      "unsafe relative path",
    ],
    [
      "licenseFile non-LICENSE filename",
      (m: Record<string, unknown>) => {
        (m.product as Record<string, unknown>).licenseFile = "NOTICE";
      },
      "product.licenseFile must be LICENSE",
    ],
    [
      "empty product name",
      (m: Record<string, unknown>) => {
        (m.product as Record<string, unknown>).name = "";
      },
      "product.name must be a non-empty string",
    ],
    [
      "missing channel",
      (m: Record<string, unknown>) => {
        (m.distribution as Record<string, unknown>).channels = ["github-release-source"];
      },
      "distribution.channels must declare",
    ],
    [
      "empty channels",
      (m: Record<string, unknown>) => {
        (m.distribution as Record<string, unknown>).channels = [];
      },
      "non-empty array",
    ],
    [
      "npmDistribution true",
      (m: Record<string, unknown>) => {
        (m.distribution as Record<string, unknown>).npmDistribution = true;
      },
      "npmDistribution must be false",
    ],
    [
      "signing claimed",
      (m: Record<string, unknown>) => {
        ((m.distribution as Record<string, unknown>).signing as Record<string, unknown>).claimed = true;
      },
      "signing.claimed must be false",
    ],
    [
      "byteRepro claimed",
      (m: Record<string, unknown>) => {
        ((m.distribution as Record<string, unknown>).byteReproducibility as Record<string, unknown>).claimed = true;
      },
      "byteReproducibility.claimed must be false",
    ],
    [
      "deno status candidate",
      (m: Record<string, unknown>) => {
        ((m.toolchain as Record<string, unknown>).deno as Record<string, unknown>).status = "candidate";
      },
      "toolchain.deno.status must be accepted",
    ],
    [
      "deno channel canary",
      (m: Record<string, unknown>) => {
        ((m.toolchain as Record<string, unknown>).deno as Record<string, unknown>).channel = "canary";
      },
      "toolchain.deno.channel must be stable",
    ],
    [
      "bad provenance schema",
      (m: Record<string, unknown>) => {
        (m.provenanceSchema as Record<string, unknown>).schema = "bad/1";
      },
      "unsupported provenanceSchema.schema",
    ],
    [
      "upload authority true",
      (m: Record<string, unknown>) => {
        (m.provenanceSchema as Record<string, unknown>).uploadAuthorityInBuildJobs = true;
      },
      "uploadAuthorityInBuildJobs must be false",
    ],
  ];

  for (const [label, mutate, expectedMsg] of cases) {
    const root = clonePolicyFixture();
    mutateJson(root, ".superman/release/manifest.json", mutate);
    expect(() => loadReleasePolicy(root), label).toThrow(expectedMsg);
  }
});

test("loadReleasePolicy fails closed on target schema, tool-assets pin, and runtime manifest digest drift", () => {
  const badTargetsType = clonePolicyFixture();
  mutateJson(badTargetsType, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
    m.targets = {};
  });
  expect(() => loadReleasePolicy(badTargetsType)).toThrow("targets must be an array");

  const unsupportedTarget = clonePolicyFixture();
  mutateJson(unsupportedTarget, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
    ((m.targets as Record<string, unknown>[])[0] as Record<string, unknown>).platform = "win32-x64";
  });
  expect(() => loadReleasePolicy(unsupportedTarget)).toThrow("unsupported release target platform");

  const dupTarget = clonePolicyFixture();
  mutateJson(dupTarget, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
    const list = m.targets as Record<string, unknown>[];
    list.push({ ...(list[0] as Record<string, unknown>) });
  });
  expect(() => loadReleasePolicy(dupTarget)).toThrow("duplicate release target platform");

  const missingTarget = clonePolicyFixture();
  mutateJson(missingTarget, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
    m.targets = (m.targets as unknown[]).slice(0, 2);
  });
  expect(() => loadReleasePolicy(missingTarget)).toThrow("missing required target: linux-arm64");

  const badDigestFormat = clonePolicyFixture();
  mutateJson(badDigestFormat, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
    (((m.targets as Record<string, unknown>[])[0] as Record<string, unknown>).deno as Record<string, unknown>).sha256 =
      "not-hex";
  });
  expect(() => loadReleasePolicy(badDigestFormat)).toThrow("64-character lowercase hex digest");

  const mismatchedPin = clonePolicyFixture();
  mutateJson(mismatchedPin, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
    (
      ((m.targets as Record<string, unknown>[])[0] as Record<string, unknown>).deno as Record<string, unknown>
    ).binarySha256 = "f".repeat(64);
  });
  expect(() => loadReleasePolicy(mismatchedPin)).toThrow("digests disagree with tool-assets.json");

  const mismatchedUrl = clonePolicyFixture();
  mutateJson(mismatchedUrl, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
    (((m.targets as Record<string, unknown>[])[0] as Record<string, unknown>).deno as Record<string, unknown>).url =
      "https://example.invalid/deno.zip";
  });
  expect(() => loadReleasePolicy(mismatchedUrl)).toThrow("digests disagree with tool-assets.json");

  const mismatchedArchiveSha = clonePolicyFixture();
  mutateJson(mismatchedArchiveSha, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
    (((m.targets as Record<string, unknown>[])[0] as Record<string, unknown>).deno as Record<string, unknown>).sha256 =
      "e".repeat(64);
  });
  expect(() => loadReleasePolicy(mismatchedArchiveSha)).toThrow("digests disagree with tool-assets.json");

  const candidateTool = clonePolicyFixture();
  mutateJson(candidateTool, ".superman/ci/tool-assets.json", (a: Record<string, unknown>) => {
    (a.denort as Record<string, unknown>).status = "candidate";
  });
  expect(() => loadReleasePolicy(candidateTool)).toThrow("tool-assets admission failed");

  const invalidToolAssets = clonePolicyFixture();
  mutateJson(invalidToolAssets, ".superman/ci/tool-assets.json", (a: Record<string, unknown>) => {
    (a.deno as Record<string, unknown>).version = "";
  });
  expect(() => loadReleasePolicy(invalidToolAssets)).toThrow("tool-assets.json validation failed");

  const versionMismatchTool = clonePolicyFixture();
  mutateJson(versionMismatchTool, ".superman/ci/tool-assets.json", (a: Record<string, unknown>) => {
    (a.denort as Record<string, unknown>).version = "2.9.10";
  });
  expect(() => loadReleasePolicy(versionMismatchTool)).toThrow("disagrees with manifest");

  const missingDigests = clonePolicyFixture();
  mutateJson(missingDigests, ".superman/ci/tool-assets.json", (a: Record<string, unknown>) => {
    (a.deno as Record<string, unknown>).digests = null;
  });
  expect(() => loadReleasePolicy(missingDigests)).toThrow("deno.digests must be an array");

  const tamperedRuntime = clonePolicyFixture();
  mutateJson(tamperedRuntime, RUNTIME_MANIFESTS.config, (c: Record<string, unknown>) => {
    c.denoVersion = "2.9.7";
  });
  expect(() => loadReleasePolicy(tamperedRuntime)).toThrow("runtime manifest digest mismatch");
});

test("loadReleasePolicy rejects runtime-config denoVersion disagreement even when tool-assets digest is rehashed", () => {
  const tamperedRuntime = clonePolicyFixture();
  mutateJson(tamperedRuntime, RUNTIME_MANIFESTS.config, (c: Record<string, unknown>) => {
    c.denoVersion = "2.9.7";
  });
  rehashRuntimeManifestInToolAssets(tamperedRuntime, RUNTIME_MANIFESTS.config);
  expect(() => loadReleasePolicy(tamperedRuntime)).toThrow("runtime-config.json denoVersion disagrees");
});

test("loadReleasePolicy enforces compile capabilities, env -i startup neutralization, and compileRecipe/sourceLaunch parity", () => {
  const cases: Array<[string, (root: string) => void, string]> = [
    [
      "wrong capability profileRef",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          ((m.compileRecipe as Record<string, unknown>).capabilities as Record<string, unknown>).profileRef =
            "bootstrap";
        }),
      "unsupported capability profile",
    ],
    [
      "capabilities allowRead mismatch",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          ((m.compileRecipe as Record<string, unknown>).capabilities as Record<string, unknown>).allowRead = false;
        }),
      "capabilities.allowRead must be true",
    ],
    [
      "capabilities allowWrite mismatch",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          ((m.compileRecipe as Record<string, unknown>).capabilities as Record<string, unknown>).allowWrite = false;
        }),
      "capabilities.allowWrite must be true",
    ],
    [
      "capabilities allowEnv mismatch",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          ((m.compileRecipe as Record<string, unknown>).capabilities as Record<string, unknown>).allowEnv = false;
        }),
      "capabilities.allowEnv must be true",
    ],
    [
      "capabilities allowRun mismatch",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          ((m.compileRecipe as Record<string, unknown>).capabilities as Record<string, unknown>).allowRun = false;
        }),
      "capabilities.allowRun must be true",
    ],
    [
      "runtime-capabilities allowNet disagrees with manifest",
      (r: string) => {
        mutateJson(r, RUNTIME_MANIFESTS.capabilities, (c: Record<string, unknown>) => {
          ((c.profiles as Record<string, unknown>).forgeCli as Record<string, unknown>).allowNet = ["other.example"];
        });
        rehashRuntimeManifestInToolAssets(r, RUNTIME_MANIFESTS.capabilities);
      },
      "capabilities.allowNet must be exactly [api.github.com]",
    ],
    [
      "wrong allowNet host",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          ((m.compileRecipe as Record<string, unknown>).capabilities as Record<string, unknown>).allowNet = [
            "evil.example",
          ];
        }),
      "capabilities.allowNet must be exactly [api.github.com]",
    ],
    [
      "missing allow-net flag",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          ((m.compileRecipe as Record<string, unknown>).capabilities as Record<string, unknown>).permissionFlags = [
            "--allow-read",
          ];
        }),
      "exact approved Q23 forgeCli flag set",
    ],
    [
      "blanket --allow-net in permissionFlags",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          ((m.compileRecipe as Record<string, unknown>).capabilities as Record<string, unknown>).permissionFlags = [
            "--allow-read",
            "--allow-write",
            "--allow-env",
            "--allow-run",
            "--allow-net",
          ];
        }),
      "unapproved network capability",
    ],
    [
      "evil host --allow-net=evil.com in permissionFlags",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          ((m.compileRecipe as Record<string, unknown>).capabilities as Record<string, unknown>).permissionFlags = [
            "--allow-read",
            "--allow-write",
            "--allow-env",
            "--allow-run",
            "--allow-net=evil.com",
          ];
        }),
      "unapproved network capability",
    ],
    [
      "stripping --allow-ffi from forbiddenFlags fails closed",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          const caps = (m.compileRecipe as Record<string, unknown>).capabilities as Record<string, unknown>;
          caps.forbiddenFlags = (caps.forbiddenFlags as string[]).filter((f: string) => f !== "--allow-ffi");
          caps.permissionFlags = [...(caps.permissionFlags as string[]), "--allow-ffi"];
        }),
      "missing mandatory Q23 forbidden flag: --allow-ffi",
    ],
    [
      "stripping DENO_V8_FLAGS from forbiddenInheritedEnv fails closed",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          const sn = (m.sourceLaunch as Record<string, unknown>).startupNeutralization as Record<string, unknown>;
          sn.forbiddenInheritedEnv = (sn.forbiddenInheritedEnv as string[]).filter(
            (k: string) => k !== "DENO_V8_FLAGS",
          );
          sn.callerEnvAllowlist = [...(sn.callerEnvAllowlist as string[]), "DENO_V8_FLAGS"];
        }),
      "missing mandatory startup control: DENO_V8_FLAGS",
    ],
    [
      "compileRecipe.include node_modules rejected",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          (m.compileRecipe as Record<string, unknown>).include = ["node_modules"];
        }),
      'compileRecipe.include must be ["schema"]',
    ],
    [
      "compileRecipe.targetFlag wrong",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          (m.compileRecipe as Record<string, unknown>).targetFlag = "--arch";
        }),
      "compileRecipe.targetFlag must be --target",
    ],
    [
      "compileRecipe.denortEnvVar wrong",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          (m.compileRecipe as Record<string, unknown>).denortEnvVar = "OTHER_BIN";
        }),
      "compileRecipe.denortEnvVar must be DENORT_BIN",
    ],
    [
      "forbidden flag in permissionFlags",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          ((m.compileRecipe as Record<string, unknown>).capabilities as Record<string, unknown>).permissionFlags = [
            "--allow-read",
            "--allow-ffi=foo",
            "--allow-net=api.github.com",
          ];
        }),
      "forbidden flag rejected",
    ],
    [
      "missing broaderGrantReasons.net",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          delete (
            ((m.compileRecipe as Record<string, unknown>).capabilities as Record<string, unknown>)
              .broaderGrantReasons as Record<string, unknown>
          ).net;
        }),
      "broaderGrantReasons.net is required",
    ],
    [
      "isolationFlags disagree with runtime-config",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          (m.compileRecipe as Record<string, unknown>).isolationFlags = ["--no-prompt"];
        }),
      "compileRecipe.isolationFlags disagree",
    ],
    [
      "forbidden flag in isolationFlags",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          (m.compileRecipe as Record<string, unknown>).isolationFlags = ["--allow-ffi"];
        }),
      "forbidden flag rejected",
    ],
    [
      "forbidden unstable family flag in isolationFlags",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          (m.compileRecipe as Record<string, unknown>).isolationFlags = ["--unstable-kv"];
        }),
      "forbidden flag rejected",
    ],
    [
      "compile env missing DENORT_BIN",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          (
            (m.compileRecipe as Record<string, unknown>).startupNeutralization as Record<string, unknown>
          ).compileEnvAllowlist = ["PATH"];
        }),
      "must allowlist DENORT_BIN",
    ],
    [
      "compile env allows GH_TOKEN",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          (
            (m.compileRecipe as Record<string, unknown>).startupNeutralization as Record<string, unknown>
          ).compileEnvAllowlist = ["PATH", "DENORT_BIN", "GH_TOKEN"];
        }),
      "must not allowlist GH_TOKEN",
    ],
    [
      "compile entrypoint mismatch",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          (m.compileRecipe as Record<string, unknown>).entrypoint = "src/other.ts";
        }),
      "compileRecipe.entrypoint disagrees",
    ],
    [
      "sourceLaunch denoVersion mismatch",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          (m.sourceLaunch as Record<string, unknown>).denoVersion = "2.9.7";
        }),
      "sourceLaunch.denoVersion disagrees",
    ],
    [
      "sourceLaunch entrypoint mismatch",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          (m.sourceLaunch as Record<string, unknown>).entrypoint = "src/other.ts";
        }),
      "sourceLaunch.entrypoint disagrees",
    ],
    [
      "sourceLaunch allowlists DENORT_BIN",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          const sn = (m.sourceLaunch as Record<string, unknown>).startupNeutralization as Record<string, unknown>;
          sn.forbiddenInheritedEnv = (sn.forbiddenInheritedEnv as string[]).filter((k: string) => k !== "DENORT_BIN");
          sn.callerEnvAllowlist = ["PATH", "DENORT_BIN"];
        }),
      "sourceLaunch.startupNeutralization must not allowlist DENORT_BIN",
    ],
    [
      "sourceLaunch launchFlags mismatch",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          (m.sourceLaunch as Record<string, unknown>).launchFlags = ["--no-prompt"];
        }),
      "sourceLaunch.launchFlags disagree",
    ],
    [
      "forbidden flag in sourceLaunch.launchFlags",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          (m.sourceLaunch as Record<string, unknown>).launchFlags = ["--allow-sys"];
        }),
      "forbidden flag rejected",
    ],
    [
      "sourceLaunch permissionFlags mismatch",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          (m.sourceLaunch as Record<string, unknown>).permissionFlags = ["--allow-read"];
        }),
      "sourceLaunch.permissionFlags must match",
    ],
    [
      "forbidden flag in sourceLaunch.permissionFlags",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          (m.sourceLaunch as Record<string, unknown>).permissionFlags = ["--allow-ffi"];
        }),
      "forbidden flag rejected",
    ],
    [
      "sourceLaunch missingRuntimeBehavior wrong",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          (m.sourceLaunch as Record<string, unknown>).missingRuntimeBehavior = "fallback";
        }),
      "missingRuntimeBehavior must be tool-failure",
    ],
    [
      "startup neutralization bad mechanism",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          ((m.compileRecipe as Record<string, unknown>).startupNeutralization as Record<string, unknown>).mechanism =
            "ambient";
        }),
      "mechanism must be env-i-allowlist",
    ],
    [
      "startup neutralization bad launcher",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          ((m.compileRecipe as Record<string, unknown>).startupNeutralization as Record<string, unknown>).launcher =
            "/bin/env";
        }),
      "launcher must be /usr/bin/env",
    ],
    [
      "startup neutralization bad launcherArgs",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          ((m.compileRecipe as Record<string, unknown>).startupNeutralization as Record<string, unknown>).launcherArgs =
            ["-S"];
        }),
      'launcherArgs must be ["-i"]',
    ],
    [
      "startup neutralization bad fixedEnv",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          (
            ((m.compileRecipe as Record<string, unknown>).startupNeutralization as Record<string, unknown>)
              .fixedEnv as Record<string, unknown>
          ).DENO_NO_PROMPT = "0";
        }),
      'fixedEnv.DENO_NO_PROMPT must be "1"',
    ],
    [
      "startup neutralization allowlist overlaps forbidden",
      (r: string) =>
        mutateJson(r, ".superman/release/manifest.json", (m: Record<string, unknown>) => {
          const sn = (m.compileRecipe as Record<string, unknown>).startupNeutralization as Record<string, unknown>;
          sn.compileEnvAllowlist = ["PATH", "DENORT_BIN", "DENO_V8_FLAGS"];
        }),
      "cannot be both allowlisted and forbidden",
    ],
    [
      "runtime-env.json allowlist permits mandatory forbidden env var",
      (r: string) => {
        mutateJson(r, RUNTIME_MANIFESTS.env, (envObj: Record<string, unknown>) => {
          (envObj.allowlist as string[]).push("LD_PRELOAD");
        });
        rehashRuntimeManifestInToolAssets(r, RUNTIME_MANIFESTS.env);
      },
      "runtime-env.json allowlist must not permit forbidden env var: LD_PRELOAD",
    ],
  ];

  for (const [label, apply, expectedMsg] of cases) {
    const root = clonePolicyFixture();
    apply(root);
    expect(() => loadReleasePolicy(root), label).toThrow(expectedMsg);
  }
});

test("assertNoForbiddenFlags rejects blanket, family, and unapproved network flags and accepts approved flags", () => {
  expect(() => assertNoForbiddenFlags(["--allow-read", ["--allow", "all"].join("-")], [])).toThrow("forbidden flag");
  expect(() => assertNoForbiddenFlags(["--allow-read", ["-", "A"].join("")], [])).toThrow("forbidden flag");
  expect(() => assertNoForbiddenFlags(["--allow-ffi=/tmp/x.so"], [])).toThrow("forbidden flag");
  expect(() => assertNoForbiddenFlags(["-c=evil.json"], [])).toThrow("forbidden flag");
  expect(() => assertNoForbiddenFlags(["--allow-net"], [])).toThrow("unapproved network capability");
  expect(() => assertNoForbiddenFlags(["--allow-net=evil.com"], [])).toThrow("unapproved network capability");
  expect(() => assertNoForbiddenFlags(["-S"], ["-S"])).toThrow("forbidden flag");
  expect(() => assertNoForbiddenFlags(["--allow-read", "--allow-net=api.github.com"], ["--allow-ffi"])).not.toThrow();
});

test("buildNeutralizedEnv blocks mandatory forbidden startup variables even when forbiddenInheritedEnv is emptied in memory", () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  const strippedNeutralization: ReleaseStartupNeutralization = {
    ...policy.manifest.compileRecipe.startupNeutralization,
    allowlist: [...policy.manifest.compileRecipe.startupNeutralization.allowlist, "DENO_V8_FLAGS"],
    forbiddenInheritedEnv: [],
  };
  expect(
    buildNeutralizedEnv(strippedNeutralization, { PATH: "/usr/bin", DENO_V8_FLAGS: "--evil" }).DENO_V8_FLAGS,
  ).toBeUndefined();
  expect(() => buildNeutralizedEnv(strippedNeutralization, {}, { DENO_V8_FLAGS: "--evil" })).toThrow("not permitted");
});

test("buildNeutralizedEnv and buildEnvILaunchArgv filter caller env, sort env -i assignments, and reject invalid assignments", () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  const neutralization: ReleaseStartupNeutralization = {
    ...policy.manifest.compileRecipe.startupNeutralization,
    allowlist: [...policy.manifest.compileRecipe.startupNeutralization.allowlist, "DENO_V8_FLAGS"],
  };
  const env = buildNeutralizedEnv(
    neutralization,
    {
      PATH: "/usr/bin",
      DENO_V8_FLAGS: "--evil",
      GH_TOKEN: "secret",
      DENO_NO_PROMPT: "0",
      UNRELATED: "drop",
    },
    { DENO_DIR: "/tmp/deno", TMPDIR: undefined },
  );
  expect(env).toEqual({
    DENO_DIR: "/tmp/deno",
    DENO_NO_PACKAGE_JSON: "1",
    DENO_NO_PROMPT: "1",
    DENO_NO_UPDATE_CHECK: "1",
    PATH: "/usr/bin",
  });
  expect(() => buildNeutralizedEnv(neutralization, {}, { GH_TOKEN: "nope" })).toThrow("not permitted");
  expect(() => buildNeutralizedEnv(neutralization, {}, { DENO_V8_FLAGS: "nope" })).toThrow("not permitted");

  const argv = buildEnvILaunchArgv(neutralization, { Z_LAST: "2", ...env, A_FIRST: "1" }, ["/opt/deno", "--version"]);
  expect(argv).toEqual([
    "/usr/bin/env",
    "-i",
    "A_FIRST=1",
    "DENO_DIR=/tmp/deno",
    "DENO_NO_PACKAGE_JSON=1",
    "DENO_NO_PROMPT=1",
    "DENO_NO_UPDATE_CHECK=1",
    "PATH=/usr/bin",
    "Z_LAST=2",
    "/opt/deno",
    "--version",
  ]);
  expect(() => buildEnvILaunchArgv(neutralization, env, [])).toThrow("must not be empty");
  expect(() => buildEnvILaunchArgv(neutralization, { "BAD=KEY": "1" }, ["cmd"])).toThrow(
    "invalid environment assignment",
  );
  expect(() => buildEnvILaunchArgv(neutralization, { "": "1" }, ["cmd"])).toThrow("invalid environment assignment");
  expect(() => buildEnvILaunchArgv(neutralization, { KEY: "bad\0val" }, ["cmd"])).toThrow(
    "invalid environment assignment",
  );
  expect(new ReleasePolicyError("boom", 2).code).toBe(2);
});

test("loadReleasePolicy rejects spoofed denoTarget, unsafe archive or binary paths, and stripped provenance field lists", () => {
  const spoofedTargetRepo = clonePolicyFixture();
  mutateJson(spoofedTargetRepo, ".superman/release/manifest.json", (m) => {
    ((m.targets as Record<string, unknown>[])[0] as Record<string, unknown>).denoTarget = "x86_64-unknown-linux-gnu";
  });
  expect(() => loadReleasePolicy(spoofedTargetRepo)).toThrow("denoTarget disagrees");

  const traversalTemplateRepo = clonePolicyFixture();
  mutateJson(traversalTemplateRepo, ".superman/release/manifest.json", (m) => {
    ((m.allowlist as Record<string, unknown>).sourceArchive as Record<string, unknown>).archiveNameTemplate =
      "../escape-{version}.tar.gz";
  });
  expect(() => loadReleasePolicy(traversalTemplateRepo)).toThrow("unsafe archive name");

  const strippedProvenanceRepo = clonePolicyFixture();
  mutateJson(strippedProvenanceRepo, ".superman/release/manifest.json", (m) => {
    (m.provenanceSchema as Record<string, unknown>).requiredFields = ["schema"];
  });
  expect(() => loadReleasePolicy(strippedProvenanceRepo)).toThrow("provenanceSchema.requiredFields is missing");

  const strippedPlatFieldsRepo = clonePolicyFixture();
  mutateJson(strippedPlatFieldsRepo, ".superman/release/manifest.json", (m) => {
    (m.provenanceSchema as Record<string, unknown>).platformArtifactFields = ["platform"];
  });
  expect(() => loadReleasePolicy(strippedPlatFieldsRepo)).toThrow("provenanceSchema.platformArtifactFields is missing");

  const badBinaryPathRepo = clonePolicyFixture();
  mutateJson(badBinaryPathRepo, ".superman/release/manifest.json", (m) => {
    ((m.allowlist as Record<string, unknown>).platformArchive as Record<string, unknown>).binaryPath =
      "../bin/superman";
  });
  expect(() => loadReleasePolicy(badBinaryPathRepo)).toThrow("platformArchive.binaryPath: unsafe relative path");

  expect(isSafeSingleFilename("")).toBe(false);
  expect(OVERLAY_SHA256.test(`xsha256-${"a".repeat(64)}`)).toBe(false);
  expect(OVERLAY_SHA256.test(`sha256-${"a".repeat(64)}x`)).toBe(false);
});
