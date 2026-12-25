import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "..");
const OWN_GIT = "superman's own git needs the variables of a running commit hook";
const PROBE = "a version probe gets the list and no declared name";

const STARTS_WITHOUT_RUN_TOOL: Record<string, { programs: string[]; reason: string }> = {
  "src/affected/gitDiff.ts": { programs: ['"git"'], reason: OWN_GIT },
  "src/affected/providerTool.ts": {
    programs: ["argv"],
    reason: "the change providers take their time and size limits from their own options and pass standard input",
  },
  "src/gates/cargoMutantsEngine.ts": {
    programs: ['"cargo"', '"git"', "diffArgs"],
    reason: `${PROBE}; the two git calls read the change that cargo-mutants measures`,
  },
  "src/gates/coverage/collector.ts": {
    programs: ['"git"', '"node"'],
    reason: `git reads the measured commit without the measuring variables; ${PROBE}`,
  },
  "src/gates/effectiveConfig.ts": { programs: ['"git"'], reason: OWN_GIT },
  "src/gates/gateRunner.ts": { programs: ['"git"'], reason: OWN_GIT },
  "src/gates/mutationShard.ts": { programs: ['"git"'], reason: OWN_GIT },
  "src/gates/mutationShardMerge.ts": { programs: ['"git"', '"git"'], reason: OWN_GIT },
  "src/gates/pathPolicy.ts": { programs: ['"git"'], reason: OWN_GIT },
  "src/gates/preCommit.ts": { programs: ['"git"'], reason: OWN_GIT },
  "src/gates/replay.ts": {
    programs: ["argv", '"git"'],
    reason: "G9 replays in a closed environment of its own, to which only the declared names are added",
  },
  "src/gates/stageQuality.ts": { programs: ['"git"', "nodeBin", "nodeBin", '"pnpm"'], reason: `${OWN_GIT}; ${PROBE}` },
  "src/gates/strykerEngine.ts": { programs: ['"stryker"'], reason: PROBE },
  "src/gates/traceability.ts": { programs: ['"git"'], reason: OWN_GIT },
};

function programsStartedDirectly(source: string): string[] {
  const calls = source.matchAll(/(?<![.\w])(?:exec|execText|runOwned)\(\s*\[?([^\s,\])]+)/gu);
  const commands = source.matchAll(/new\s+(?:[\w.]+\.)?Command\(\s*([^\s,)]+)/gu);
  const renamed = source.matchAll(/\b(?:exec|execText|runOwned) as \w+/gu);
  return [...[...calls].map((call) => call[1]), ...[...commands].map((call) => call[1]), ...[...renamed].map(String)];
}

function directStartsUnder(...folders: string[]): Record<string, string[]> {
  const found: Record<string, string[]> = {};
  for (const folder of folders) {
    for (const name of readdirSync(join(REPO_ROOT, folder), { recursive: true, encoding: "utf8" })) {
      if (!name.endsWith(".ts")) continue;
      const programs = programsStartedDirectly(readFileSync(join(REPO_ROOT, folder, name), "utf8"));
      if (programs.length > 0) found[`${folder}/${name}`] = programs;
    }
  }
  return found;
}

test("every child process that a gate or a change provider starts without runTool is listed with its reason", () => {
  const listed = Object.entries(STARTS_WITHOUT_RUN_TOOL).map(([file, { programs }]) => [file, programs]);

  expect(directStartsUnder("src/gates", "src/affected")).toEqual(Object.fromEntries(listed));
});

test.each([
  ['await exec(["made-up", "--version"], { cwd, env }, host);', ['"made-up"']],
  ["return execText(\n    argv,\n    options,\n  );", ["argv"]],
  ["const child = new host.Command(program, { args });", ["program"]],
  ['import { exec as start } from "../exec.ts";', ["exec as start"]],
  ["const match = PATTERN.exec(text);", []],
  ["const run = await runTool(root, argv, options, 1_000);", []],
])("the list sees a new start: %s", (source, programs) => {
  expect(programsStartedDirectly(source)).toEqual(programs);
});
