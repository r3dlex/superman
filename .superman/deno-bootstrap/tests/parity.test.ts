// Stage A parity suite for the operational Deno root.
//
// Each test drives the pinned Deno runtime as an owned child (and where a Node
// counterpart exists, compares what both hosts observe over the same fixture).
// Every fixture writes to a `mkdtempSync` root; nothing is written into the
// repository tree.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { fixture, fixtureEnvironment, runOwned } from "../../ci/raw-fixture.ts";
import { DENO_LAUNCH_FLAGS, DENO_PERMISSIONS } from "../exec.ts";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const denoRoot = join(repository, ".superman/deno-bootstrap");
const siblingEntry = join(denoRoot, "raw-gates.ts");
const isolated = fixtureEnvironment();

function explicitDeno(): string {
  const binary = process.env.SUPERMAN_DENO_BIN;
  if (!binary) throw new Error("explicit Deno path is required");
  if (binary === process.execPath) throw new Error("Node is not a Deno launch fallback");
  return binary;
}

function denoProfile(): string[] {
  return [...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS];
}

function fixtureEnv(root: string, branch: string, extra: Record<string, string | undefined> = {}) {
  return {
    ...isolated,
    PATH: `${join(root, ".tools")}${delimiter}${isolated.PATH}`,
    HEAD_REF: branch,
    NODE_TEST_CONTEXT: undefined,
    ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
    ...extra,
  };
}

function runDenoGate(
  repo: { root: string },
  gate: string,
  branch: string,
  args: string[] = [],
  extra: Record<string, string | undefined> = {},
) {
  const receiptPath = join(repo.root, ".git", "receipt-deno.json");
  rmSync(receiptPath, { force: true });
  const result = runOwned(
    explicitDeno(),
    ["run", ...denoProfile(), siblingEntry, "--gate", gate, "--receipt", receiptPath, ...args],
    {
      cwd: repo.root,
      env: fixtureEnv(repo.root, branch, extra),
      encoding: "utf8",
      shell: false,
      timeout: 600_000,
    },
  );
  assert.ifError(result.error);
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    receipt: existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, "utf8")) : undefined,
  };
}

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Build a valid minimal zip archive (deflate method 8 or stored method 0) with the given entries. */
function buildZip(entries: { name: string; content: Buffer; method?: 0 | 8 }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { name, content, method = 8 } of entries) {
    const nameBytes = Buffer.from(name, "utf8");
    const compressed = method === 0 ? content : deflateRawSync(content);
    const crc = crc32(content);
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);
    locals.push(local, compressed);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centrals.push(central);
    offset += local.length + compressed.length;
  }
  const centralSize = centrals.reduce((sum, buf) => sum + buf.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

test("operational Deno modules never import from the retired Node graph (../ci/)", () => {
  const members = readdirSync(denoRoot, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => entry.name)
    .sort();
  assert.ok(members.length >= 12, "expected operational Deno modules");
  for (const member of members) {
    const source = readFileSync(join(denoRoot, member), "utf8");
    const stripped = source.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|[^:])\/\/.*$/gmu, "$1");
    for (const match of stripped.matchAll(
      /\bfrom\s*["']([^"']+)["']|\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/gu,
    )) {
      const spec = match[1] ?? match[2] ?? "";
      assert.ok(
        !spec.includes("../ci/"),
        `operational Deno module ${member} must not import from the Node graph: ${spec}`,
      );
    }
  }
});

test("the Deno replay confirms a newly added src/ module via TS2307 (decisions 14-15)", (t) => {
  const repo = fixture(t, "ticket/demo-01");
  repo.write("src/added.ts", "export function addedValue() { return 42; }\n");
  repo.write(
    "test/added.test.ts",
    'import { expect, test } from "vitest"; import { addedValue } from "../src/added.ts"; test("added module", () => expect(addedValue()).toBe(42));\n',
  );
  repo.commit();
  const deno = runDenoGate(repo, "G9", "ticket/demo-01");
  assert.equal(deno.status, 0, deno.output);
  const replay = deno.receipt?.behaviorReplay as {
    baseOutcome?: { status?: string; category?: string; testsCompleted?: number };
    candidateOutcome?: { status?: string; testsCompleted?: number };
  };
  assert.deepEqual(replay.baseOutcome, { status: "fail", category: "missing-module", testsCompleted: 1 });
  assert.deepEqual(replay.candidateOutcome, { status: "pass", testsCompleted: 1 });
});

test("the Deno provisionTools extracts .zip archives, checks binarySha256, sets 0o755, and exports SUPERMAN_DENO_BIN", (t) => {
  const root = mkdtempSync(join(tmpdir(), "superman-deno-provision-zip-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = Buffer.from(`#!${process.execPath}\nconsole.log("deno 2.9.8 (stable, release)");\n`, "utf8");
  const validZip = buildZip([{ name: "deno", content: script }]);
  const storedZip = buildZip([{ name: "deno", content: script, method: 0 }]);
  const missingEntryZip = buildZip([{ name: "other", content: script }]);
  const notZip = Buffer.from("not a zip archive", "utf8");
  const badCentralZip = Buffer.from(validZip);
  const centralOffset = badCentralZip.readUInt32LE(badCentralZip.length - 6);
  badCentralZip.writeUInt32LE(0xdeadbeef, centralOffset);
  const badLocalZip = Buffer.from(validZip);
  badLocalZip.writeUInt32LE(0xdeadbeef, 0);
  const badMethodZip = Buffer.from(storedZip);
  badMethodZip.writeUInt16LE(9, badMethodZip.readUInt32LE(badMethodZip.length - 6) + 10);
  const badSizeZip = Buffer.from(storedZip);
  badSizeZip.writeUInt32LE(script.length + 1, badSizeZip.readUInt32LE(badSizeZip.length - 6) + 24);
  const writeZipCase = (name: string, bytes: Buffer) => {
    const file = join(root, name);
    writeFileSync(file, bytes);
    return { file, sha: createHash("sha256").update(bytes).digest("hex") };
  };
  const validZipCase = writeZipCase("deno.zip", validZip);
  const storedZipCase = writeZipCase("stored.zip", storedZip);
  const missingZipCase = writeZipCase("missing.zip", missingEntryZip);
  const notZipCase = writeZipCase("not.zip", notZip);
  const badCentralCase = writeZipCase("bad-central.zip", badCentralZip);
  const badLocalCase = writeZipCase("bad-local.zip", badLocalZip);
  const badMethodCase = writeZipCase("bad-method.zip", badMethodZip);
  const badSizeCase = writeZipCase("bad-size.zip", badSizeZip);
  const binarySha = createHash("sha256").update(script).digest("hex");
  const driver = join(root, "driver.ts");
  writeFileSync(
    driver,
    `import { provisionTools } from ${JSON.stringify(`file://${join(denoRoot, "provision-tools.ts")}`)};
import { readFileSync } from "node:fs";
const root = ${JSON.stringify(root)};
const authority = { environment: root + "/env", path: root + "/path" };
const runOne = (label: string, file: string, sha: string, extra: Record<string, string> = {}) =>
  provisionTools({
    expected: "darwin-arm64",
    platform: "darwin-arm64",
    tools: ["deno"],
    policy: {
      deno: {
        version: "2.9.8",
        "darwin-arm64": {
          url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-aarch64-apple-darwin.zip",
          sha256: sha,
          ...extra,
        },
      },
    },
    acquire: async () => readFileSync(file),
    directory: root + "/" + label,
    authority: label === "ok" ? authority : undefined,
    env: { PATH: Deno.env.get("PATH") },
  });
const catchOne = async (label: string, file: string, sha: string, extra: Record<string, string> = {}) => {
  try {
    await runOne(label, file, sha, extra);
    return "accepted";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};
const ok = await runOne("ok", ${JSON.stringify(validZipCase.file)}, ${JSON.stringify(validZipCase.sha)}, { binarySha256: ${JSON.stringify(binarySha)} });
const stored = await runOne("stored", ${JSON.stringify(storedZipCase.file)}, ${JSON.stringify(storedZipCase.sha)}, { binarySha256: ${JSON.stringify(binarySha)} });
const mismatch = await catchOne("mismatch", ${JSON.stringify(validZipCase.file)}, ${JSON.stringify(validZipCase.sha)}, { binarySha256: "0".repeat(64) });
const absent = await catchOne("absent", ${JSON.stringify(missingZipCase.file)}, ${JSON.stringify(missingZipCase.sha)});
const notAZip = await catchOne("not-zip", ${JSON.stringify(notZipCase.file)}, ${JSON.stringify(notZipCase.sha)});
const badCentral = await catchOne("bad-central", ${JSON.stringify(badCentralCase.file)}, ${JSON.stringify(badCentralCase.sha)});
const badLocal = await catchOne("bad-local", ${JSON.stringify(badLocalCase.file)}, ${JSON.stringify(badLocalCase.sha)});
const badMethod = await catchOne("bad-method", ${JSON.stringify(badMethodCase.file)}, ${JSON.stringify(badMethodCase.sha)});
const badSize = await catchOne("bad-size", ${JSON.stringify(badSizeCase.file)}, ${JSON.stringify(badSizeCase.sha)});
console.log(JSON.stringify({
  ok,
  stored,
  env: readFileSync(authority.environment, "utf8"),
  path: readFileSync(authority.path, "utf8"),
  mismatch,
  absent,
  notAZip,
  badCentral,
  badLocal,
  badMethod,
  badSize,
}));
`,
  );
  mkdirSync(root, { recursive: true });
  const result = runOwned(explicitDeno(), ["run", ...denoProfile(), driver], {
    cwd: root,
    env: {
      PATH: isolated.PATH,
      HOME: root,
      TMPDIR: root,
      ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
    },
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  const payload = JSON.parse(result.stdout) as {
    ok: { binary: string; version: string; digest: string }[];
    stored: { binary: string; version: string; digest: string }[];
    env: string;
    path: string;
    mismatch: string;
    absent: string;
    notAZip: string;
    badCentral: string;
    badLocal: string;
    badMethod: string;
    badSize: string;
  };
  assert.equal(payload.ok[0]?.version, "deno 2.9.8 (stable, release)");
  assert.equal(payload.stored[0]?.version, "deno 2.9.8 (stable, release)");
  assert.equal(statSync(payload.ok[0].binary).mode & 0o777, 0o755);
  assert.match(payload.env, /^DENO_BIN=/mu);
  assert.match(payload.env, /^SUPERMAN_DENO_BIN=/mu);
  assert.match(payload.path, /superman-deno/u);
  assert.match(payload.mismatch, /^deno executable checksum mismatch:/u);
  assert.equal(payload.absent, "deno is not in the downloaded archive");
  assert.match(payload.notAZip, /no end-of-central-directory record/u);
  assert.match(payload.badCentral, /central directory is malformed/u);
  assert.match(payload.badLocal, /local header for deno is malformed/u);
  assert.match(payload.badMethod, /unsupported compression method 9 for deno/u);
  assert.match(payload.badSize, /does not hold its recorded size/u);
});

const GREEN_VALUE_TEST =
  'import { expect, test } from "vitest";\nimport { value } from "../src/value.ts";\ntest("behavior", () => expect(value).toBe(0));\n';

test("the Deno G2 reads its Deno pin from tool-assets.json and checks both deno-bootstrap and tracked non-test src/**/*.ts", (t) => {
  const repo = fixture(t, "ticket/demo-01");
  repo.write("src/helper.ts", "export const helper = 0;\n");
  repo.write("src/value.ts", 'import { helper } from "./helper.ts";\nexport const value = helper;\n');
  repo.write(
    "src/value.test.ts",
    'import { expect, test } from "vitest"; import { value } from "./value.ts"; test("behavior", () => expect(value).toBe(0));\n',
  );
  repo.commit();
  const observed = runDenoGate(repo, "G2", "ticket/demo-01");
  assert.equal(observed.status, 0, observed.output);
  const g2 = observed.receipt?.results?.[0] as {
    status?: string;
    denoCheck?: { product?: { status?: string; modules?: string[] }; scope?: string };
  };
  assert.equal(g2?.status, "pass");
  assert.equal(g2?.denoCheck?.scope, "the whole Deno operational graph");
  assert.deepEqual(g2?.denoCheck?.product, { status: "pass", modules: ["src/helper.ts", "src/value.ts"] });

  // A Deno-only type error in src/dir.ts (accepted by tsrs) fails G2 with Deno's diagnostic.
  const broken = fixture(t, "ticket/demo-01");
  broken.write("src/dir.ts", "export const dir: string = import.meta.dirname;\n");
  broken.write("test/value.test.ts", GREEN_VALUE_TEST);
  broken.commit();
  const brokenRun = runDenoGate(broken, "G2", "ticket/demo-01");
  assert.equal(brokenRun.status, 1, brokenRun.output);
  const brokenG2 = brokenRun.receipt?.results?.[0] as { status?: string; kind?: string; reason?: string };
  assert.equal(brokenG2?.status, "fail");
  assert.equal(brokenG2?.kind, "failed-command");
  assert.match(brokenG2?.reason ?? "", /TS2322/u);
  assert.match(brokenG2?.reason ?? "", /src\/dir\.ts/u);

  // When src/ has no .ts files, the product Deno check reports n/a (never pass).
  const emptySrc = fixture(t, "ticket/demo-01");
  rmSync(join(emptySrc.root, "src/value.ts"));
  emptySrc.write("test/support.ts", "export {};\n");
  emptySrc.commit();
  const emptyRun = runDenoGate(emptySrc, "G2", "ticket/demo-01");
  assert.equal(emptyRun.status, 0, emptyRun.output);
  const emptyG2 = emptyRun.receipt?.results?.[0] as {
    status?: string;
    denoCheck?: { product?: { status?: string; reason?: string } };
  };
  assert.equal(emptyG2?.status, "pass");
  assert.equal(emptyG2?.denoCheck?.product?.status, "n/a");
  assert.match(emptyG2?.denoCheck?.product?.reason ?? "", /no product source/u);

  // Removing ci.template.yml does not break G2 when tool-assets.json declares the Deno pin.
  const copyDir = mkdtempSync(join(tmpdir(), "superman-deno-g2-assets-"));
  t.after(() => rmSync(copyDir, { recursive: true, force: true }));
  const copyDeno = join(copyDir, "deno-bootstrap");
  const copyCi = join(copyDir, "ci");
  cpSync(denoRoot, copyDeno, { recursive: true });
  mkdirSync(copyCi, { recursive: true });
  cpSync(join(repository, ".superman/ci/tool-assets.json"), join(copyCi, "tool-assets.json"));
  rmSync(join(copyDeno, "ci.template.yml"), { force: true });
  const receiptPath = join(repo.root, ".git", "receipt-deno-assets.json");
  const noTemplate = runOwned(
    explicitDeno(),
    ["run", ...denoProfile(), join(copyDeno, "raw-gates.ts"), "--gate", "G2", "--receipt", receiptPath],
    {
      cwd: repo.root,
      env: fixtureEnv(repo.root, "ticket/demo-01"),
      encoding: "utf8",
      shell: false,
      timeout: 600_000,
    },
  );
  assert.equal(noTemplate.status, 0, `${noTemplate.stdout}${noTemplate.stderr}`);
});

function standInTrivy(repo: { root: string }): string {
  const trivyVersion = (
    JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8")) as { tools: { trivy: string } }
  ).tools.trivy;
  const binary = join(repo.root, ".git/trivy-stand-in");
  writeFileSync(
    binary,
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log(${JSON.stringify(`Version: ${trivyVersion}`)});
  process.exit(0);
}
console.log(JSON.stringify({ CreatedAt: new Date().toISOString(), Results: [] }));
process.exit(0);
`,
    { mode: 0o755 },
  );
  return binary;
}

test("the Deno G11 delegates on nightly off linux-x64 and raw-gates validates --mutation-lane", (t) => {
  const repo = fixture(t, "ticket/demo-01");
  repo.commit();
  const trivy = standInTrivy(repo);
  // Calling directGate("G11", { ..., stage: "nightly" }) directly on non-linux/x64 delegates to linux-x64.
  const probeDir = mkdtempSync(join(tmpdir(), "superman-deno-g11-nightly-"));
  t.after(() => rmSync(probeDir, { recursive: true, force: true }));
  const probe = join(probeDir, "probe.ts");
  writeFileSync(
    probe,
    `import { directGate, GateFailure } from ${JSON.stringify(`file://${join(denoRoot, "direct-gates.ts")}`)};
const result = await directGate("G11", {
  root: ${JSON.stringify(repo.root)},
  baseSha: ${JSON.stringify(repo.baseSha)},
  headSha: ${JSON.stringify(repo.baseSha)},
  branch: "main",
  env: Deno.env.toObject(),
  tools: {},
  stage: "nightly",
});
const failure = new GateFailure("slow-lane-required", "over budget", { slowLane: { required: true, mutants: 50, budget: 40 } });
console.log(JSON.stringify({ result, kind: failure.kind, evidence: failure.evidence }));
`,
  );
  const probeRun = runOwned(explicitDeno(), ["run", ...denoProfile(), probe], {
    cwd: repo.root,
    env: fixtureEnv(repo.root, "main", { TRIVY_BIN: trivy }),
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
  });
  assert.ifError(probeRun.error);
  assert.equal(probeRun.status, 0, `${probeRun.stdout}${probeRun.stderr}`);
  const parsed = JSON.parse(probeRun.stdout) as {
    result: { gate: string; status: string; reason?: string };
    kind: string;
    evidence?: { slowLane?: { required: boolean; mutants: number; budget: number } };
  };
  if (!(process.platform === "linux" && process.arch === "x64")) {
    assert.equal(parsed.result.status, "n/a");
    assert.match(parsed.result.reason ?? "", /delegated to the required linux-x64 CI leg/u);
  } else {
    assert.equal(parsed.result.status, "pass");
  }
  assert.equal(parsed.kind, "slow-lane-required");
  assert.deepEqual(parsed.evidence, { slowLane: { required: true, mutants: 50, budget: 40 } });

  // raw-gates validates --mutation-lane (valid only with --gate G6, value fast|slow)
  const badGate = runDenoGate(repo, "G5", "ticket/demo-01", ["--mutation-lane", "slow"]);
  assert.equal(badGate.status, 1, badGate.output);
  assert.match(badGate.output, /--mutation-lane is fast or slow, with --gate G6/u);
  const badValue = runDenoGate(repo, "G6", "ticket/demo-01", ["--mutation-lane", "bogus"]);
  assert.equal(badValue.status, 1, badValue.output);
  assert.match(badValue.output, /--mutation-lane is fast or slow, with --gate G6/u);
  const slowOpt = runDenoGate(repo, "G6", "ticket/demo-01", ["--mutation-lane", "slow"]);
  assert.equal(slowOpt.receipt?.mutationLane, "slow", slowOpt.output);
});

/** Build a quality-ready fixture repo with jscpd + stryker config and optional mutation policy. */
function qualityParityFixture(
  t: Parameters<typeof fixture>[0],
  files: Record<string, string>,
  mutationPolicy: Record<string, unknown> = {},
) {
  const repo = fixture(t, "ticket/demo-01");
  for (const file of [".jscpd.json", "stryker.config.json", "vitest.config.stryker.ts", "pnpm-lock.yaml", ".npmrc"])
    repo.write(file, readFileSync(join(repository, file), "utf8"));
  const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
  config.policyInputs.push(".jscpd.json", "stryker.config.json", "vitest.config.stryker.ts");
  config.quality = {
    duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
    mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], ...mutationPolicy },
  };
  repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  const pkg = JSON.parse(readFileSync(join(repository, "package.json"), "utf8"));
  repo.write(
    "package.json",
    JSON.stringify({
      name: "quality-parity-fixture",
      type: "module",
      packageManager: pkg.packageManager,
      engines: pkg.engines,
      devDependencies: pkg.devDependencies,
    }),
  );
  repo.write(".gitignore", "node_modules\n.tools/\n.superman-ci/\n.stryker-tmp/\nstryker-setup-*.js\n");
  rmSync(join(repo.root, "src/value.ts"));
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const [file, content] of Object.entries(files)) repo.write(file, content);
  repo.commit();
  return repo;
}

test("the Deno G5 handles below-clone-floor files with empty and mixed corpora", (t) => {
  // Single file below clone floor -> total.sources === 0 (empty formats), belowCloneFloor recorded.
  const tinyOnly = qualityParityFixture(t, {
    "src/tiny.ts": "export const tiny = 1;\n",
  });
  const denoTiny = runDenoGate(tinyOnly, "G5", "ticket/demo-01");
  assert.equal(denoTiny.status, 0, denoTiny.output);
  const denoG5 = denoTiny.receipt?.results?.[0] as {
    status?: string;
    metrics?: { sources?: number; jscpdPct?: number; clones?: number };
    evidence?: { belowCloneFloor?: { file: string; tokens: number; lines: number }[] };
  };
  assert.equal(denoG5?.status, "pass");
  assert.equal(denoG5?.metrics?.sources, 1);
  assert.equal(denoG5?.metrics?.jscpdPct, 0);
  assert.equal(denoG5?.metrics?.clones, 0);
  assert.equal(denoG5?.evidence?.belowCloneFloor?.length, 1);
  assert.equal(denoG5?.evidence?.belowCloneFloor?.[0]?.file, "src/tiny.ts");
  assert.ok((denoG5?.evidence?.belowCloneFloor?.[0]?.lines ?? 0) < 5);
  assert.ok((denoG5?.evidence?.belowCloneFloor?.[0]?.tokens ?? 0) < 50);
});

test("the Deno G6 implements changed-hunks PR lane, budget routing, ci deferral, mutation-survivor, and baseline refresh decision", (t) => {
  // 1. Missing/invalid budget is refused in changed-hunks mode.
  const badBudget = qualityParityFixture(
    t,
    { "src/a.ts": "export function add(x: number) { return x + 1; }\n" },
    { pullRequestSelection: "changed-hunks", budget: 0 },
  );
  const denoBadBudget = runDenoGate(badBudget, "G6", "ticket/demo-01");
  assert.equal(denoBadBudget.status, 1, denoBadBudget.output);
  assert.match(denoBadBudget.output, /needs a declared positive integer quality\.mutation\.budget/u);

  // 2. Establish a reviewed base with a recorded Deno ratchet for changed-hunks tests.
  const repo = qualityParityFixture(
    t,
    {
      "src/calc.ts": "export function inc(x: number) { return x + 1; }\n",
      "test/calc.test.ts":
        "import { expect, test } from 'vitest'; import { inc } from '../src/calc.ts'; test('inc', () => expect(inc(1)).toBe(2));\n",
    },
    { pullRequestSelection: "changed-hunks", budget: 2 },
  );
  const initRun = runDenoGate(repo, "G6", "ticket/demo-01");
  assert.equal(initRun.status, 0, initRun.output);
  const initEvidence = initRun.receipt?.results?.[0] as {
    evidence?: { qualityInputsHash?: string };
    metrics?: { mutationScore?: number };
  };
  const denoHash = initEvidence?.evidence?.qualityInputsHash;
  const initialScore = initEvidence?.metrics?.mutationScore;
  assert.ok(denoHash && typeof initialScore === "number", initRun.output);

  repo.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: initialScore, qualityInputsHash: denoHash }),
  );
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");

  // 3. Over-budget candidate: fast lane fails locally with slow-lane-required + slowLane evidence,
  //    defers under --stage ci with verdict "deferred", and passes under --mutation-lane slow.
  repo.write("src/added.ts", "export function compute(a: number, b: number) { return a > 0 ? a + b : a - b; }\n");
  repo.write(
    "test/added.test.ts",
    "import { expect, test } from 'vitest'; import { compute } from '../src/added.ts'; test('compute', () => { expect(compute(2, 3)).toBe(5); expect(compute(0, 3)).toBe(-3); expect(compute(-1, 3)).toBe(-4); });\n",
  );
  repo.commit();

  const ciFast = runDenoGate(repo, "G6", "ticket/demo-01", ["--stage", "ci", "--mutation-lane", "fast"]);
  assert.equal(ciFast.status, 0, ciFast.output);
  assert.equal(ciFast.receipt?.verdict, "deferred");
  const ciResult = ciFast.receipt?.results?.[0] as {
    status?: string;
    reason?: string;
    kind?: string;
    slowLane?: { required?: boolean; mutants?: number; budget?: number };
  };
  assert.equal(ciResult?.status, "deferred");
  assert.equal(ciResult?.reason, "slow lane: g6-slow carries the verdict");
  assert.equal(ciResult?.kind, "slow-lane-required");
  assert.equal(ciResult?.slowLane?.required, true);
  assert.equal(ciResult?.slowLane?.budget, 2);
  assert.ok((ciResult?.slowLane?.mutants ?? 0) > 2);

  const localFast = runDenoGate(repo, "G6", "ticket/demo-01", ["--mutation-lane", "fast"]);
  assert.equal(localFast.status, 1, localFast.output);
  assert.equal(localFast.receipt?.verdict, "fail");
  assert.equal(localFast.receipt?.results?.[0]?.kind, "slow-lane-required");

  const slowPass = runDenoGate(repo, "G6", "ticket/demo-01", ["--mutation-lane", "slow"]);
  assert.equal(slowPass.status, 0, slowPass.output);
  assert.equal(slowPass.receipt?.results?.[0]?.status, "pass");

  // 4. Surviving mutant on an added line -> fails with kind "mutation-survivor".
  repo.write("src/added.ts", "export function compute(a: number, b: number) { return a > 0 ? a + b : a - b; }\n");
  repo.write(
    "test/added.test.ts",
    "import { expect, test } from 'vitest'; import { compute } from '../src/added.ts'; test('compute', () => { expect(compute(2, 3)).toBe(5); });\n",
  );
  repo.commit();
  const survivorRun = runDenoGate(repo, "G6", "ticket/demo-01", ["--mutation-lane", "slow"]);
  assert.equal(survivorRun.status, 1, survivorRun.output);
  assert.equal(survivorRun.receipt?.results?.[0]?.kind, "mutation-survivor");
  assert.match(survivorRun.output, /changed-line mutation survivor\(s\):/u);

  // 5. Spec-kind baseline refresh requires cited decision and reports evidence.floor.
  repo.git("switch", "--quiet", "-c", "spec/refresh-demo", "origin/main");
  const stryker = JSON.parse(readFileSync(join(repo.root, "stryker.config.json"), "utf8"));
  repo.write("stryker.config.json", JSON.stringify({ ...stryker, timeoutMS: stryker.timeoutMS + 1 }));
  repo.commit();
  // Probe actual new hash from mismatch refusal.
  const probeMismatch = runDenoGate(repo, "G6", "spec/refresh-demo");
  assert.equal(probeMismatch.status, 1, probeMismatch.output);
  const newHash = /actual ([a-f0-9]{64})/u.exec(probeMismatch.output)?.[1];
  assert.ok(newHash && newHash !== denoHash, probeMismatch.output);
  // Missing decision key -> refused.
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: initialScore, qualityInputsHash: newHash }),
  );
  repo.commit();
  const missingDecision = runDenoGate(repo, "G6", "spec/refresh-demo");
  assert.equal(missingDecision.status, 1, missingDecision.output);
  assert.match(missingDecision.output, /a baseline refresh must cite the decision that approves it/u);
  // Valid decision key -> slow lane is n/a for an in-budget (2-mutant <= budget 2) refresh,
  // and fast lane verifies the refresh and records evidence.floor.
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: initialScore, qualityInputsHash: newHash, decision: "gate1.md#49" }),
  );
  repo.commit();
  const slowSkip = runDenoGate(repo, "G6", "spec/refresh-demo", ["--mutation-lane", "slow"]);
  assert.equal(slowSkip.status, 0, slowSkip.output);
  assert.equal(slowSkip.receipt?.results?.[0]?.status, "n/a");
  assert.match(String(slowSkip.receipt?.results?.[0]?.reason ?? ""), /within the fast lane's budget/u);
  const refreshOk = runDenoGate(repo, "G6", "spec/refresh-demo", ["--mutation-lane", "fast"]);
  assert.equal(refreshOk.status, 0, refreshOk.output);
  const refreshResult = refreshOk.receipt?.results?.[0] as {
    status?: string;
    reason?: string;
    evidence?: { floor?: { from?: number; to?: number; decision?: string } };
  };
  assert.equal(refreshResult?.status, "pass");
  assert.deepEqual(refreshResult?.evidence?.floor, {
    from: initialScore,
    to: initialScore,
    decision: "gate1.md#49",
  });
  assert.match(refreshResult?.reason ?? "", /verified baseline refresh:.*decision gate1\.md#49/u);
});

/** Build a tiny valid repo that the Deno coverage collector measures at 100%. */
function coverageParityTree(t: Parameters<typeof fixture>[0], extraTestBody = "") {
  const root = mkdtempSync(join(tmpdir(), "superman-deno-cov-parity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".superman/ci"), { recursive: true });
  mkdirSync(join(root, "lib/tests"), { recursive: true });
  writeFileSync(
    join(root, "lib/measured.ts"),
    "export function measured(value: number): number {\n  return value > 0 ? value : -value;\n}\nconsole.log(measured(1), measured(-1));\n",
  );
  writeFileSync(
    join(root, "lib/tests/measured.test.ts"),
    `import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runOwned } from ${JSON.stringify(`file://${join(repository, ".superman/ci/raw-fixture.ts")}`)};
test("measures lib/measured.ts", async () => {
  const deno = process.env.SUPERMAN_DENO_BIN;
  assert.ok(deno);
  const libDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const res = runOwned(deno, ["run", ...${JSON.stringify([...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS])}, join(libDir, "measured.ts")], {
    cwd: libDir,
    env: { ...process.env },
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
  });
  assert.equal(res.status, 0, res.stderr);
  ${extraTestBody}
});
`,
  );
  const policy = JSON.parse(readFileSync(join(repository, ".superman/ci/coverage.json"), "utf8")) as Record<
    string,
    unknown
  >;
  delete policy.candidate;
  cpSync(join(repository, ".superman/ci/bootstrap.json"), join(root, ".superman/ci/bootstrap.json"));
  cpSync(join(repository, "package.json"), join(root, "package.json"));
  symlinkSync(join(repository, "node_modules"), join(root, "node_modules"), "dir");
  writeFileSync(join(root, ".gitignore"), ".superman-ci/\nnode_modules\n");
  writeFileSync(join(root, "LICENSE"), "MIT\n");
  // Copy denoRoot inside root so collector path is canonical .superman/deno-bootstrap/coverage.ts
  cpSync(denoRoot, join(root, ".superman/deno-bootstrap"), { recursive: true });
  rmSync(join(root, ".superman/deno-bootstrap/tests"), { recursive: true, force: true });
  policy.node = [".superman/ci/**/*.ts", ".archgate/adrs/*.rules.ts", ".superman/deno-bootstrap/*.ts"];
  policy.deno = {
    root: "lib",
    patterns: ["lib/**/*.ts"],
    members: ["lib/measured.ts"],
    collector: ".superman/deno-bootstrap/coverage.ts",
    receipt: ".superman-ci/coverage-deno-*/coverage-receipt.json",
  };
  writeFileSync(join(root, ".superman/ci/coverage.json"), JSON.stringify(policy));
  const git = (...args: string[]) => {
    const res = runOwned("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      env: isolated,
      encoding: "utf8",
      shell: false,
      timeout: 60_000,
    });
    assert.equal(res.status, 0, res.stderr);
  };
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Coverage Parity Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("add", "--all");
  git("commit", "--quiet", "-m", "initial");
  const runCollector = (args: string[] = []) => {
    const res = runOwned(
      explicitDeno(),
      ["run", ...denoProfile(), join(root, ".superman/deno-bootstrap/coverage.ts"), "--only", "deno", ...args],
      {
        cwd: root,
        env: {
          ...isolated,
          SUPERMAN_DENO_BIN: explicitDeno(),
          NODE_TEST_CONTEXT: undefined,
          ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
        },
        encoding: "utf8",
        shell: false,
        timeout: 120_000,
      },
    );
    const outDir = existsSync(join(root, ".superman-ci"))
      ? readdirSync(join(root, ".superman-ci"))
          .filter((d) => d.startsWith("coverage-deno-"))
          .sort()
          .at(-1)
      : undefined;
    const reportDir = outDir ? join(root, ".superman-ci", outDir) : undefined;
    const receipt =
      reportDir && existsSync(join(reportDir, "coverage-receipt.json"))
        ? (JSON.parse(readFileSync(join(reportDir, "coverage-receipt.json"), "utf8")) as Record<string, unknown>)
        : undefined;
    return { status: res.status, output: `${res.stdout}${res.stderr}`, reportDir, receipt };
  };
  return { root, git, runCollector };
}

test("the Deno coverage collector parses --mode from Deno.args and emits lcovonly + text reports", (t) => {
  const tree = coverageParityTree(t);
  const bad = tree.runCollector(["--mode", "bogus"]);
  assert.equal(bad.status, 1, bad.output);
  assert.match(bad.output, /Usage: coverage\.ts \[--mode full\|incremental\|nightly\]/u);
  assert.equal(bad.receipt, undefined);

  const inc = tree.runCollector(["--mode", "incremental"]);
  assert.equal(inc.status, 0, inc.output);
  assert.equal(inc.receipt?.requestedMode, "incremental");
  assert.match(String(inc.receipt?.fallbackReason ?? ""), /incremental coverage reuse is not activated/u);
  assert.ok(inc.reportDir, "expected report directory");
  assert.ok(existsSync(join(inc.reportDir, "deno", "coverage-final.json")), "missing coverage-final.json");
  assert.ok(existsSync(join(inc.reportDir, "deno", "coverage-summary.json")), "missing coverage-summary.json");
  assert.ok(existsSync(join(inc.reportDir, "deno", "lcov.info")), "missing lcov.info");
  assert.match(inc.output, /All files/u, "missing text reporter table output");
});

test("the Deno coverage collector enforces child-script seed, repo-wide unmodeled files, safeOutput, and V8 script ownership", (t) => {
  // 1. Child-script seed naming an excluded *.test.ts under test/
  const seeded = coverageParityTree(t);
  mkdirSync(join(seeded.root, "test"), { recursive: true });
  writeFileSync(join(seeded.root, "test/hidden.test.ts"), "export const hidden = 1;\n");
  writeFileSync(
    join(seeded.root, "lib/measured.ts"),
    "const cmd = \"execFileSync('node', ['test/hidden.test.ts'])\";\nexport const v = cmd;\n",
  );
  seeded.git("add", "--all");
  seeded.git("commit", "--quiet", "-m", "child script seed");
  const seededRun = seeded.runCollector();
  assert.equal(seededRun.status, 1, seededRun.output);
  assert.match(
    seededRun.output,
    /Coverage scope does not model runtime-reachable excluded module: test\/hidden\.test\.ts/u,
  );

  // 2. Repo-wide unmodeled source file outside deno.root
  const unmodeledSrc = coverageParityTree(t);
  mkdirSync(join(unmodeledSrc.root, "tools"), { recursive: true });
  writeFileSync(join(unmodeledSrc.root, "tools/extra.ts"), "export const extra = 1;\n");
  unmodeledSrc.git("add", "--all");
  unmodeledSrc.git("commit", "--quiet", "-m", "unmodeled source");
  const unmodeledSrcRun = unmodeledSrc.runCollector();
  assert.equal(unmodeledSrcRun.status, 1, unmodeledSrcRun.output);
  assert.match(unmodeledSrcRun.output, /Coverage scope does not model source file: tools\/extra\.ts/u);

  // 3. Repo-wide unmodeled runtime script (shebang / extensionless / executable)
  const unmodeledBin = coverageParityTree(t);
  mkdirSync(join(unmodeledBin.root, "bin"), { recursive: true });
  writeFileSync(join(unmodeledBin.root, "bin/run"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
  unmodeledBin.git("add", "--all");
  unmodeledBin.git("commit", "--quiet", "-m", "unmodeled runtime");
  const unmodeledBinRun = unmodeledBin.runCollector();
  assert.equal(unmodeledBinRun.status, 1, unmodeledBinRun.output);
  assert.match(unmodeledBinRun.output, /Coverage scope does not model repository runtime code: bin\/run/u);

  // 4. Forged V8 script inside DENO_COVERAGE_DIR pointing to an unmodeled owned file fails closed
  const forgedV8 = coverageParityTree(
    t,
    `const covDir = process.env.DENO_COVERAGE_DIR;
  if (covDir) {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const url = await import("node:url");
    fs.writeFileSync(
      path.join(covDir, "forged.json"),
      JSON.stringify({ scriptId: "999", url: url.pathToFileURL(path.join(process.cwd(), "tools/sneaky.ts")).href, functions: [] }),
    );
  }`,
  );
  const forgedRun = forgedV8.runCollector();
  assert.equal(forgedRun.status, 1, forgedRun.output);
  assert.match(forgedRun.output, /Coverage scope does not model repository runtime code: tools\/sneaky\.ts/u);
  assert.equal(forgedRun.receipt, undefined);

  // 5. Malformed V8 script inside DENO_COVERAGE_DIR fails closed
  const malformedV8 = coverageParityTree(
    t,
    `const covDir = process.env.DENO_COVERAGE_DIR;
  if (covDir) {
    const fs = await import("node:fs");
    const path = await import("node:path");
    fs.writeFileSync(path.join(covDir, "bad.json"), JSON.stringify({ url: 123 }));
  }`,
  );
  const malformedRun = malformedV8.runCollector();
  assert.equal(malformedRun.status, 1, malformedRun.output);
  assert.match(malformedRun.output, /Coverage has invalid native V8/u);
  assert.equal(malformedRun.receipt, undefined);

  // 6. safeOutput refuses a symlinked deno output directory
  const symlinked = coverageParityTree(
    t,
    `const covDir = process.env.DENO_COVERAGE_DIR;
  if (covDir) {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const aliasTarget = path.join(path.dirname(covDir), "alias-target");
    fs.mkdirSync(aliasTarget, { recursive: true });
    fs.symlinkSync(aliasTarget, path.join(path.dirname(covDir), "deno"), "dir");
  }`,
  );
  const symlinkRun = symlinked.runCollector();
  assert.equal(symlinkRun.status, 1, symlinkRun.output);
  assert.match(symlinkRun.output, /Coverage output cannot be an alias/u);
  assert.equal(symlinkRun.receipt, undefined);
});
