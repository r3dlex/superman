import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { computeQualityInputsHash } from "../../src/gates/stageMutation.ts";
import { readHeadSha, stageGitIn, writeRepoFile } from "./gateCacheStageHarness.ts";

export async function commitStageCacheDuplicationRatchet(cwd: string): Promise<string> {
  const tracked = stageGitIn(cwd, "ls-tree", "-r", "--name-only", "-z", "HEAD").split("\0").filter(Boolean);
  const boot = JSON.parse(readFileSync(join(cwd, ".superman/ci/bootstrap.json"), "utf8")) as {
    tools: Record<string, string>;
    quality: { duplication: { corpus: string }; mutation: { scope: string[]; critical: [] } };
  };
  const hashRes = await computeQualityInputsHash({
    root: cwd,
    scanRoot: cwd,
    evaluatedSha: "HEAD",
    baseFiles: tracked,
    candidateFiles: tracked,
    policyInputs: [
      "superman.config.json",
      "superman.ratchet.json",
      ".jscpd.json",
      "biome.json",
      "knip.json",
      "stryker.config.json",
    ],
    hasDeclaredPolicyInputs: false,
    duplicationCorpus: boot.quality.duplication.corpus,
    tools: boot.tools,
    mutationPolicy: boot.quality.mutation,
    readGitBlob: async (_sha, rel) => (existsSync(join(cwd, rel)) ? readFileSync(join(cwd, rel), "utf8") : undefined),
  });
  if (!hashRes.ok) throw new Error(hashRes.reason);
  writeRepoFile(
    cwd,
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 0, qualityInputsHash: hashRes.hash }),
  );
  stageGitIn(cwd, "add", "superman.ratchet.json");
  stageGitIn(cwd, "commit", "--amend", "--no-edit");
  return readHeadSha(cwd);
}
