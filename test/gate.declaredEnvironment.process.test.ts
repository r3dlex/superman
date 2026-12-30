import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { run } from "../src/cli.ts";
import type { SupermanConfig } from "../src/config.ts";
import { affectedTestConfig, cleanAffectedEnv } from "./support/affectedEnv.ts";
import { readBiomeConfigForFixture } from "./support/biomeConfig.ts";
import { nodeHost } from "./support/execHost.ts";
import { commitChange, createGateRepo, type GateRepo, runGate, VITEST_PASS } from "./support/gateRepo.ts";

vi.setConfig({ testTimeout: 1_260_000, hookTimeout: 1_260_000 });

const CALLER = { DECLARED_SETTING: "declared value", CALLER_SETTING: "made-up", TRIVY_CACHE_DIR: "/caller/trivy" };
const GATES = ["G1", "G2", "G3", "G5", "G6", "G10", "G11", "G13"];
const CANARY = { path: "canary.py", content: "# note\n", comments: [{ line: 1, column: 1, text: "# note" }] };

function naming(seenFile: string, answer: string): string {
  return [
    "#!/bin/sh",
    'seen=""',
    `for name in ${Object.keys(CALLER).sort().join(" ")}; do`,
    '  if printenv "$name" >/dev/null; then seen="$seen $name"; fi',
    "done",
    `echo "$(basename "$0") $*|$seen" >> ${JSON.stringify(seenFile)}`,
    answer,
    "",
  ].join("\n");
}

function pnpmStub(seenFile: string): string {
  return naming(
    seenFile,
    [
      'case " $* " in',
      `  *" vitest "*) printf '%s\\n' '${VITEST_PASS}' ;;`,
      '  *" jscpd --version "*) echo "jscpd 5.4.3" ;;',
      "esac",
    ].join("\n"),
  );
}

function trivyStub(seenFile: string): string {
  return naming(seenFile, 'case " $* " in *" --version "*) echo "Version: 0.76.1" ;; esac');
}

function commentSourceStub(seenFile: string): string {
  return naming(
    seenFile,
    [
      'while [ "$1" != "--" ]; do shift; done',
      'if [ "$2" = "canary.py" ]; then',
      '  printf \'{"version":1,"files":["%s"],"comments":[{"path":"%s","line":1,"column":1,"text":"# note"}]}\' "$2" "$2"',
      "else",
      '  printf \'{"version":1,"files":["%s"],"comments":[]}\' "$2"',
      "fi",
    ].join("\n"),
  );
}

type DeclaringRepo = { repo: GateRepo; seenFile: string };

function declaringRepo(): DeclaringRepo {
  const logDir = mkdtempSync(join(tmpdir(), "superman-declared-env-log-"));
  onTestFinished(() => rmSync(logDir, { recursive: true, force: true }));
  const seenFile = join(logDir, "seen.txt");
  const template = affectedTestConfig({ enabled: false });
  const sources = {
    json: { kind: "builtin" },
    yaml: { kind: "builtin" },
    typescript: { kind: "builtin" },
    python: { kind: "external", command: ["comment-source"], canary: CANARY },
  };
  const gates = { ...template.gates, comments: { enabled: true, sources }, env: ["DECLARED_SETTING"] };
  const stage = { feedback: "partial", scope: "staged", gates: GATES };
  const full = { feedback: "full", scope: "full", gates: [...GATES, "G4", "G7", "G8", "G9"] };
  const repo = createGateRepo(
    { ...template, gates } as unknown as SupermanConfig,
    {
      "src/feature.ts": "export const feature = 1;\n",
      "test/feature.test.ts": "export const covered = true;\n",
      "lib/feature.py": "x = 1\n",
      "biome.json": readBiomeConfigForFixture(join(import.meta.dirname, "..")),
      "knip.json": JSON.stringify({ entry: ["src/feature.ts"], project: ["src/**/*.ts"], ignore: [] }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5 }),
      "superman.ratchet.json": JSON.stringify({
        jscpdPct: 0,
        mutationScore: 0,
        qualityInputsHash: "80897ff298d07ccdcef290d1640b71ec937d86df97f6cfe79981d47be451ea89",
      }),
      "stryker.config.json": JSON.stringify({ testRunner: "vitest", incremental: false }),
      ".superman/comment-baselines.json": JSON.stringify({ version: 1, exclude: [], directives: [], counts: {} }),
      ".superman/ci/bootstrap.json": JSON.stringify({
        stages: { "pre-commit": stage, "pre-pr": stage, ci: stage, nightly: full },
        policyInputs: ["stryker.config.json"],
        tools: { pnpm: "12.29.0", jscpd: "5.4.3" },
        quality: {
          duplication: { corpus: "src/**/*.ts" },
          mutation: {
            scope: ["src/**/*.ts"],
            pullRequestSelection: "changed-hunks",
            budget: 40,
            critical: [{ id: "c1", module: "src/feature.ts", case: "test/feature.test.ts", runner: "vitest" }],
          },
        },
      }),
    },
    { pnpm: pnpmStub(seenFile), trivy: trivyStub(seenFile), "comment-source": commentSourceStub(seenFile) },
  );
  onTestFinished(repo.dispose);
  return { repo, seenFile };
}

const pathWithToolsOf = ({ cwd }: GateRepo) => `${join(cwd, "node_modules", ".bin")}:${process.env.PATH ?? ""}`;

function namesSeen(seenFile: string, isStart: (commandLine: string) => boolean): string[] {
  if (!existsSync(seenFile)) return [];
  const lines = readFileSync(seenFile, "utf8").split("\n");
  const starts = lines.map((line) => line.split("|")).filter(([commandLine]) => isStart(commandLine));
  return [...new Set(starts.map(([, names]) => names.trim()))];
}

function seenBy(seenFile: string, tool: string): string[] {
  return namesSeen(seenFile, (commandLine) => commandLine.includes(tool) && !commandLine.includes("--version"));
}

describe("a name in gates.env of the configuration reaches the repository's own commands and no other tool", () => {
  test.each([
    ["G1", "archgate", ""],
    ["G2", "tsrs", "DECLARED_SETTING"],
    ["G2", "vitest", "DECLARED_SETTING"],
    ["G3", "knip", "DECLARED_SETTING"],
    ["G5", "jscpd", ""],
    ["G6", "vitest", "DECLARED_SETTING"],
    ["G10", "biome", ""],
    ["G11", "trivy", "TRIVY_CACHE_DIR"],
    ["G13", "comment-source", "DECLARED_SETTING"],
  ])("gate pre-pr, %s: %s", async (gate, tool, names) => {
    const { repo, seenFile } = declaringRepo();
    commitChange(repo.cwd, { "src/feature.ts": "export const feature = 2;\n" });

    const { stderr } = await runGate(repo, ["pre-pr", "--gate", gate], { ...CALLER, PATH: pathWithToolsOf(repo) });

    expect(seenBy(seenFile, tool), stderr).toEqual([names]);
  });

  test("gate pre-pr: the version probe of pnpm", async () => {
    const { repo, seenFile } = declaringRepo();

    await runGate(repo, ["pre-pr", "--gate", "G2"], { ...CALLER, PATH: pathWithToolsOf(repo) });

    expect(namesSeen(seenFile, (commandLine) => commandLine === "pnpm --version")).toEqual([""]);
  });

  test("comments record: comment-source", async () => {
    const { repo, seenFile } = declaringRepo();
    const env = cleanAffectedEnv({ ...CALLER, PATH: pathWithToolsOf(repo) });

    const recorded = await run(["comments", "record"], { cwd: repo.cwd, host: nodeHost(), env });

    expect(recorded).toMatchObject({ code: 0, stderr: "" });
    expect(seenBy(seenFile, "comment-source")).toEqual(["DECLARED_SETTING"]);
  });
});
