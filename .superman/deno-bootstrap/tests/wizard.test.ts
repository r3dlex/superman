// Process suite for `.superman/deno-bootstrap/archgate-linux-arm64-wizard.ts`.
//
// Exercises the Deno wizard through its real process, filesystem, tool and PTY
// seams with isolated fake tools and `mkdtempSync` roots; forwards
// `DENO_COVERAGE_DIR` and `DENO_DIR` so every stage and branch is measured.
import assert from "node:assert/strict";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runOwned } from "../../ci/raw-fixture.ts";
import { DENO_LAUNCH_FLAGS, DENO_PERMISSIONS } from "../exec.ts";

const repository = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const entrypoint = realpathSync(join(repository, ".superman/deno-bootstrap/archgate-linux-arm64-wizard.ts"));
const candidateHash = "b82d14bd3717287c78a2e1351107a49a925192cae59c0f844437eed8a0d6caef";

function explicitDeno(): string {
  const binary = process.env.SUPERMAN_DENO_BIN;
  if (!binary) throw new Error("explicit Deno path is required");
  if (binary === process.execPath) throw new Error("Node is not a Deno launch fallback");
  return binary;
}

function denoArgs(): string[] {
  return ["run", ...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS, entrypoint];
}

function wizardFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "superman-deno-wizard-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const folder of ["bin", "home", "tmp", "work"]) mkdirSync(join(root, folder));
  for (const name of ["mkdir", "dirname", "mktemp", "grep", "tail", "cat", "rm", "awk"]) {
    const found = [`/usr/bin/${name}`, `/bin/${name}`].find(existsSync);
    if (found) symlinkSync(found, join(root, "bin", name));
  }
  const driver = join(root, "tool.cjs");
  writeFileSync(
    driver,
    `#!${process.execPath}\nconst fs = require("node:fs"); const path = require("node:path");
const tool = path.basename(process.argv[1]); const args = process.argv.slice(2);
const call = {tool, args, cwd: process.cwd()};
const failing = process.env.WIZARD_FAIL === [tool, ...args.slice(0, 2)].join(" ") || process.env.WIZARD_FAIL === tool;
if (failing && process.env.WIZARD_READ_STDIN === "yes") call.stdin = fs.readFileSync(0, "utf8");
fs.appendFileSync(process.env.WIZARD_TRACE, JSON.stringify(call) + "\\n");
if (failing) { console.error("fixture command failure"); process.exit(42); }
if (process.env.WIZARD_SIGNAL === tool) process.kill(process.pid, "SIGTERM");
if (tool === "gh" && args[0] === "run" && args[1] === "download" && process.env.WIZARD_ARCHIVE === "yes")
  fs.writeFileSync(path.join(args[args.indexOf("--dir") + 1], "archgate-linux-arm64.tar.gz"), "fixture archive\\n");
if (tool === "shasum") console.log((process.env.WIZARD_HASH || "${candidateHash}") + "  " + args[2]);
if (tool === "tar") process.stdout.write("archgate\\nLICENSE.md\\n");
if (tool === "tput") {
  const styles = {bold: "<bold>", dim: "<dim>", sgr0: "<reset>", clear: "<clear>", "setaf 4": "<blue>", "setaf 2": "<green>", "setaf 3": "<yellow>"};
  process.stdout.write(args[0] === "colors" ? "8\\n" : styles[args.join(" ")]);
}
`,
  );
  chmodSync(driver, 0o755);
  const env: Record<string, string | undefined> = {
    PATH: join(root, "bin"),
    HOME: join(root, "home"),
    TMPDIR: join(root, "tmp"),
    LANG: "C",
    TERM: "dumb",
    WIZARD_TRACE: join(root, "trace.jsonl"),
    ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
    ...(process.env.DENO_DIR ? { DENO_DIR: process.env.DENO_DIR } : {}),
  };
  return {
    root,
    env,
    tool(name: string) {
      symlinkSync(driver, join(root, "bin", name));
    },
    terminal(input: string, extra: Record<string, string | undefined> = {}) {
      const command = [explicitDeno(), ...denoArgs()];
      const args =
        process.platform === "darwin"
          ? ["-q", "/dev/null", ...command]
          : [
              "-q",
              "-e",
              "-c",
              `exec ${command.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ")}`,
              "/dev/null",
            ];
      writeFileSync(join(root, "input"), input);
      const fds = [
        openSync(join(root, "input"), "r"),
        openSync(join(root, "output"), "w"),
        openSync(join(root, "error"), "w"),
      ];
      try {
        const result = runOwned("/usr/bin/script", args, {
          cwd: join(root, "work"),
          env: { ...env, TERM: "xterm", SHELL: "/bin/sh", ...extra },
          stdio: fds,
          encoding: "utf8",
          shell: false,
          timeout: 30_000,
        });
        assert.ifError(result.error);
        return {
          status: result.status,
          output: readFileSync(join(root, "output"), "utf8"),
          stderr: readFileSync(join(root, "error"), "utf8"),
        };
      } finally {
        for (const fd of fds) closeSync(fd);
      }
    },
    run(input: string, extra: Record<string, string | undefined> = {}) {
      const result = runOwned(explicitDeno(), denoArgs(), {
        cwd: join(root, "work"),
        env: { ...env, ...extra },
        input,
        encoding: "utf8",
        shell: false,
        timeout: 30_000,
      });
      assert.ifError(result.error);
      const output = result.stdout;
      const tracePath = env.WIZARD_TRACE as string;
      const calls: { tool: string; args: string[]; cwd: string; stdin?: string }[] = existsSync(tracePath)
        ? readFileSync(tracePath, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [];
      const envPath = extra.ENV_FILE || join(root, "work/.env");
      const saved = existsSync(envPath)
        ? { bytes: readFileSync(envPath, "utf8"), mode: statSync(envPath).mode & 0o777 }
        : undefined;
      return { status: result.status, signal: result.signal, output, stderr: result.stderr, calls, saved };
    },
  };
}

test("Deno wizard refuses an unconfirmed workflow without invoking external services", (t) => {
  const repo = wizardFixture(t);
  const result = repo.run("\nn\n");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Stage 1\/7 · Commit the candidate workflow/u);
  const workflow = join(repository, ".scratch/superman-v0/archgate-linux-arm64-candidate.yml");
  assert.ok(result.output.includes(`Copy ${workflow} to .github/workflows/archgate-linux-arm64-candidate.yml.`));
  assert.match(result.output, /Stop here\. Dispatch needs the workflow on the branch\./u);
  assert.doesNotMatch(result.output, /Stage 2/u);
  assert.equal(existsSync(join(repo.root, "work/.env")), false);
});

test("Deno wizard opens the build page and refuses EOF at run id after declining dispatch", (t) => {
  const repo = wizardFixture(t);
  repo.tool("open");
  const result = repo.run("\ny\nn\n");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Stage 2\/7 · Dispatch the self-hosted build/u);
  assert.doesNotMatch(result.output, /Stage 3/u);
  assert.deepEqual(result.calls, [
    {
      tool: "open",
      args: ["https://github.com/r3dlex/superman/actions/workflows/archgate-linux-arm64-candidate.yml"],
      cwd: join(repo.root, "work"),
    },
  ]);
  assert.equal(existsSync(join(repo.root, "work/.env")), false);
});

test("Deno wizard saves the run id in cwd dotenv with mode 0600 and refuses a missing archive", (t) => {
  const repo = wizardFixture(t);
  repo.tool("open");
  repo.tool("gh");
  const result = repo.run("\ny\nn\nrun42\n");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Stage 3\/7 · Download the candidate/u);
  assert.doesNotMatch(result.output, /Stage 4/u);
  assert.deepEqual(result.saved, { bytes: "ARCHGATE_ARM64_RUN_ID='run42'\n", mode: 0o600 });
  assert.deepEqual(
    result.calls.map((call) => call.tool),
    ["open", "gh"],
  );
  const download = result.calls[1];
  assert.deepEqual(download.args.slice(0, -1), [
    "run",
    "download",
    "run42",
    "--repo",
    "r3dlex/superman",
    "--name",
    "archgate-linux-arm64-candidate",
    "--dir",
  ]);
  assert.ok(download.args.at(-1)?.startsWith(join(repo.root, "tmp/archgate-arm64-candidate.")));
});

test("Deno wizard lists and rejects both known unapproved archive hashes", async (t) => {
  for (const hash of [
    "80c87fa1f44438ea3b004acaf1aadfdfd306bd2595640b4664cefef882c473e3",
    "496d9c989ff6214b77909864d562e336feaacc119aca8e4fa4349e01b4263b6b",
  ]) {
    await t.test(hash, (t) => {
      const repo = wizardFixture(t);
      for (const tool of ["gh", "open", "shasum", "tar"]) repo.tool(tool);
      const result = repo.run("\ny\nn\nrun42\n", { WIZARD_ARCHIVE: "yes", WIZARD_HASH: hash });
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, /Stage 4\/7 · Inspect the archive/u);
      assert.ok(result.output.includes(`Archive sha256: ${hash}`));
      assert.match(result.output, /This is an old unapproved archive\. Do not publish it\./u);
      assert.doesNotMatch(result.output, /Stage 5|Do you accept/u);
    });
  }
});

test("Deno wizard stops when redistribution acceptance or final publication confirmation is declined", (t) => {
  const declinedNotice = wizardFixture(t);
  for (const tool of ["gh", "open", "shasum", "tar"]) declinedNotice.tool(tool);
  const r1 = declinedNotice.run("\ny\nn\nrun42\n\nn\n", { WIZARD_ARCHIVE: "yes" });
  assert.equal(r1.status, 1, r1.output);
  assert.match(r1.output, /Stage 5\/7 · Accept the notice set/u);
  assert.match(r1.output, /Stopped before publication\. The arm64 job stays red\./u);
  assert.ok(r1.saved?.bytes.endsWith(`ARCHGATE_ARM64_ARCHIVE_SHA256='${candidateHash}'\n`));

  const declinedPublish = wizardFixture(t);
  for (const tool of ["gh", "open", "shasum", "tar"]) declinedPublish.tool(tool);
  const r2 = declinedPublish.run("\ny\nn\nrun42\n\ny\nn\n", { WIZARD_ARCHIVE: "yes" });
  assert.equal(r2.status, 1, r2.output);
  assert.match(r2.output, /Stage 6\/7 · Publish the prerelease/u);
  assert.match(r2.output, /Stopped\. Nothing was published\./u);
  assert.equal(r2.saved?.bytes.includes("ARCHGATE_ARM64_RELEASE_URL="), false);
});

test("Deno wizard completes all seven stages with dispatch and release arguments", (t) => {
  const repo = wizardFixture(t);
  for (const tool of ["gh", "open", "shasum", "tar"]) repo.tool(tool);
  const result = repo.run("\ny\ny\nrun42\n\ny\ny\n", { WIZARD_ARCHIVE: "yes" });
  assert.equal(result.status, 0, `${result.output}\n${result.stderr}`);
  assert.equal(result.stderr, "");
  assert.deepEqual(
    [...result.output.matchAll(/Stage \d\/7 · (.+)/gu)].map((match) => match[1]),
    [
      "Commit the candidate workflow",
      "Dispatch the self-hosted build",
      "Download the candidate",
      "Inspect the archive",
      "Accept the notice set",
      "Publish the prerelease",
      "Record the pin for a later commit",
    ],
  );
  const archive = join(result.calls[2].args.at(-1) as string, "archgate-linux-arm64.tar.gz");
  assert.deepEqual(
    result.calls.map(({ tool }) => tool),
    ["open", "gh", "gh", "shasum", "tar", "open", "gh"],
  );
  const url =
    "https://github.com/r3dlex/superman/releases/download/archgate-v0.61.0-linux-arm64/archgate-linux-arm64.tar.gz";
  assert.deepEqual(result.saved, {
    mode: 0o600,
    bytes: `ARCHGATE_ARM64_RUN_ID='run42'\nARCHGATE_ARM64_ARCHIVE='${archive}'\nARCHGATE_ARM64_ARCHIVE_SHA256='${candidateHash}'\nARCHGATE_ARM64_RELEASE_URL='${url}'\n`,
  });
  assert.match(result.output, /✓ Setup complete/u);
  assert.match(result.output, /wrote 4 value\(s\) to \.env:/u);
});

test("Deno wizard retains RUN_ID default, upserts through dotenv symlink, and handles default decoding", async (t) => {
  const linked = wizardFixture(t);
  for (const tool of ["gh", "open"]) linked.tool(tool);
  const target = join(linked.root, "work/state with spaces.env");
  const envFile = join(linked.root, "work/linked.env");
  const kept = "# untouched\nRUN_ID=first\nRUN_ID='saved'\\''id'\nKEEP=literal\\value\n";
  writeFileSync(target, `${kept}ARCHGATE_ARM64_RUN_ID=stale\nARCHGATE_ARM64_RUN_ID=duplicate\n`, { mode: 0o640 });
  symlinkSync(target, envFile);
  const linkedRes = linked.run("\ny\nn\n\n", { ENV_FILE: envFile });
  assert.equal(linkedRes.status, 1, linkedRes.output);
  assert.equal(linkedRes.calls[1]?.args[2], "saved\\'id");
  assert.deepEqual(linkedRes.saved, { mode: 0o640, bytes: `${kept}ARCHGATE_ARM64_RUN_ID='saved\\'\\''id'\n` });
  assert.equal(lstatSync(envFile).isSymbolicLink(), true);

  for (const [name, stored, input, expected] of [
    ["plain default", "RUN_ID=plain", "\n", "plain"],
    ["double quoted default", 'RUN_ID="double"', "\n", "double"],
    ["unsafe dollar default", 'RUN_ID="$value"', "\n", ""],
    ["unsafe escaped default", 'RUN_ID="back\\slash"', "\n", ""],
    ["EOF refuses even with default", "RUN_ID=saved", "", undefined],
    ["EOF accepts partial input", "", "run42", "run42"],
    ["IFS trims whitespace", "", " \trun42 \t\n", "run42"],
    ["NUL truncates input", "", "run\u000042\n", "run"],
  ] as const) {
    await t.test(name, (t) => {
      const repo = wizardFixture(t);
      for (const tool of ["gh", "open"]) repo.tool(tool);
      writeFileSync(join(repo.root, "work/.env"), `${stored}\n`, { mode: 0o640 });
      const result = repo.run(`\ny\nn\n${input}`);
      assert.equal(result.status, 1, result.output);
      assert.equal(result.calls.find((call) => call.tool === "gh")?.args[2], expected);
    });
  }
});

test("Deno wizard preserves command failures, missing gh (127), signalled gh (143), and browser priority", async (t) => {
  for (const [failure, input] of [
    ["gh workflow run", "\ny\ny\nremaining stdin\n"],
    ["gh run download", "\ny\nn\nrun42\n"],
    ["shasum", "\ny\nn\nrun42\n"],
    ["tar", "\ny\nn\nrun42\n"],
    ["gh release create", "\ny\nn\nrun42\n\ny\ny\n"],
  ] as const) {
    await t.test(failure, (t) => {
      const repo = wizardFixture(t);
      for (const tool of ["gh", "open", "shasum", "tar"]) repo.tool(tool);
      const result = repo.run(input, { WIZARD_ARCHIVE: "yes", WIZARD_FAIL: failure });
      assert.equal(result.status, 42, result.output);
      assert.equal(result.stderr, "fixture command failure\n");
    });
  }

  const missingGh = wizardFixture(t);
  const rMissing = missingGh.run("\ny\ny\n");
  assert.equal(rMissing.status, 127, rMissing.output);
  assert.match(rMissing.stderr, /gh/u);

  const signalledGh = wizardFixture(t);
  signalledGh.tool("gh");
  const rSig = signalledGh.run("\ny\ny\n", { WIZARD_SIGNAL: "gh" });
  assert.equal(rSig.status, 143, rSig.output);

  for (const [tools, failure, expected] of [
    [["open", "xdg-open", "explorer.exe", "wslview"], "", "wslview"],
    [["open", "xdg-open", "explorer.exe"], "", "explorer.exe"],
    [["open", "xdg-open"], "", "xdg-open"],
    [["open"], "open", "open"],
    [[], "", undefined],
  ] as const) {
    await t.test(expected ? `opener ${expected} (${failure || "ok"})` : "no opener", (t) => {
      const repo = wizardFixture(t);
      for (const tool of tools) repo.tool(tool);
      const result = repo.run("\ny\nn\n", { WIZARD_FAIL: failure });
      assert.equal(result.status, 1, result.output);
      assert.equal(result.calls[0]?.tool, expected);
      assert.equal(result.output.includes("couldn't open a browser"), !expected || Boolean(failure));
    });
  }
});

test("Deno wizard preserves PTY styling, Readline editing, TERM=dumb clear fallback, current-value prompt, and later confirmations", (t) => {
  const styled = wizardFixture(t);
  for (const tool of ["gh", "open", "tput"]) styled.tool(tool);
  writeFileSync(join(styled.root, "work/.env"), "RUN_ID=prev\n", { mode: 0o600 });
  const rStyled = styled.terminal(`${process.platform === "darwin" ? "" : "\n"}y\nn\nrun4X\u001b[D2\n`);
  assert.equal(rStyled.stderr, "", rStyled.output);
  const styledCalls = readFileSync(styled.env.WIZARD_TRACE as string, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(styledCalls.find((call) => call.tool === "gh")?.args[2], "run42X", rStyled.output);
  assert.ok(rStyled.output.includes("<bold><blue>  Archgate linux-arm64 candidate<reset>"), rStyled.output);
  assert.ok(rStyled.output.includes("<dim>[Enter keeps current]<reset>"), rStyled.output);
  assert.ok(rStyled.output.includes("<clear>"), rStyled.output);

  const dumb = wizardFixture(t);
  for (const tool of ["gh", "open"]) dumb.tool(tool);
  const rDumb = dumb.terminal(`${process.platform === "darwin" ? "" : "\n"}y\nn\nrun4X\u001b[D2\n`, { TERM: "dumb" });
  assert.equal(rDumb.stderr, "", rDumb.output);
  assert.ok(rDumb.output.includes("\u001b[2J\u001b[3J\u001b[H"), rDumb.output);

  const full = wizardFixture(t);
  for (const tool of ["gh", "open", "shasum", "tar"]) full.tool(tool);
  const rFull = full.terminal(`${process.platform === "darwin" ? "" : "\n"}y\nn\nrun42\n\ny\ny\n`, {
    WIZARD_ARCHIVE: "yes",
  });
  assert.equal(rFull.stderr, "", rFull.output);
  assert.equal(rFull.status, 0, rFull.output);
  assert.match(rFull.output, /Stage 7\/7 · Record the pin for a later commit/u);
});
