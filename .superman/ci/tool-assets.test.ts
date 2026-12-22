import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { explicitDeno, fixtureEnvironment, readRegularJson, runOwned } from "./raw-fixture.ts";

const repository = realpathSync(resolve(import.meta.dirname, "../.."));
const toolAssetsPath = join(repository, ".superman/ci/tool-assets.json");
const bootstrapPath = join(repository, ".superman/ci/bootstrap.json");
const isolated = fixtureEnvironment();

const REVIEWED_ARCHGATE_VERSION = "0.63.0";
const EXPECTED_DENO_COMMIT = "2dd4b99cebf52880ce1a8549fb4bdb2b5850335f";
const EXPECTED_REVIEWED_RECORD = ".scratch/tool-pins-2026-12/deno-2.9.9-artifact-candidate.md";

const EXPECTED_TARGETS = {
  "darwin-arm64": {
    denoTarget: "aarch64-apple-darwin",
    denoZip: "09a92f9c78ae8f6215631156dd5585f038aa81f9e20d185d6f8a7dcfe925e17f",
    denoBin: "ae2721a7c8ab143131475fe3c28f36ac8b8a0fc0570821cb441e39e2f9e7f98d",
    denortZip: "ca4d63d5638b6b6720d9248fb2d6e9fbf544fb85bc4c40857da64cf53f019ea4",
    denortBin: "eb4c77a3f37f09d48aa05f038d46b19dc8adc81086e262b0dcc68232a711f3ad",
  },
  "linux-x64": {
    denoTarget: "x86_64-unknown-linux-gnu",
    denoZip: "96d071a7efe3104f3aab665ea4cfd7be8268a9b0e1ecdb4648b0108da91dd909",
    denoBin: "db2a5857522380eb5181819a52be76d0d2dec03145873e0da95a322bf9ebd730",
    denortZip: "9cbcc94e9b9bd69f03fe3bd5dbfe337bca29b9a9b9431b2afc59bc6c66c2f53e",
    denortBin: "9c27f5ffb896967d3d821f00919dbab24baa41442fbaacec8e3c506350dc69cf",
  },
  "linux-arm64": {
    denoTarget: "aarch64-unknown-linux-gnu",
    denoZip: "038787cef2029b4c8260abfea17bbfd7b7af2d62e023d4d629d0006848c36df1",
    denoBin: "f09244447cc8b457198f4979fd1533b7ad6d65816ac5260aecbe8d1d508e12a5",
    denortZip: "9af1edf47e824331954b4032a7d6496ab9d80c68216869ab5cfb90c14f0ce91f",
    denortBin: "4b76d4f47dd356eaf749e55f71d45aca7aeff214f86d35cb8357b9d8e76a4447",
  },
} as const;

type PlatformKey = keyof typeof EXPECTED_TARGETS;

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

type Admission = { status?: string; approval?: string };
type ToolAsset = Admission & { version: string; [platform: string]: unknown };

const REQUIRED_PLATFORMS = {
  archgate: ["darwin-arm64", "linux-x64", "linux-arm64"],
  trivy: ["linux-x64", "darwin-arm64"],
  deno: ["darwin-arm64", "linux-x64", "linux-arm64"],
  denort: ["darwin-arm64", "linux-x64", "linux-arm64"],
};

test("tool-assets.json registers an accepted, approved asset for every required tool and platform", () => {
  const assets = readRegularJson<Record<string, ToolAsset | undefined>>(toolAssetsPath);
  for (const [tool, platforms] of Object.entries(REQUIRED_PLATFORMS)) {
    const entry = assets[tool];
    assert.ok(entry, `missing tool ${tool}`);
    assert.notEqual(entry.status, "candidate", `${tool} must not be a candidate`);
    for (const platform of platforms) {
      const asset = entry[platform] as Admission | undefined;
      assert.ok(asset, `missing asset ${tool}.${platform}`);
      assert.equal(asset.status ?? entry.status, "accepted", `${tool}.${platform} must be accepted`);
      assert.ok((asset.approval ?? entry.approval)?.trim(), `${tool}.${platform} must name its approval record`);
    }
  }
});

test("tool-assets.json and bootstrap.json pin the same Archgate and Trivy versions", () => {
  const assets = readRegularJson<Record<string, ToolAsset | undefined>>(toolAssetsPath);
  const pinned = readRegularJson<{ tools: Record<string, string | undefined> }>(bootstrapPath).tools;
  for (const tool of ["archgate", "trivy"]) {
    assert.ok(pinned[tool], `bootstrap.json must pin ${tool}`);
    assert.equal(assets[tool]?.version, pinned[tool], `${tool}.version must equal its bootstrap.json pin`);
  }
});

test("tool-assets.json pins the accepted Deno 2.9.9 compiler and denort digests for every release platform", () => {
  type PlatformPin = { target?: string; url: string; sha256: string; binarySha256: string };
  type ToolEntry = {
    version: string;
    status?: string;
    approval?: string;
    sourceCommit?: string;
  } & Partial<Record<PlatformKey, PlatformPin>>;

  const assets = readRegularJson<{ deno?: ToolEntry; denort?: ToolEntry }>(toolAssetsPath);
  assert.ok(assets.deno, "tool-assets.json missing deno entry");
  assert.ok(assets.denort, "tool-assets.json missing denort entry");

  for (const [label, entry] of [
    ["deno", assets.deno],
    ["denort", assets.denort],
  ] as const) {
    assert.equal(entry.version, "2.9.9", `${label}.version must be 2.9.9`);
    assert.equal(entry.status, "accepted", `${label}.status must be accepted`);
    assert.equal(
      typeof entry.approval === "string" && entry.approval.includes(EXPECTED_REVIEWED_RECORD),
      true,
      `${label}.approval must name the reviewed candidate record`,
    );
    assert.equal(entry.sourceCommit, EXPECTED_DENO_COMMIT, `${label}.sourceCommit mismatch`);
    for (const disallowedKey of ["channel", "releaseTag", "reviewedRecord"]) {
      assert.equal(Object.hasOwn(entry, disallowedKey), false, `${label}.${disallowedKey} is not a known metadata key`);
    }
  }

  for (const [platform, expected] of Object.entries(EXPECTED_TARGETS) as Array<
    [PlatformKey, (typeof EXPECTED_TARGETS)[PlatformKey]]
  >) {
    const denoPin: PlatformPin | undefined = assets.deno[platform];
    assert.ok(denoPin, `tool-assets.json missing deno.${platform}`);
    assert.equal(
      denoPin.url,
      `https://github.com/denoland/deno/releases/download/v2.9.9/deno-${expected.denoTarget}.zip`,
    );
    assert.equal(denoPin.sha256, expected.denoZip);
    assert.equal(denoPin.binarySha256, expected.denoBin);

    const denortPin: PlatformPin | undefined = assets.denort[platform];
    assert.ok(denortPin, `tool-assets.json missing denort.${platform}`);
    assert.equal(denortPin.target, expected.denoTarget);
    assert.equal(
      denortPin.url,
      `https://github.com/denoland/deno/releases/download/v2.9.9/denort-${expected.denoTarget}.zip`,
    );
    assert.equal(denortPin.sha256, expected.denortZip);
    assert.equal(denortPin.binarySha256, expected.denortBin);
  }
});

test("the local Deno binary matches the digest that tool-assets.json pins for this platform", () => {
  const assets = JSON.parse(readFileSync(toolAssetsPath, "utf8"));
  const platform = `${process.platform}-${process.arch}`;
  const expectedDeno = assets.deno?.[platform]?.binarySha256;
  assert.ok(expectedDeno, `the pinned deno digest for ${platform} is not registered`);
  assert.equal(sha256(readFileSync(explicitDeno())), expectedDeno);
});

test("the local Archgate binary reports the reviewed version", () => {
  const archgate = process.env.ARCHGATE_BIN;
  assert.ok(archgate, "an explicit archgate path is required");
  const archgateVersion = runOwned(archgate, ["--version"], {
    cwd: repository,
    env: isolated,
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
  });
  assert.equal(archgateVersion.status, 0, archgateVersion.stderr);
  assert.match(archgateVersion.stdout, new RegExp(`\\b${REVIEWED_ARCHGATE_VERSION}\\b`, "u"));
});

test("tool-assets.json names the four runtime manifests in deno.digests and each committed manifest matches its digest", () => {
  const assets = JSON.parse(readFileSync(join(repository, ".superman/ci/tool-assets.json"), "utf8")) as {
    deno?: { digests?: Array<{ name: string; path: string; sha256: string }> };
  };
  const digests = assets.deno?.digests ?? [];
  assert.deepEqual(
    digests.map((entry) => entry.name),
    ["runtime-config", "runtime-capabilities", "runtime-env", "runtime-declaration"],
  );
  for (const entry of digests) {
    const filePath = resolve(repository, entry.path);
    assert.equal(existsSync(filePath), true, `missing runtime manifest: ${entry.path}`);
    const actual = createHash("sha256").update(readFileSync(filePath)).digest("hex");
    assert.equal(actual, entry.sha256, `digest mismatch for ${entry.name} (${entry.path})`);
  }
});
