import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  hashCheckerBinaryImplementation,
  hashDirectoryTreeBounded,
  resolveCheckerBinaryPath,
  resolveExecutableOnPath,
} from "../src/cache/checker.ts";
import {
  CACHE_KEY_SCHEMA,
  computeGateCacheKey,
  DEFAULT_ENV_ALLOWLIST,
  filterAllowlistedEnv,
  hashBytes,
  hashFileBytes,
  hashRepoFiles,
  isHexSha,
  isSha256Digest,
  resolveCheckerIdentity,
  serializeCanonicalCacheKey,
  validateKeyCompleteness,
  validateStageIdentities,
} from "../src/cache/key.ts";
import type { GateCacheKeyInput } from "../src/cache/types.ts";
import { sha, writeFixtureFile } from "./support/gateCacheFixtures.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeCompleteKeyInput(overrides: Partial<GateCacheKeyInput> = {}): GateCacheKeyInput {
  return {
    gate: "G2-test",
    target: "ts:test/alpha.test.ts",
    argv: ["pnpm", "exec", "vitest", "run", "test/alpha.test.ts"],
    checkerIdentity: { name: "vitest", version: "5.0.5", contentDigest: sha("1") },
    tools: { vitest: { name: "vitest", version: "5.0.5", contentDigest: sha("1") } },
    policyHash: sha("2"),
    executionIdentity: {
      os: "linux",
      arch: "x64",
      platform: "linux-x64",
      provider: "self-hosted",
      profilePolicyHash: sha("3"),
      runnerSoftware: "actions-runner-2.321.0",
      hostCharacteristics: {
        kernel: "6.8.0-45-generic",
        libc: "glibc-2.39",
        cpu: "x86_64-v3",
        virtualization: "none",
        nativeToolInventoryHash: sha("4"),
      },
    },
    runtimeIdentity: {
      engine: "deno",
      version: "2.9.8",
      channel: "stable",
      launchForm: "source",
      hostExecutableDigest: sha("5"),
      nodeToolHostVersion: "26.14.0",
      nodeToolHostDigest: sha("6"),
      realNodeHostVerified: true,
      v8Version: "15.0.245.2-rusty",
      bundledCheckerVersion: "6.0.3",
      declarationsDigest: sha("7"),
      effectiveConfigDigest: sha("8"),
      capabilityPolicyDigest: sha("9"),
      envPolicyDigest: sha("a"),
      assetsDigest: sha("b"),
      profileApproved: true,
    },
    os: "linux",
    arch: "x64",
    env: { NODE_ENV: "test", TZ: "UTC" },
    inputs: {
      sources: { "src/alpha.ts": sha("c") },
      tests: { "test/alpha.test.ts": sha("d") },
      fixtures: { "test/fixtures/sample.json": sha("e") },
      dependencies: { "pnpm-lock.yaml": sha("f") },
      configFiles: { "vitest.config.ts": sha("0") },
      runtimeAssets: { "skills/ship/SKILL.md": sha("1") },
      complete: true,
    },
    comparisonInputs: {
      corpusScope: "target-scope",
      baseSha: "a".repeat(40),
      baselineDigest: sha("2"),
    },
    ...overrides,
  };
}

function mustComputeKey(input: GateCacheKeyInput): string {
  const res = computeGateCacheKey(input);
  expect(res.ok, res.ok ? "" : res.reasons.join("; ")).toBe(true);
  if (!res.ok) throw new Error(res.reasons.join("; "));
  return res.key;
}

describe("Checker binary resolution and content hashing", () => {
  test("resolveExecutableOnPath and resolveCheckerBinaryPath follow precedence across explicit path, env, brew, local bin, and PATH", () => {
    const dir = makeTempDir("superman-checker-path-");
    expect(resolveExecutableOnPath("tool", {})).toBeUndefined();

    const binDir1 = join(dir, "path-bin1");
    const binDir2 = join(dir, "path-bin2");
    mkdirSync(join(binDir1, "mytool"), { recursive: true });
    mkdirSync(binDir2, { recursive: true });
    const realTool = join(binDir2, "mytool");
    writeFileSync(realTool, "#!/bin/sh\necho ok\n");
    const pathEnv = { PATH: `   ${delimiter}${binDir1}${delimiter} ${binDir2} ` };
    expect(resolveExecutableOnPath("mytool", pathEnv)).toBe(realpathSync(realTool));
    expect(resolveExecutableOnPath("absent-tool", pathEnv)).toBeUndefined();
    expect(resolveExecutableOnPath("package.json", { PATH: `${delimiter}/nonexistent-dir` })).toBeUndefined();

    const fakeBrew = join(dir, "fake-brew-deno");
    writeFileSync(fakeBrew, "brew-deno");
    const fakeLocalDeno = join(dir, "node_modules", ".bin", "deno");
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(fakeLocalDeno, "local-deno");
    const pathDeno = join(binDir2, "deno");
    writeFileSync(pathDeno, "path-deno");
    const noLocalRoot = makeTempDir("superman-checker-nolocal-");

    expect(resolveCheckerBinaryPath({ toolName: "deno", scanRoot: dir, env: {}, explicitPath: "/x" })).toBe("/x");
    expect(
      resolveCheckerBinaryPath({
        toolName: "deno",
        scanRoot: dir,
        env: { SUPERMAN_DENO_BIN: "/env/deno" },
        homebrewDenoBin: fakeBrew,
      }),
    ).toBe("/env/deno");
    expect(resolveCheckerBinaryPath({ toolName: "deno", scanRoot: dir, env: {}, homebrewDenoBin: fakeBrew })).toBe(
      fakeBrew,
    );
    expect(
      resolveCheckerBinaryPath({
        toolName: "deno",
        scanRoot: dir,
        env: pathEnv,
        homebrewDenoBin: join(dir, "no-brew"),
      }),
    ).toBe(realpathSync(pathDeno));
    expect(
      resolveCheckerBinaryPath({
        toolName: "deno",
        scanRoot: dir,
        env: {},
        homebrewDenoBin: join(dir, "no-brew"),
        viaPnpmExec: true,
      }),
    ).toBe(fakeLocalDeno);
    expect(
      resolveCheckerBinaryPath({
        toolName: "deno",
        scanRoot: dir,
        env: {},
        homebrewDenoBin: join(dir, "no-brew"),
      }),
    ).toBeUndefined();
    expect(resolveCheckerBinaryPath({ toolName: "mytool", scanRoot: noLocalRoot, env: pathEnv })).toBe(
      realpathSync(realTool),
    );
    expect(
      resolveCheckerBinaryPath({
        toolName: "deno",
        scanRoot: noLocalRoot,
        env: {},
        homebrewDenoBin: join(dir, "no-brew"),
      }),
    ).toBeUndefined();
  });

  test("same checker version label with modified executable or package bytes produces a different cache key", () => {
    const dir = makeTempDir("superman-checker-bytes-");
    const binPath = writeFixtureFile(
      dir,
      "node_modules/.bin/tsrs",
      "#!/usr/bin/env node\nconsole.log('tsrs 0.20.1');\n",
    );
    writeFixtureFile(dir, "node_modules/tsrs/package.json", '{"name":"tsrs","version":"0.20.1-ts7.1.0-beta"}\n');

    const first = resolveCheckerIdentity({
      name: "tsrs",
      version: "0.20.1-ts7.1.0-beta",
      binaryPath: binPath,
      root: dir,
      packageFiles: ["node_modules/tsrs/package.json"],
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    writeFixtureFile(dir, "node_modules/.bin/tsrs", "#!/usr/bin/env node\nconsole.log('tsrs 0.20.1-patched');\n");
    const second = resolveCheckerIdentity({
      name: "tsrs",
      version: "0.20.1-ts7.1.0-beta",
      binaryPath: binPath,
      root: dir,
      packageFiles: ["node_modules/tsrs/package.json"],
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(first.identity.version).toBe(second.identity.version);
    expect(first.identity.contentDigest).not.toBe(second.identity.contentDigest);
    expect(
      mustComputeKey(
        makeCompleteKeyInput({
          gate: "G2-typecheck",
          checkerIdentity: first.identity,
          tools: { tsrs: first.identity },
        }),
      ),
    ).not.toBe(
      mustComputeKey(
        makeCompleteKeyInput({
          gate: "G2-typecheck",
          checkerIdentity: second.identity,
          tools: { tsrs: second.identity },
        }),
      ),
    );

    writeFixtureFile(
      dir,
      "node_modules/tsrs/package.json",
      '{"name":"tsrs","version":"0.20.1-ts7.1.0-beta","extra":1}\n',
    );
    const third = resolveCheckerIdentity({
      name: "tsrs",
      version: "0.20.1-ts7.1.0-beta",
      binaryPath: binPath,
      root: dir,
      packageFiles: ["node_modules/tsrs/package.json"],
    });
    expect(third.ok).toBe(true);
    if (third.ok) expect(third.identity.contentDigest).not.toBe(second.identity.contentDigest);
  });

  test("hashCheckerBinaryImplementation hashes cmd-shim target package files and optional native dependencies", () => {
    const repo = makeTempDir("superman-checker-shim-");
    mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
    mkdirSync(join(repo, "node_modules", "tsrs", "bin"), { recursive: true });
    mkdirSync(join(repo, "node_modules", "tsrs", "lib"), { recursive: true });
    mkdirSync(join(repo, "node_modules", "@tsrs", "darwin-arm64", "bin"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "tsrs", "bin", "package.json"), '{"type":"commonjs"}\n');
    writeFileSync(
      join(repo, "node_modules", "tsrs", "bin", "tsrs"),
      '#!/usr/bin/env node\nimport("../lib/tsrs.js");\n',
    );
    writeFileSync(join(repo, "node_modules", "tsrs", "lib", "tsrs.js"), "export const impl = 1;\n");
    writeFileSync(
      join(repo, "node_modules", "tsrs", "package.json"),
      JSON.stringify({ name: "tsrs", version: "0.20.1", optionalDependencies: { "@tsrs/darwin-arm64": "0.20.1" } }),
    );
    writeFileSync(
      join(repo, "node_modules", "@tsrs", "darwin-arm64", "package.json"),
      JSON.stringify({ name: "@tsrs/darwin-arm64", version: "0.20.1" }),
    );
    writeFileSync(join(repo, "node_modules", "@tsrs", "darwin-arm64", "bin", "tsrs"), "ELF-NATIVE-V1\n");
    const shimPath = join(repo, "node_modules", ".bin", "tsrs");
    writeFileSync(
      shimPath,
      '#!/bin/sh\nexec node "$basedir_abs/../tsrs/bin/tsrs" "$@"\n# cmd-shim-target=/old/worktree/node_modules/tsrs/./bin/tsrs\n',
    );
    chmodSync(shimPath, 0o755);

    const id1 = resolveCheckerIdentity({ name: "tsrs", version: "0.20.1", binaryPath: shimPath });
    expect(id1.ok).toBe(true);

    writeFileSync(join(repo, "node_modules", "tsrs", "lib", "tsrs.js"), "export const impl = 2;\n");
    const id2 = resolveCheckerIdentity({ name: "tsrs", version: "0.20.1", binaryPath: shimPath });
    expect(id2.ok).toBe(true);
    if (id1.ok && id2.ok) expect(id2.identity.contentDigest).not.toBe(id1.identity.contentDigest);

    writeFileSync(join(repo, "node_modules", "@tsrs", "darwin-arm64", "bin", "tsrs"), "ELF-NATIVE-V2\n");
    const id3 = resolveCheckerIdentity({ name: "tsrs", version: "0.20.1", binaryPath: shimPath });
    expect(id3.ok).toBe(true);
    if (id2.ok && id3.ok) expect(id3.identity.contentDigest).not.toBe(id2.identity.contentDigest);
  });

  test("hashCheckerBinaryImplementation follows symlinked launchers into their owning package tree", () => {
    const repo = makeTempDir("superman-checker-symlink-");
    mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
    mkdirSync(join(repo, "node_modules", "vitest", "dist"), { recursive: true });
    writeFileSync(
      join(repo, "node_modules", "vitest", "package.json"),
      JSON.stringify({ name: "vitest", version: "5.0.5" }),
    );
    writeFileSync(join(repo, "node_modules", "vitest", "vitest.mjs"), "#!/usr/bin/env node\nimport './dist/cli.js';\n");
    writeFileSync(join(repo, "node_modules", "vitest", "dist", "cli.js"), "export const cli = 1;\n");
    const vitestLink = join(repo, "node_modules", ".bin", "vitest");
    symlinkSync("../vitest/vitest.mjs", vitestLink);
    const v1 = resolveCheckerIdentity({ name: "vitest", version: "5.0.5", binaryPath: vitestLink });
    writeFileSync(join(repo, "node_modules", "vitest", "dist", "cli.js"), "export const cli = 2;\n");
    const v2 = resolveCheckerIdentity({ name: "vitest", version: "5.0.5", binaryPath: vitestLink });
    expect(v1.ok && v2.ok).toBe(true);
    if (v1.ok && v2.ok) expect(v2.identity.contentDigest).not.toBe(v1.identity.contentDigest);
  });

  test("hashCheckerBinaryImplementation binds BIOME_BINARY only for biome and fails closed if missing", () => {
    const repo = makeTempDir("superman-checker-biome-env-");
    const plainShebang = join(repo, "plain-shebang");
    writeFileSync(plainShebang, "#!/bin/sh\necho hi\n");
    const biomeOverride = join(repo, "custom-biome");
    writeFileSync(biomeOverride, "biome-native-v1");
    const bNoEnv = hashCheckerBinaryImplementation({ name: "biome", binaryPath: plainShebang, env: {} });
    const bWithEnv = hashCheckerBinaryImplementation({
      name: "biome",
      binaryPath: plainShebang,
      env: { BIOME_BINARY: biomeOverride },
    });
    expect(bNoEnv.ok && bWithEnv.ok).toBe(true);
    if (bNoEnv.ok && bWithEnv.ok) expect(bWithEnv.contentDigest).not.toBe(bNoEnv.contentDigest);
    expect(
      hashCheckerBinaryImplementation({
        name: "biome",
        binaryPath: plainShebang,
        env: { BIOME_BINARY: join(repo, "missing-biome") },
      }).ok,
    ).toBe(false);
    expect(
      hashCheckerBinaryImplementation({
        name: "other",
        binaryPath: plainShebang,
        env: { BIOME_BINARY: join(repo, "missing-biome") },
      }).ok,
    ).toBe(true);
  });

  test("hashCheckerBinaryImplementation enforces shebang, 64 KiB shim boundary, and cmd-shim target validation", () => {
    const dir = makeTempDir("superman-checker-shim-");
    const binDir = join(dir, "adir");
    mkdirSync(binDir, { recursive: true });
    const targetFile = join(dir, "real-target.js");
    writeFileSync(targetFile, "export const x = 1;\n");

    expect(hashCheckerBinaryImplementation({ name: "t", binaryPath: join(dir, "missing") }).ok).toBe(false);
    expect(hashCheckerBinaryImplementation({ name: "t", binaryPath: binDir }).ok).toBe(false);

    const tinyBin = join(dir, "tiny-bin");
    writeFileSync(tinyBin, "#");
    expect(hashCheckerBinaryImplementation({ name: "t", binaryPath: tinyBin }).ok).toBe(true);

    const nonShebang = join(dir, "non-shebang");
    writeFileSync(nonShebang, "ELF$basedir_abs/../x");
    expect(hashCheckerBinaryImplementation({ name: "t", binaryPath: nonShebang }).ok).toBe(true);

    const hdr = "#!/bin/sh\n# cmd-shim-target=/nonexistent/missing-target\n";
    const exact64k = join(dir, "exact-64k");
    writeFileSync(exact64k, hdr + "a".repeat(65_536 - hdr.length));
    expect(hashCheckerBinaryImplementation({ name: "t", binaryPath: exact64k }).ok).toBe(false);

    const over64k = join(dir, "over-64k");
    writeFileSync(over64k, hdr + "a".repeat(65_537 - hdr.length));
    expect(hashCheckerBinaryImplementation({ name: "t", binaryPath: over64k }).ok).toBe(true);

    const commentShim = join(dir, "comment-shim");
    writeFileSync(commentShim, `#!/bin/sh\n#cmd-shim-target=  ${targetFile}  \n`);
    const c1 = hashCheckerBinaryImplementation({ name: "t", binaryPath: commentShim });
    writeFileSync(commentShim, `#!/bin/sh\n# extra\n# cmd-shim-target=${targetFile}\n`);
    const c2 = hashCheckerBinaryImplementation({ name: "t", binaryPath: commentShim });
    expect(c1.ok && c2.ok).toBe(true);
    if (c1.ok && c2.ok) expect(c2.contentDigest).not.toBe(c1.contentDigest);

    const selfShim = join(dir, "self-shim");
    writeFileSync(selfShim, `#!/bin/sh\n# cmd-shim-target=${selfShim}\n`);
    expect(hashCheckerBinaryImplementation({ name: "t", binaryPath: selfShim })).toEqual({
      ok: true,
      contentDigest: hashFileBytes(selfShim),
    });

    const dirShim = join(dir, "dir-shim");
    writeFileSync(dirShim, `#!/bin/sh\n# cmd-shim-target=${binDir}\n`);
    expect(hashCheckerBinaryImplementation({ name: "t", binaryPath: dirShim }).ok).toBe(false);

    const badMarker1 = join(dir, "bad-marker-1");
    writeFileSync(badMarker1, "#!/bin/sh\n# cmd-shim-target=\n");
    expect(hashCheckerBinaryImplementation({ name: "t", binaryPath: badMarker1 }).ok).toBe(false);

    const badMarker2 = join(dir, "bad-marker-2");
    writeFileSync(badMarker2, '#!/bin/sh\nexec "$basedir_abs/local-only"\n');
    expect(hashCheckerBinaryImplementation({ name: "t", binaryPath: badMarker2 }).ok).toBe(false);

    const nonAnchored = join(dir, "non-anchored");
    writeFileSync(nonAnchored, "#!/bin/sh\necho # cmd-shim-target=/missing/nope\n");
    const nonAnchRes = hashCheckerBinaryImplementation({ name: "t", binaryPath: nonAnchored });
    expect(nonAnchRes.ok).toBe(false);
    if (!nonAnchRes.ok) expect(nonAnchRes.reason).toContain("could not be parsed");
  });

  test("hashCheckerBinaryImplementation resolves $basedir and relative cmd-shim targets inside node_modules", () => {
    const dir = makeTempDir("superman-checker-rel-");
    const pkgBase = join(dir, "rel-shim", "node_modules");
    mkdirSync(join(pkgBase, ".bin"), { recursive: true });
    mkdirSync(join(pkgBase, "t1", "bin"), { recursive: true });
    writeFileSync(join(pkgBase, "t1", "package.json"), '{"name":"t1"}');
    writeFileSync(join(pkgBase, "t1", "bin", "cli.js"), "export const v = 1;");
    const basedirOnlyShim = join(pkgBase, ".bin", "t1");
    writeFileSync(basedirOnlyShim, '#!/bin/sh\nexec node "$basedir/../t1/bin/cli.js"\n');
    const b1 = hashCheckerBinaryImplementation({ name: "t1", binaryPath: basedirOnlyShim });
    writeFileSync(join(pkgBase, "t1", "bin", "cli.js"), "export const v = 2;");
    const b2 = hashCheckerBinaryImplementation({ name: "t1", binaryPath: basedirOnlyShim });
    expect(b1.ok && b2.ok).toBe(true);
    if (b1.ok && b2.ok) expect(b2.contentDigest).not.toBe(b1.contentDigest);

    const pnpmTargetDir = join(pkgBase, ".pnpm", "tsrs@7.1.0", "node_modules", "tsrs", "bin");
    mkdirSync(pnpmTargetDir, { recursive: true });
    writeFileSync(join(pkgBase, ".pnpm", "tsrs@7.1.0", "node_modules", "tsrs", "package.json"), '{"name":"tsrs"}');
    writeFileSync(join(pnpmTargetDir, "tsrs"), '#!/usr/bin/env node\nconsole.log("v1");\n');
    const relTargetShim = join(pkgBase, ".bin", "tsrs-rel");
    writeFileSync(
      relTargetShim,
      [
        "#!/bin/sh",
        'exec node "$basedir_abs"/\'../.pnpm/tsrs@7.1.0/node_modules/tsrs/bin/tsrs\' "$@"',
        "# cmd-shim-target=../.pnpm/tsrs@7.1.0/node_modules/tsrs/bin/tsrs",
        "",
      ].join("\n"),
    );
    const relHash1 = hashCheckerBinaryImplementation({ name: "tsrs", binaryPath: relTargetShim });
    writeFileSync(join(pnpmTargetDir, "tsrs"), '#!/usr/bin/env node\nconsole.log("v2");\n');
    const relHash2 = hashCheckerBinaryImplementation({ name: "tsrs", binaryPath: relTargetShim });
    expect(relHash1.ok && relHash2.ok).toBe(true);
    if (relHash1.ok && relHash2.ok) expect(relHash2.contentDigest).not.toBe(relHash1.contentDigest);

    writeFileSync(join(pkgBase, ".bin", "package.json"), '{"name":"dotbin"}');
    const soloInBin = join(pkgBase, ".bin", "solo");
    writeFileSync(soloInBin, "#!/bin/sh\necho solo\n");
    expect(hashCheckerBinaryImplementation({ name: "solo", binaryPath: soloInBin })).toEqual({
      ok: true,
      contentDigest: hashFileBytes(soloInBin),
    });

    const outPkg = join(dir, "outside-pkg");
    mkdirSync(outPkg, { recursive: true });
    writeFileSync(join(outPkg, "package.json"), '{"name":"outside"}');
    const outCli = join(outPkg, "cli.js");
    writeFileSync(outCli, "export {};");
    expect(hashCheckerBinaryImplementation({ name: "out", binaryPath: outCli })).toEqual({
      ok: true,
      contentDigest: hashFileBytes(outCli),
    });
  });

  test("hashCheckerBinaryImplementation hashes scoped package optional deps, skips nested node_modules, and rejects optional dep escapes", () => {
    const dir = makeTempDir("superman-checker-pkg-");
    const targetFile = join(dir, "real-target.js");
    writeFileSync(targetFile, "export const x = 1;\n");

    const pkgRoot = join(dir, "nm-test", "node_modules", "@scope", "pkg");
    mkdirSync(join(pkgRoot, "a", "b", "node_modules", "ignored"), { recursive: true });
    writeFileSync(join(pkgRoot, "a", "b", "node_modules", "ignored", "x.js"), "ignored");
    writeFileSync(join(pkgRoot, "a", "package.json"), "{bad-json");
    writeFileSync(join(pkgRoot, "a", "b", "cli.js"), "export const c = 1;\n");
    writeFileSync(join(pkgRoot, "helper.js"), "export const h = 1;\n");
    symlinkSync(join(pkgRoot, "helper.js"), join(pkgRoot, "a", "helper-link.js"));
    writeFileSync(
      join(pkgRoot, "package.json"),
      JSON.stringify({
        name: "@scope/pkg",
        optionalDependencies: {
          "opt-nested": "1.0.0",
          "opt-parent": "1.0.0",
          "opt-grandparent": "1.0.0",
          "opt-missing": "1.0.0",
        },
      }),
    );
    mkdirSync(join(pkgRoot, "node_modules", "opt-nested"), { recursive: true });
    writeFileSync(join(pkgRoot, "node_modules", "opt-nested", "package.json"), '{"name":"opt-nested"}');
    writeFileSync(join(pkgRoot, "node_modules", "opt-nested", "bin.dat"), "n1");
    mkdirSync(join(dir, "nm-test", "node_modules", "@scope", "opt-parent"), { recursive: true });
    writeFileSync(
      join(dir, "nm-test", "node_modules", "@scope", "opt-parent", "package.json"),
      '{"name":"opt-parent"}',
    );
    mkdirSync(join(dir, "nm-test", "node_modules", "opt-grandparent"), { recursive: true });
    writeFileSync(
      join(dir, "nm-test", "node_modules", "opt-grandparent", "package.json"),
      '{"name":"opt-grandparent"}',
    );
    const p1 = hashCheckerBinaryImplementation({ name: "pkg", binaryPath: join(pkgRoot, "a", "b", "cli.js") });
    writeFileSync(join(pkgRoot, "a", "b", "node_modules", "ignored", "x.js"), "ignored-2");
    expect(hashCheckerBinaryImplementation({ name: "pkg", binaryPath: join(pkgRoot, "a", "b", "cli.js") })).toEqual(p1);
    writeFileSync(join(pkgRoot, "node_modules", "opt-nested", "bin.dat"), "n2");
    const p2 = hashCheckerBinaryImplementation({ name: "pkg", binaryPath: join(pkgRoot, "a", "b", "cli.js") });
    expect(p1.ok && p2.ok).toBe(true);
    if (p1.ok && p2.ok) expect(p2.contentDigest).not.toBe(p1.contentDigest);

    symlinkSync(targetFile, join(pkgRoot, "node_modules", "opt-nested", "escape.js"));
    expect(hashCheckerBinaryImplementation({ name: "pkg", binaryPath: join(pkgRoot, "a", "b", "cli.js") }).ok).toBe(
      false,
    );
  });

  test("hashCheckerBinaryImplementation falls back to direct file bytes when owning package exceeds parent walk depth", () => {
    const dir = makeTempDir("superman-checker-deep-");
    const deepDir = join(dir, "deep", "node_modules", "a", "b", "c", "d", "e", "f", "g");
    mkdirSync(deepDir, { recursive: true });
    writeFileSync(join(dir, "deep", "node_modules", "a", "package.json"), '{"name":"a"}');
    const deepEntry = join(deepDir, "entry.js");
    writeFileSync(deepEntry, "export const d = 1;");
    expect(hashCheckerBinaryImplementation({ name: "a", binaryPath: deepEntry })).toEqual({
      ok: true,
      contentDigest: hashFileBytes(deepEntry),
    });
  });

  test("hashCheckerBinaryImplementation ignores symlinked nested package.json and rejects package symlink escapes", () => {
    const dir = makeTempDir("superman-checker-sympkg-");
    const targetFile = join(dir, "real-target.js");
    writeFileSync(targetFile, "export const x = 1;\n");

    const symPkgRoot = join(dir, "node_modules", "real-owner");
    mkdirSync(join(symPkgRoot, "sub"), { recursive: true });
    writeFileSync(join(symPkgRoot, "package.json"), '{"name":"real-owner"}');
    writeFileSync(join(symPkgRoot, "root-impl.js"), "export const v = 1;");
    writeFileSync(join(symPkgRoot, "sub", "entry.js"), "export {};");
    writeFileSync(join(symPkgRoot, "sub", "inner-meta.json"), '{"name":"inner-fake"}');
    symlinkSync(join(symPkgRoot, "sub", "inner-meta.json"), join(symPkgRoot, "sub", "package.json"));
    const sp1 = hashCheckerBinaryImplementation({
      name: "real-owner",
      binaryPath: join(symPkgRoot, "sub", "entry.js"),
    });
    writeFileSync(join(symPkgRoot, "root-impl.js"), "export const v = 2;");
    const sp2 = hashCheckerBinaryImplementation({
      name: "real-owner",
      binaryPath: join(symPkgRoot, "sub", "entry.js"),
    });
    expect(sp1.ok && sp2.ok).toBe(true);
    if (sp1.ok && sp2.ok) expect(sp2.contentDigest).not.toBe(sp1.contentDigest);

    const badPkg = join(dir, "rel-shim", "node_modules", "badpkg");
    mkdirSync(badPkg, { recursive: true });
    writeFileSync(join(badPkg, "package.json"), '{"name":"badpkg"}');
    writeFileSync(join(badPkg, "cli.js"), "export {};");
    symlinkSync(targetFile, join(badPkg, "escape.js"));
    expect(hashCheckerBinaryImplementation({ name: "badpkg", binaryPath: join(badPkg, "cli.js") }).ok).toBe(false);
  });

  test("hashDirectoryTreeBounded enforces file count, walk step, and symlink confinement limits", () => {
    const dir = makeTempDir("superman-checker-tree-");
    const targetFile = join(dir, "real-target.js");
    writeFileSync(targetFile, "export const x = 1;\n");

    const bTree = join(dir, "btree");
    mkdirSync(join(bTree, "sub"), { recursive: true });
    writeFileSync(join(bTree, "a.js"), "a");
    writeFileSync(join(bTree, "sub", "b.js"), "b");
    symlinkSync(join(bTree, "sub"), join(bTree, "sub-link"));
    const missingDir = join(dir, "no-such-dir");
    expect(hashDirectoryTreeBounded(missingDir)).toEqual({
      ok: false,
      reason: `checker package directory is unreadable: ${missingDir}`,
    });
    expect(hashDirectoryTreeBounded(bTree, { maxFiles: 2, maxWalkSteps: 2 }).ok).toBe(true);
    expect(hashDirectoryTreeBounded(bTree, { maxFiles: 1, maxWalkSteps: 2 }).ok).toBe(false);
    expect(hashDirectoryTreeBounded(bTree, { maxFiles: 2, maxWalkSteps: 1 }).ok).toBe(false);

    const badTree1 = join(dir, "bad-tree-1");
    mkdirSync(badTree1, { recursive: true });
    symlinkSync(targetFile, join(badTree1, "escape.js"));
    expect(hashDirectoryTreeBounded(badTree1).ok).toBe(false);

    const badTree2 = join(dir, "bad-tree-2");
    mkdirSync(badTree2, { recursive: true });
    symlinkSync(join(dir, "dangling-target"), join(badTree2, "dangling.js"));
    expect(hashDirectoryTreeBounded(badTree2).ok).toBe(false);
  });

  test("hashDirectoryTreeBounded fails closed on an unreadable subdirectory", () => {
    const dir = makeTempDir("superman-checker-perm-dir-");
    const unreadableSub = join(dir, "tree-dir", "locked");
    mkdirSync(unreadableSub, { recursive: true });
    writeFileSync(join(unreadableSub, "a.js"), "export const a = 1;\n");
    chmodSync(unreadableSub, 0o000);
    try {
      const subRes = hashDirectoryTreeBounded(join(dir, "tree-dir"));
      expect(subRes.ok).toBe(false);
      if (!subRes.ok) expect(subRes.reason).toContain("checker package directory is unreadable");
    } finally {
      chmodSync(unreadableSub, 0o755);
    }
  });

  test("hashDirectoryTreeBounded fails closed on an unreadable file", () => {
    const dir = makeTempDir("superman-checker-perm-file-");
    const unreadableFileRoot = join(dir, "tree-file");
    mkdirSync(unreadableFileRoot, { recursive: true });
    const lockedFile = join(unreadableFileRoot, "secret.js");
    writeFileSync(lockedFile, "export const b = 2;\n");
    chmodSync(lockedFile, 0o000);
    try {
      const fileRes = hashDirectoryTreeBounded(unreadableFileRoot);
      expect(fileRes.ok).toBe(false);
      if (!fileRes.ok) expect(fileRes.reason).toContain("checker package file is unreadable");
    } finally {
      chmodSync(lockedFile, 0o644);
    }
  });

  test("hashCheckerBinaryImplementation fails closed when an installed optional package path is unreadable", () => {
    const dir = makeTempDir("superman-checker-opt-unreadable-");
    const pkgDir = join(dir, "node_modules", "tool-pkg");
    mkdirSync(join(pkgDir, "node_modules"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "tool-pkg", optionalDependencies: { "opt-native": "1.0.0" } }),
    );
    const entry = join(pkgDir, "cli.js");
    writeFileSync(entry, "export const run = 1;\n");
    writeFileSync(join(pkgDir, "node_modules", "opt-native"), "not-a-directory");
    const res = hashCheckerBinaryImplementation({ name: "tool-pkg", binaryPath: entry });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("checker optional package is unreadable");
  });
});

describe("Digest helpers, file confinement hashing, and checker identity resolution", () => {
  test("isSha256Digest and isHexSha validate exact anchored lowercase hex strings", () => {
    expect(isSha256Digest(sha("a"))).toBe(true);
    expect(isSha256Digest(`sha256-${"A".repeat(64)}`)).toBe(false);
    expect(isSha256Digest(`sha256-${"a".repeat(63)}`)).toBe(false);
    expect(isSha256Digest(`x${sha("a")}`)).toBe(false);
    expect(isSha256Digest(`${sha("a")}x`)).toBe(false);
    expect(isSha256Digest(123)).toBe(false);
    expect(isSha256Digest({ toString: () => sha("a") })).toBe(false);

    expect(isHexSha("a".repeat(40))).toBe(true);
    expect(isHexSha("a".repeat(64))).toBe(true);
    expect(isHexSha({ toString: () => "a".repeat(40) })).toBe(false);
    expect(isHexSha(`x${"a".repeat(40)}`)).toBe(false);
    expect(isHexSha(`${"a".repeat(40)}x`)).toBe(false);
    expect(isHexSha(`${"a".repeat(64)}x`)).toBe(false);
  });

  test("hashFileBytes hashes regular files and valid symlinks while rejecting directories and broken links", () => {
    const repo = makeTempDir("superman-key-bytes-");
    const fileA = writeFixtureFile(repo, "src/a.ts", "export const a = 1;\n");
    const symInside = join(repo, "src/link.ts");
    const brokenSym = join(repo, "src/broken.ts");
    symlinkSync(fileA, symInside);
    symlinkSync(join(repo, "src/missing.ts"), brokenSym);

    expect(hashFileBytes(fileA)).toBe(hashBytes("export const a = 1;\n"));
    expect(hashFileBytes(symInside)).toBe(hashFileBytes(fileA));
    expect(hashFileBytes(repo)).toBeUndefined();
    expect(hashFileBytes(brokenSym)).toBeUndefined();
    expect(hashFileBytes(join(repo, "nope.txt"))).toBeUndefined();
  });

  test("hashRepoFiles deduplicates confined files and rejects symlink escapes, traversals, directories, and missing roots", () => {
    const repo = makeTempDir("superman-key-conf-");
    const outsideDir = makeTempDir("superman-key-out-");
    const secretFile = join(outsideDir, "outside-secret.ts");
    writeFileSync(secretFile, "export const secret = true;\n");
    const fileA = writeFixtureFile(repo, "src/a.ts", "export const a = 1;\n");
    writeFixtureFile(repo, "src/b.ts", "export const b = 2;\n");
    symlinkSync(fileA, join(repo, "src/link.ts"));
    symlinkSync(secretFile, join(repo, "src/escape.ts"));
    symlinkSync(outsideDir, join(repo, "src/escape-dir"));
    symlinkSync(join(repo, "src"), join(repo, "src-dir-link"));
    writeFileSync(join(repo, " "), "space-file");

    expect(hashRepoFiles(repo, ["src/b.ts", "src/a.ts", "src/a.ts"])).toEqual({
      ok: true,
      hashes: {
        "src/a.ts": hashBytes("export const a = 1;\n"),
        "src/b.ts": hashBytes("export const b = 2;\n"),
      },
    });
    expect(hashRepoFiles(repo, ["src/link.ts"]).ok).toBe(true);
    expect(hashRepoFiles(repo, ["src/escape.ts"])).toEqual({ ok: false, missing: ["src/escape.ts"] });
    expect(hashRepoFiles(repo, ["src/escape-dir/outside-secret.ts"]).ok).toBe(false);
    expect(hashRepoFiles(repo, ["../outside-secret.ts"])).toEqual({ ok: false, missing: ["../outside-secret.ts"] });
    expect(hashRepoFiles(repo, ["src/../src/a.ts"]).ok).toBe(false);
    expect(hashRepoFiles(repo, ["src\\..\\outside.ts"]).ok).toBe(false);
    expect(hashRepoFiles(repo, [secretFile])).toEqual({ ok: false, missing: [secretFile] });
    expect(hashRepoFiles(repo, ["src"]).ok).toBe(false);
    expect(hashRepoFiles(repo, ["src-dir-link"]).ok).toBe(false);
    expect(hashRepoFiles(repo, [" "]).ok).toBe(false);
    expect(hashRepoFiles(join(repo, "no-such-root"), ["a.ts"])).toEqual({ ok: false, missing: ["a.ts"] });
    expect(hashRepoFiles(join(repo, "no-such-root"), [])).toEqual({ ok: false, missing: [] });
  });

  test("resolveCheckerIdentity validates required fields, explicit digests, binary paths, package files, and integrity", () => {
    const repo = makeTempDir("superman-key-checker-id-");
    const fileA = writeFixtureFile(repo, "src/a.ts", "export const a = 1;\n");
    const fileB = writeFixtureFile(repo, "src/b.ts", "export const b = 2;\n");

    expect(resolveCheckerIdentity({ name: " ", version: "1.0.0", explicitDigest: sha("1") })).toEqual({
      ok: false,
      reason: "checker identity requires non-empty name and version",
    });
    expect(resolveCheckerIdentity({ name: "tsrs", version: " ", explicitDigest: sha("1") })).toEqual({
      ok: false,
      reason: "checker identity requires non-empty name and version",
    });
    expect(resolveCheckerIdentity({ name: "tsrs", version: "1.0.0", explicitDigest: "bad" })).toEqual({
      ok: false,
      reason: "checker tsrs explicit contentDigest is invalid",
    });
    expect(resolveCheckerIdentity({ name: "tsrs", version: "1.0.0", explicitDigest: sha("a") })).toEqual({
      ok: true,
      identity: { name: "tsrs", version: "1.0.0", contentDigest: sha("a") },
    });
    expect(
      resolveCheckerIdentity({ name: "tsrs", version: "1.0.0", explicitDigest: sha("a"), integrity: "sha512-abc" }),
    ).toEqual({
      ok: true,
      identity: { name: "tsrs", version: "1.0.0", contentDigest: sha("a"), integrity: "sha512-abc" },
    });
    expect(resolveCheckerIdentity({ name: "tsrs", version: "1.0.0" })).toEqual({
      ok: false,
      reason: "checker tsrs executable path is unknown",
    });
    expect(resolveCheckerIdentity({ name: "tsrs", version: "1.0.0", binaryPath: join(repo, "missing") }).ok).toBe(
      false,
    );
    expect(
      resolveCheckerIdentity({
        name: "tsrs",
        version: "1.0.0",
        binaryPath: fileA,
        root: repo,
        packageFiles: ["missing-pkg.json"],
      }),
    ).toEqual({ ok: false, reason: "checker tsrs package files unreadable: missing-pkg.json" });
    expect(
      resolveCheckerIdentity({ name: "tsrs", version: "1.0.0", binaryPath: fileA, packageFiles: [fileB] }).ok,
    ).toBe(true);
    expect(
      resolveCheckerIdentity({ name: "tsrs", version: "1.0.0", binaryPath: fileA, integrity: "sha512-xyz" }),
    ).toEqual({
      ok: true,
      identity: {
        name: "tsrs",
        version: "1.0.0",
        contentDigest: hashBytes("export const a = 1;\n"),
        integrity: "sha512-xyz",
      },
    });
  });
});

describe("Canonical cache key serialization and single-dimension invalidation", () => {
  test("canonical key serialization is byte-stable across reordered keys and matches expected golden hash", () => {
    const base = makeCompleteKeyInput();
    const reordered = makeCompleteKeyInput({
      env: { TZ: "UTC", NODE_ENV: "test", IGNORED_NOISE: "ignored" },
      inputs: {
        runtimeAssets: { "skills/ship/SKILL.md": sha("1") },
        configFiles: { "vitest.config.ts": sha("0") },
        dependencies: { "pnpm-lock.yaml": sha("f") },
        fixtures: { "test/fixtures/sample.json": sha("e") },
        tests: { "test/alpha.test.ts": sha("d") },
        sources: { "src/alpha.ts": sha("c") },
        complete: true,
      },
      comparisonInputs: {
        baselineDigest: sha("2"),
        baseSha: "a".repeat(40),
        corpusScope: "target-scope",
      },
    });
    const canon1 = serializeCanonicalCacheKey(base);
    const canon2 = serializeCanonicalCacheKey(reordered);
    expect(canon1).toBe(canon2);
    expect(canon1.startsWith(`{"arch":"x64","argv":["pnpm","exec","vitest","run","test/alpha.test.ts"]`)).toBe(true);
    expect(canon1).toContain(`"schema":"${CACHE_KEY_SCHEMA}"`);
    expect(canon1).not.toContain("IGNORED_NOISE");
    expect(canon1).not.toContain("profileApproved");
    expect(canon1).not.toContain('"complete"');

    const k1 = computeGateCacheKey(base);
    const k2 = computeGateCacheKey(reordered);
    expect(k1).toEqual(k2);
    if (k1.ok) {
      expect(k1.key).toBe(hashBytes(canon1));
      expect(k1.key).toBe("sha256-b371aef7afd4c00fefd3cbeb63d950e52c33a48be6f1de110380c167955a06b4");
    }
  });

  test("different platforms, os, arch, and providers never share a cache key", () => {
    const base = makeCompleteKeyInput();
    const baseKey = mustComputeKey(base);
    expect(
      mustComputeKey(
        makeCompleteKeyInput({
          os: "darwin",
          arch: "arm64",
          executionIdentity: { ...base.executionIdentity, os: "darwin", arch: "arm64", platform: "darwin-arm64" },
        }),
      ),
    ).not.toBe(baseKey);
    expect(
      mustComputeKey(
        makeCompleteKeyInput({
          arch: "arm64",
          executionIdentity: { ...base.executionIdentity, arch: "arm64", platform: "linux-arm64" },
        }),
      ),
    ).not.toBe(baseKey);
    expect(
      mustComputeKey(makeCompleteKeyInput({ executionIdentity: { ...base.executionIdentity, provider: "local" } })),
    ).not.toBe(baseKey);
  });

  const base = makeCompleteKeyInput();
  const baseKey = () => mustComputeKey(base);

  test("changing a dependency file misses the cache", () => {
    expect(
      mustComputeKey(
        makeCompleteKeyInput({ inputs: { ...base.inputs, dependencies: { "pnpm-lock.yaml": sha("9") } } }),
      ),
    ).not.toBe(baseKey());
  });

  test("changing a tool version misses the cache", () => {
    expect(
      mustComputeKey(
        makeCompleteKeyInput({
          checkerIdentity: { ...base.checkerIdentity, version: "5.0.6" },
          tools: { vitest: { ...base.checkerIdentity, version: "5.0.6" } },
        }),
      ),
    ).not.toBe(baseKey());
  });

  test("changing the gate argv misses the cache", () => {
    expect(
      mustComputeKey(makeCompleteKeyInput({ argv: ["pnpm", "exec", "vitest", "run", "--bail", "test/alpha.test.ts"] })),
    ).not.toBe(baseKey());
  });

  test("changing an allowlisted env variable misses while non-allowlisted env noise hits and keys stay sorted", () => {
    expect(DEFAULT_ENV_ALLOWLIST).toContain("NODE_ENV");
    expect(mustComputeKey(makeCompleteKeyInput({ env: { NODE_ENV: "production", TZ: "UTC" } }))).not.toBe(baseKey());
    expect(
      mustComputeKey(
        makeCompleteKeyInput({
          env: { NODE_ENV: "test", TZ: "UTC", GITHUB_RUN_ID: "99999", SUPERMAN_WORKER_ID: "w-99" },
        }),
      ),
    ).toBe(baseKey());
    expect(
      mustComputeKey(makeCompleteKeyInput({ env: { ...base.env, CUSTOM_FLAG: "1" }, envAllowlist: ["CUSTOM_FLAG"] })),
    ).not.toBe(baseKey());

    const filtered = filterAllowlistedEnv({ Z_VAR: "1", A_VAR: "2", UNDEF_VAR: undefined, DROP: "no" }, [
      "Z_VAR",
      "A_VAR",
      "UNDEF_VAR",
    ]);
    expect(Object.keys(filtered)).toEqual(["A_VAR", "Z_VAR"]);
    expect(Object.hasOwn(filtered, "UNDEF_VAR")).toBe(false);
  });

  test("changing effective config files or policyHash misses the cache", () => {
    expect(
      mustComputeKey(
        makeCompleteKeyInput({ inputs: { ...base.inputs, configFiles: { "vitest.config.ts": sha("9") } } }),
      ),
    ).not.toBe(baseKey());
    expect(mustComputeKey(makeCompleteKeyInput({ policyHash: sha("9") }))).not.toBe(baseKey());
  });

  test("changing runtime assets, source, test, or fixture files misses the cache", () => {
    expect(
      mustComputeKey(
        makeCompleteKeyInput({ inputs: { ...base.inputs, runtimeAssets: { "skills/ship/SKILL.md": sha("9") } } }),
      ),
    ).not.toBe(baseKey());
    expect(
      mustComputeKey(makeCompleteKeyInput({ inputs: { ...base.inputs, sources: { "src/alpha.ts": sha("9") } } })),
    ).not.toBe(baseKey());
    expect(
      mustComputeKey(makeCompleteKeyInput({ inputs: { ...base.inputs, tests: { "test/alpha.test.ts": sha("9") } } })),
    ).not.toBe(baseKey());
    expect(
      mustComputeKey(
        makeCompleteKeyInput({ inputs: { ...base.inputs, fixtures: { "test/fixtures/sample.json": sha("9") } } }),
      ),
    ).not.toBe(baseKey());
  });

  test("changing baseSha, baselineDigest, gate, or target misses the cache", () => {
    expect(
      mustComputeKey(makeCompleteKeyInput({ comparisonInputs: { ...base.comparisonInputs, baseSha: "b".repeat(40) } })),
    ).not.toBe(baseKey());
    expect(
      mustComputeKey(
        makeCompleteKeyInput({ comparisonInputs: { ...base.comparisonInputs, baselineDigest: sha("9") } }),
      ),
    ).not.toBe(baseKey());
    expect(mustComputeKey(makeCompleteKeyInput({ gate: "G2-typecheck" }))).not.toBe(baseKey());
    expect(mustComputeKey(makeCompleteKeyInput({ target: "ts:test/beta.test.ts" }))).not.toBe(baseKey());
  });

  test("changing any execution-identity image, policy, runner software, or host characteristic misses the cache", () => {
    const withImage = makeCompleteKeyInput({
      executionIdentity: {
        ...base.executionIdentity,
        imageIdentity: { digest: sha("a"), version: "24.04.1" },
      },
    });
    const imgKey = mustComputeKey(withImage);
    expect(
      mustComputeKey(
        makeCompleteKeyInput({
          executionIdentity: {
            ...withImage.executionIdentity,
            imageIdentity: { digest: sha("b"), version: "24.04.1" },
          },
        }),
      ),
    ).not.toBe(imgKey);
    expect(
      mustComputeKey(
        makeCompleteKeyInput({
          executionIdentity: {
            ...withImage.executionIdentity,
            imageIdentity: { digest: sha("a"), version: "24.04.2" },
          },
        }),
      ),
    ).not.toBe(imgKey);
    expect(
      mustComputeKey(
        makeCompleteKeyInput({ executionIdentity: { ...withImage.executionIdentity, imageIdentity: undefined } }),
      ),
    ).not.toBe(imgKey);
    expect(
      mustComputeKey(
        makeCompleteKeyInput({ executionIdentity: { ...withImage.executionIdentity, profilePolicyHash: sha("f") } }),
      ),
    ).not.toBe(imgKey);
    expect(
      mustComputeKey(
        makeCompleteKeyInput({
          executionIdentity: { ...withImage.executionIdentity, runnerSoftware: "actions-runner-2.322.0" },
        }),
      ),
    ).not.toBe(imgKey);
    for (const patch of [
      { kernel: "6.8.0-46-generic" },
      { libc: "glibc-2.40" },
      { cpu: "x86_64-v4" },
      { virtualization: "kvm" },
      { nativeToolInventoryHash: sha("f") },
    ]) {
      expect(
        mustComputeKey(
          makeCompleteKeyInput({
            executionIdentity: {
              ...withImage.executionIdentity,
              hostCharacteristics: { ...withImage.executionIdentity.hostCharacteristics, ...patch },
            },
          }),
        ),
      ).not.toBe(imgKey);
    }
  });

  test("changing launch form, runtime engine, runtime digests, or compiled identity digests misses the cache", () => {
    const sourceKey = mustComputeKey(base);
    const compiledBase = makeCompleteKeyInput({
      runtimeIdentity: {
        ...base.runtimeIdentity,
        launchForm: "compiled",
        compiledIdentity: {
          denortDigest: sha("1"),
          compilerDigest: sha("2"),
          buildInputsDigest: sha("3"),
          artifactDigest: sha("4"),
        },
      },
    });
    const compiledKey = mustComputeKey(compiledBase);
    expect(compiledKey).not.toBe(sourceKey);

    for (const patch of [
      { hostExecutableDigest: sha("f") },
      { nodeToolHostDigest: sha("f") },
      { v8Version: "15.0.245.3-rusty" },
      { bundledCheckerVersion: "6.0.4" },
      { declarationsDigest: sha("f") },
      { effectiveConfigDigest: sha("f") },
      { capabilityPolicyDigest: sha("f") },
      { envPolicyDigest: sha("f") },
      { assetsDigest: sha("f") },
    ]) {
      expect(mustComputeKey(makeCompleteKeyInput({ runtimeIdentity: { ...base.runtimeIdentity, ...patch } }))).not.toBe(
        sourceKey,
      );
    }

    const compiled = compiledBase.runtimeIdentity.compiledIdentity;
    if (!compiled) throw new Error("expected compiledIdentity");
    for (const patch of [
      { denortDigest: sha("f") },
      { compilerDigest: sha("f") },
      { buildInputsDigest: sha("f") },
      { artifactDigest: sha("f") },
    ]) {
      expect(
        mustComputeKey(
          makeCompleteKeyInput({
            runtimeIdentity: { ...compiledBase.runtimeIdentity, compiledIdentity: { ...compiled, ...patch } },
          }),
        ),
      ).not.toBe(compiledKey);
    }

    const denoRun = makeCompleteKeyInput({
      runtimeIdentity: { ...base.runtimeIdentity, engine: "deno", version: "26.14.0", nodeToolHostVersion: "26.14.0" },
    });
    const nodeRun = makeCompleteKeyInput({
      runtimeIdentity: {
        ...base.runtimeIdentity,
        engine: "node",
        version: "26.14.0",
        nodeToolHostVersion: "26.14.0",
        realNodeHostVerified: true,
      },
    });
    expect(mustComputeKey(denoRun)).not.toBe(mustComputeKey(nodeRun));
  });
});

describe("validateKeyCompleteness fail-closed checks", () => {
  const baseForValidation = makeCompleteKeyInput();
  const invalidKeyCases: { name: string; input: GateCacheKeyInput; substr: string }[] = [
    { name: "blank gate", input: makeCompleteKeyInput({ gate: " " }), substr: "missing gate id" },
    { name: "blank target", input: makeCompleteKeyInput({ target: "" }), substr: "missing target id" },
    { name: "empty argv", input: makeCompleteKeyInput({ argv: [] }), substr: "argv must be a non-empty array" },
    {
      name: "blank arg",
      input: makeCompleteKeyInput({ argv: ["vitest", " "] }),
      substr: "argv must be a non-empty array",
    },
    { name: "blank os", input: makeCompleteKeyInput({ os: "" }), substr: "missing os or arch" },
    { name: "blank arch", input: makeCompleteKeyInput({ arch: "" }), substr: "missing os or arch" },
    {
      name: "bad policyHash",
      input: makeCompleteKeyInput({ policyHash: "bad" }),
      substr: "missing valid policyHash",
    },
    {
      name: "missing checker name",
      input: makeCompleteKeyInput({ checkerIdentity: { name: "", version: "1", contentDigest: sha("1") } }),
      substr: "checkerIdentity missing name or version",
    },
    {
      name: "missing checker version",
      input: makeCompleteKeyInput({ checkerIdentity: { name: "tsrs", version: "", contentDigest: sha("1") } }),
      substr: "checkerIdentity missing name or version",
    },
    {
      name: "bad checker digest",
      input: makeCompleteKeyInput({ checkerIdentity: { name: "tsrs", version: "1", contentDigest: "bad" } }),
      substr: "checkerIdentity missing valid sha256 contentDigest",
    },
    {
      name: "bad tools entry",
      input: makeCompleteKeyInput({ tools: { deno: { name: "deno", version: "2.9.8", contentDigest: "bad" } } }),
      substr: "tools.deno missing valid sha256 contentDigest",
    },
    {
      name: "exec blank os",
      input: makeCompleteKeyInput({ executionIdentity: { ...baseForValidation.executionIdentity, os: "" } }),
      substr: "executionIdentity missing os or arch",
    },
    {
      name: "exec blank arch",
      input: makeCompleteKeyInput({ executionIdentity: { ...baseForValidation.executionIdentity, arch: "" } }),
      substr: "executionIdentity missing os or arch",
    },
    {
      name: "exec os mismatch",
      input: makeCompleteKeyInput({ executionIdentity: { ...baseForValidation.executionIdentity, os: "darwin" } }),
      substr: "disagrees with top-level os/arch",
    },
    {
      name: "exec arch mismatch",
      input: makeCompleteKeyInput({ executionIdentity: { ...baseForValidation.executionIdentity, arch: "arm64" } }),
      substr: "disagrees with top-level os/arch",
    },
    {
      name: "exec blank platform",
      input: makeCompleteKeyInput({ executionIdentity: { ...baseForValidation.executionIdentity, platform: "" } }),
      substr: "executionIdentity missing platform",
    },
    {
      name: "exec blank provider",
      input: makeCompleteKeyInput({ executionIdentity: { ...baseForValidation.executionIdentity, provider: "" } }),
      substr: "executionIdentity missing provider",
    },
    {
      name: "exec blank profilePolicyHash",
      input: makeCompleteKeyInput({
        executionIdentity: { ...baseForValidation.executionIdentity, profilePolicyHash: "" },
      }),
      substr: "executionIdentity missing profilePolicyHash",
    },
    {
      name: "exec blank runnerSoftware",
      input: makeCompleteKeyInput({
        executionIdentity: { ...baseForValidation.executionIdentity, runnerSoftware: "" },
      }),
      substr: "executionIdentity missing runnerSoftware",
    },
    {
      name: "exec blank image digest",
      input: makeCompleteKeyInput({
        executionIdentity: { ...baseForValidation.executionIdentity, imageIdentity: { digest: "" } },
      }),
      substr: "imageIdentity missing digest",
    },
    {
      name: "exec blank image version",
      input: makeCompleteKeyInput({
        executionIdentity: { ...baseForValidation.executionIdentity, imageIdentity: { digest: sha("9"), version: "" } },
      }),
      substr: "imageIdentity version cannot be empty",
    },
    {
      name: "exec blank kernel",
      input: makeCompleteKeyInput({
        executionIdentity: {
          ...baseForValidation.executionIdentity,
          hostCharacteristics: { ...baseForValidation.executionIdentity.hostCharacteristics, kernel: "" },
        },
      }),
      substr: "missing kernel, cpu, or virtualization",
    },
    {
      name: "exec blank cpu",
      input: makeCompleteKeyInput({
        executionIdentity: {
          ...baseForValidation.executionIdentity,
          hostCharacteristics: { ...baseForValidation.executionIdentity.hostCharacteristics, cpu: "" },
        },
      }),
      substr: "missing kernel, cpu, or virtualization",
    },
    {
      name: "exec blank virtualization",
      input: makeCompleteKeyInput({
        executionIdentity: {
          ...baseForValidation.executionIdentity,
          hostCharacteristics: { ...baseForValidation.executionIdentity.hostCharacteristics, virtualization: "" },
        },
      }),
      substr: "missing kernel, cpu, or virtualization",
    },
    {
      name: "exec empty libc",
      input: makeCompleteKeyInput({
        executionIdentity: {
          ...baseForValidation.executionIdentity,
          hostCharacteristics: { ...baseForValidation.executionIdentity.hostCharacteristics, libc: "" },
        },
      }),
      substr: "libc cannot be empty",
    },
    {
      name: "linux missing libc",
      input: makeCompleteKeyInput({
        executionIdentity: {
          ...baseForValidation.executionIdentity,
          hostCharacteristics: { kernel: "6.8.0", cpu: "x86_64", virtualization: "none" },
        },
      }),
      substr: "libc is required on linux",
    },
    {
      name: "exec empty nativeToolInventoryHash",
      input: makeCompleteKeyInput({
        executionIdentity: {
          ...baseForValidation.executionIdentity,
          hostCharacteristics: {
            ...baseForValidation.executionIdentity.hostCharacteristics,
            nativeToolInventoryHash: "  ",
          },
        },
      }),
      substr: "nativeToolInventoryHash cannot be empty",
    },
    {
      name: "runtime bad engine",
      input: makeCompleteKeyInput({
        runtimeIdentity: { ...baseForValidation.runtimeIdentity, engine: "bun" as "deno" },
      }),
      substr: "invalid engine",
    },
    {
      name: "runtime blank version",
      input: makeCompleteKeyInput({ runtimeIdentity: { ...baseForValidation.runtimeIdentity, version: "" } }),
      substr: "version/channel",
    },
    {
      name: "runtime blank channel",
      input: makeCompleteKeyInput({ runtimeIdentity: { ...baseForValidation.runtimeIdentity, channel: "" } }),
      substr: "version/channel",
    },
    {
      name: "runtime bad launchForm",
      input: makeCompleteKeyInput({
        runtimeIdentity: { ...baseForValidation.runtimeIdentity, launchForm: "wasm" as "source" },
      }),
      substr: "launchForm",
    },
    {
      name: "runtime bad hostExecutableDigest",
      input: makeCompleteKeyInput({
        runtimeIdentity: { ...baseForValidation.runtimeIdentity, hostExecutableDigest: "bad" },
      }),
      substr: "hostExecutableDigest",
    },
    {
      name: "runtime blank v8Version",
      input: makeCompleteKeyInput({ runtimeIdentity: { ...baseForValidation.runtimeIdentity, v8Version: "" } }),
      substr: "v8Version",
    },
    {
      name: "runtime blank bundledCheckerVersion",
      input: makeCompleteKeyInput({
        runtimeIdentity: { ...baseForValidation.runtimeIdentity, bundledCheckerVersion: "" },
      }),
      substr: "bundledCheckerVersion",
    },
    {
      name: "runtime bad declarationsDigest",
      input: makeCompleteKeyInput({
        runtimeIdentity: { ...baseForValidation.runtimeIdentity, declarationsDigest: "bad" },
      }),
      substr: "declarationsDigest",
    },
    {
      name: "runtime bad nodeToolHostDigest under deno engine",
      input: makeCompleteKeyInput({
        runtimeIdentity: { ...baseForValidation.runtimeIdentity, nodeToolHostDigest: "bad" },
      }),
      substr: "nodeToolHostDigest",
    },
    {
      name: "runtime missing nodeToolHostDigest under deno engine",
      input: makeCompleteKeyInput({
        runtimeIdentity: {
          ...baseForValidation.runtimeIdentity,
          engine: "deno",
          realNodeHostVerified: true,
          nodeToolHostDigest: undefined,
        },
      }),
      substr: "nodeToolHostDigest",
    },
    {
      name: "runtime bad nodeToolHostDigest under node engine",
      input: makeCompleteKeyInput({
        runtimeIdentity: {
          ...baseForValidation.runtimeIdentity,
          engine: "node",
          realNodeHostVerified: true,
          nodeToolHostDigest: "bad",
        },
      }),
      substr: "nodeToolHostDigest",
    },
    {
      name: "deno shim pretending to be Node under node engine",
      input: makeCompleteKeyInput({
        runtimeIdentity: { ...baseForValidation.runtimeIdentity, engine: "node", realNodeHostVerified: false },
      }),
      substr: "deno shim",
    },
    {
      name: "deno shim pretending to be Node under deno engine",
      input: makeCompleteKeyInput({
        runtimeIdentity: { ...baseForValidation.runtimeIdentity, engine: "deno", realNodeHostVerified: false },
      }),
      substr: "deno shim",
    },
    {
      name: "unverified Node tool host under deno engine",
      input: makeCompleteKeyInput({
        runtimeIdentity: { ...baseForValidation.runtimeIdentity, engine: "deno", realNodeHostVerified: undefined },
      }),
      substr: "realNodeHostVerified=true",
    },
    {
      name: "compiled missing compiledIdentity",
      input: makeCompleteKeyInput({
        runtimeIdentity: { ...baseForValidation.runtimeIdentity, launchForm: "compiled", compiledIdentity: undefined },
      }),
      substr: "compiled runtimeIdentity",
    },
    {
      name: "compiled bad denortDigest",
      input: makeCompleteKeyInput({
        runtimeIdentity: {
          ...baseForValidation.runtimeIdentity,
          launchForm: "compiled",
          compiledIdentity: {
            denortDigest: "bad",
            compilerDigest: sha("2"),
            buildInputsDigest: sha("3"),
            artifactDigest: sha("4"),
          },
        },
      }),
      substr: "compiled runtimeIdentity",
    },
    {
      name: "compiled bad compilerDigest",
      input: makeCompleteKeyInput({
        runtimeIdentity: {
          ...baseForValidation.runtimeIdentity,
          launchForm: "compiled",
          compiledIdentity: {
            denortDigest: sha("1"),
            compilerDigest: "bad",
            buildInputsDigest: sha("3"),
            artifactDigest: sha("4"),
          },
        },
      }),
      substr: "compiled runtimeIdentity",
    },
    {
      name: "compiled bad buildInputsDigest",
      input: makeCompleteKeyInput({
        runtimeIdentity: {
          ...baseForValidation.runtimeIdentity,
          launchForm: "compiled",
          compiledIdentity: {
            denortDigest: sha("1"),
            compilerDigest: sha("2"),
            buildInputsDigest: "bad",
            artifactDigest: sha("4"),
          },
        },
      }),
      substr: "compiled runtimeIdentity",
    },
    {
      name: "compiled bad artifactDigest",
      input: makeCompleteKeyInput({
        runtimeIdentity: {
          ...baseForValidation.runtimeIdentity,
          launchForm: "compiled",
          compiledIdentity: {
            denortDigest: sha("1"),
            compilerDigest: sha("2"),
            buildInputsDigest: sha("3"),
            artifactDigest: "bad",
          },
        },
      }),
      substr: "compiled runtimeIdentity",
    },
    {
      name: "inputs incomplete with reason",
      input: makeCompleteKeyInput({
        inputs: { ...baseForValidation.inputs, complete: false, incompleteReason: "dynamic import unmodeled" },
      }),
      substr: "dynamic import unmodeled",
    },
    {
      name: "inputs incomplete default reason",
      input: makeCompleteKeyInput({ inputs: { ...baseForValidation.inputs, complete: false } }),
      substr: "target file inputs are marked incomplete",
    },
    {
      name: "inputs invalid source digest",
      input: makeCompleteKeyInput({ inputs: { ...baseForValidation.inputs, sources: { "src/a.ts": "missing" } } }),
      substr: "inputs.sources contains missing or invalid digest for src/a.ts",
    },
    {
      name: "inputs empty key path",
      input: makeCompleteKeyInput({ inputs: { ...baseForValidation.inputs, tests: { "": sha("1") } } }),
      substr: "inputs.tests contains missing or invalid digest for <empty>",
    },
    {
      name: "comparisonInputs blank baseSha",
      input: makeCompleteKeyInput({ comparisonInputs: { corpusScope: "target-scope", baseSha: "  " } }),
      substr: "comparisonInputs.baseSha cannot be empty",
    },
    {
      name: "comparisonInputs NaN baselinePct",
      input: makeCompleteKeyInput({ comparisonInputs: { corpusScope: "target-scope", baselinePct: Number.NaN } }),
      substr: "baselinePct must be finite",
    },
    {
      name: "comparisonInputs Infinity baselinePct",
      input: makeCompleteKeyInput({
        comparisonInputs: { corpusScope: "target-scope", baselinePct: Number.POSITIVE_INFINITY },
      }),
      substr: "baselinePct must be finite",
    },
    {
      name: "comparisonInputs NaN proposedPct",
      input: makeCompleteKeyInput({ comparisonInputs: { corpusScope: "target-scope", proposedPct: Number.NaN } }),
      substr: "proposedPct must be finite",
    },
    {
      name: "G5 selected-files rejected",
      input: makeCompleteKeyInput({
        gate: "G5",
        comparisonInputs: {
          corpusScope: "selected-files",
          corpusFilesDigest: sha("1"),
          baselineDigest: "none",
          baseSha: "a".repeat(40),
        },
      }),
      substr: "G5 requires full-corpus",
    },
    {
      name: "G5 missing corpusFilesDigest",
      input: makeCompleteKeyInput({
        gate: "G5",
        comparisonInputs: { corpusScope: "full-corpus", baselineDigest: "none", baseSha: "a".repeat(40) },
      }),
      substr: "corpusFilesDigest",
    },
    {
      name: "G5 missing baselineDigest",
      input: makeCompleteKeyInput({
        gate: "G5",
        comparisonInputs: { corpusScope: "full-corpus", corpusFilesDigest: sha("1"), baseSha: "a".repeat(40) },
      }),
      substr: "baselineDigest",
    },
    {
      name: "G5 missing baseSha",
      input: makeCompleteKeyInput({
        gate: "G5",
        comparisonInputs: { corpusScope: "full-corpus", corpusFilesDigest: sha("1"), baselineDigest: "none" },
      }),
      substr: "G5 requires comparisonInputs.baseSha",
    },
  ];

  test.each(invalidKeyCases)("rejects $name", ({ input, substr }) => {
    const res = validateKeyCompleteness(input);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.incomplete).toBe(true);
      expect(res.reasons.join("; ")).toContain(substr);
    }
    expect(computeGateCacheKey(input).ok).toBe(false);
  });

  test("accepts node runtime identity without nodeToolHostDigest", () => {
    const base = makeCompleteKeyInput();
    expect(
      validateKeyCompleteness(
        makeCompleteKeyInput({
          runtimeIdentity: {
            ...base.runtimeIdentity,
            engine: "node",
            realNodeHostVerified: true,
            nodeToolHostDigest: undefined,
          },
        }),
      ),
    ).toEqual({ ok: true });
  });

  test("accepts darwin execution identity without libc and optional image version", () => {
    const base = makeCompleteKeyInput();
    expect(
      validateKeyCompleteness(
        makeCompleteKeyInput({
          os: "darwin",
          arch: "arm64",
          executionIdentity: {
            ...base.executionIdentity,
            os: "darwin",
            arch: "arm64",
            platform: "darwin-arm64",
            imageIdentity: { digest: sha("7") },
            hostCharacteristics: { kernel: "24.0.0", cpu: "Apple M3", virtualization: "none" },
          },
          comparisonInputs: { corpusScope: "target-scope" },
        }),
      ),
    ).toEqual({ ok: true });
    expect(
      validateKeyCompleteness(
        makeCompleteKeyInput({
          runtimeIdentity: { ...base.runtimeIdentity, engine: "node", realNodeHostVerified: undefined },
        }),
      ),
    ).toEqual({ ok: true });
  });

  test("accepts complete full-corpus G5 comparison inputs", () => {
    expect(
      computeGateCacheKey(
        makeCompleteKeyInput({
          gate: "G5",
          comparisonInputs: {
            corpusScope: "full-corpus",
            corpusFilesDigest: sha("1"),
            baselineDigest: "none",
            baseSha: "a".repeat(40),
          },
        }),
      ).ok,
    ).toBe(true);
  });

  test("validateStageIdentities reports missing execution and runtime identity fields", () => {
    const base = makeCompleteKeyInput();
    expect(validateStageIdentities(base.executionIdentity, base.runtimeIdentity)).toBeUndefined();
    const badExec = validateStageIdentities({ ...base.executionIdentity, os: "" }, base.runtimeIdentity);
    expect(badExec).toContain("executionIdentity missing os or arch");
    expect(badExec).toContain("forcing uncached full checks");
    const badRt = validateStageIdentities(base.executionIdentity, { ...base.runtimeIdentity, v8Version: "" });
    expect(badRt).toContain("runtimeIdentity missing v8Version");
    expect(badRt).toContain("forcing uncached full checks");
  });

  test("hashRepoFiles sorts deduplicated paths and reports missing roots with sorted missing list", () => {
    const dir = makeTempDir("superman-key-sort-");
    writeFileSync(join(dir, "z.ts"), "export const z = 1;\n");
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    const sortedHashes = hashRepoFiles(dir, ["z.ts", "a.ts", "a.ts"]);
    expect(sortedHashes.ok).toBe(true);
    if (sortedHashes.ok) expect(Object.keys(sortedHashes.hashes)).toEqual(["a.ts", "z.ts"]);
    expect(hashRepoFiles(join(dir, "missing-root"), ["z.ts", "a.ts"])).toEqual({
      ok: false,
      missing: ["a.ts", "z.ts"],
    });
  });

  test("resolveCheckerIdentity hashes absolute packageFiles without a repo root and fails when one is missing", () => {
    const dir = makeTempDir("superman-key-noroot-");
    const absA = join(dir, "a.ts");
    const absB = join(dir, "z.ts");
    writeFileSync(absA, "export const a = 1;\n");
    writeFileSync(absB, "export const z = 1;\n");
    const noRoot1 = resolveCheckerIdentity({
      name: "pkgtool",
      version: "1.0.0",
      binaryPath: absB,
      packageFiles: [absA, absB],
    });
    expect(noRoot1.ok).toBe(true);
    writeFileSync(absA, "export const a = 2;\n");
    const noRoot2 = resolveCheckerIdentity({
      name: "pkgtool",
      version: "1.0.0",
      binaryPath: absB,
      packageFiles: [absA, absB],
    });
    expect(noRoot2.ok).toBe(true);
    if (noRoot1.ok && noRoot2.ok) expect(noRoot2.identity.contentDigest).not.toBe(noRoot1.identity.contentDigest);
    expect(
      resolveCheckerIdentity({
        name: "pkgtool",
        version: "1.0.0",
        binaryPath: absB,
        packageFiles: [absA, join(dir, "missing.ts")],
      }).ok,
    ).toBe(false);
  });

  test("resolveCheckerBinaryPath finds local node_modules/.bin biome when PATH is empty", () => {
    const dir = makeTempDir("superman-key-biome-local-");
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    const localBiome = join(dir, "node_modules", ".bin", "biome");
    writeFileSync(localBiome, "#!/bin/sh\necho biome\n");
    expect(resolveCheckerBinaryPath({ toolName: "biome", scanRoot: dir, env: { PATH: "" } })).toBe(localBiome);
    expect(hashCheckerBinaryImplementation({ name: "biome", binaryPath: localBiome }).ok).toBe(true);
  });
});
