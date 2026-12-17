import { readFileSync } from "node:fs";

export const CARGO_MUTANTS_RECORDED_VERSION = "27.1.0";

function loadFixture(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

export const CARGO_MUTANTS_FIXTURES = {
  versionText: loadFixture("./version.txt"),
  manifest: loadFixture("./MANIFEST.json"),
  threeMutant: {
    listJson: loadFixture("./three-mutant/list.json"),
    mutantsJson: loadFixture("./three-mutant/mutants.json"),
    outcomesJson: loadFixture("./three-mutant/outcomes.json"),
    exitCode: (JSON.parse(loadFixture("./three-mutant/exit.json")) as { run: { exit_code: number } }).run.exit_code,
  },
  inDiffFnBody: {
    diffPatch: loadFixture("./in-diff-fn-body/diff.patch"),
    listJson: loadFixture("./in-diff-fn-body/list.json"),
    outcomesJson: loadFixture("./in-diff-fn-body/outcomes.json"),
    exitCode: (JSON.parse(loadFixture("./in-diff-fn-body/exit.json")) as { run: { exit_code: number } }).run.exit_code,
  },
  inDiffNoMutants: {
    diffPatch: loadFixture("./in-diff-no-mutants/diff.patch"),
    stdout: loadFixture("./in-diff-no-mutants/stdout.txt"),
    stderr: loadFixture("./in-diff-no-mutants/stderr.txt"),
    exitCode: (JSON.parse(loadFixture("./in-diff-no-mutants/exit.json")) as { exit_code: number }).exit_code,
  },
  emptyList: {
    stdout: loadFixture("./empty-list/stdout.txt"),
    stderr: loadFixture("./empty-list/stderr.txt"),
    exitCode: (JSON.parse(loadFixture("./empty-list/exit.json")) as { exit_code: number }).exit_code,
  },
  baselineFailed: {
    outcomesJson: loadFixture("./baseline-failed/outcomes.json"),
    exitCode: (JSON.parse(loadFixture("./baseline-failed/exit.json")) as { exit_code: number }).exit_code,
  },
  timeoutHidesMissed: {
    outcomesJson: loadFixture("./timeout-hides-missed/outcomes.json"),
    exitCode: (JSON.parse(loadFixture("./timeout-hides-missed/exit.json")) as { exit_code: number }).exit_code,
  },
  checkOnlySuccess: {
    outcomesJson: loadFixture("./check-only-success/outcomes.json"),
    exitCode: (JSON.parse(loadFixture("./check-only-success/exit.json")) as { exit_code: number }).exit_code,
  },
} as const;
