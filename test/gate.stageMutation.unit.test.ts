import { expect, test } from "vitest";
import { inspectQualityRatchet } from "../src/gates/stageMutation.ts";

type RatchetParams = Parameters<typeof inspectQualityRatchet>[1];

const BASE = "a".repeat(40);
const CANDIDATE = "b".repeat(40);
const POLICY = "vitest.config.ts";
const RATCHET = "superman.ratchet.json";
const RECORD = { jscpdPct: 0, mutationScore: 90, qualityInputsHash: "0".repeat(64) };

async function refusal(
  options: { policyText?: string; record?: Record<string, unknown>; branch?: string } = {},
): Promise<string | undefined> {
  const record = JSON.stringify({ ...RECORD, ...options.record });
  const params: RatchetParams = {
    root: "/repo",
    scanRoot: "/repo",
    evaluatedSha: CANDIDATE,
    baseSha: BASE,
    branch: options.branch ?? "spec/topic",
    baseFiles: [],
    candidateFiles: [POLICY, RATCHET],
    policyInputs: [POLICY],
    tools: {},
    mutationPolicy: { scope: ["src/**/*.ts"], critical: [] },
    readGitBlob: async (sha, path) => (sha === CANDIDATE && path === RATCHET ? record : undefined),
    readGitBlobInfo: async (_sha, path) =>
      path === POLICY ? { content: options.policyText ?? "", mode: "100644" } : undefined,
    gitOnly: true,
  };
  const inspected = await inspectQualityRatchet("G6", params);
  return inspected.ok ? undefined : inspected.result.reason;
}

const UNMODELED = `G6: unmodeled quality policy input in ${POLICY}; declare exact includes and refresh the baseline at Gate 1`;
const REFUSED_ONLY_FOR_ITS_HASH = expect.stringMatching(
  /^G6: proposed superman\.ratchet\.json qualityInputsHash 0{64} does not match/u,
);

test.each([
  'import "./local.ts";',
  'import  "./local.ts";',
  '\n  import "./local.ts";',
  'const a = 1;\nimport "./local.ts";',
  'import value from "./local.ts";',
  'import value from"./local.ts";',
  'export { value } from "./local.ts";',
  'export * from"./local.ts";',
  'require("./local.ts");',
  'require ("./local.ts");',
  'require( "./local.ts");',
  'require("./local.ts" );',
])("an undeclared local file that a policy input loads is refused: %j", async (policyText) => {
  expect(await refusal({ policyText })).toBe(UNMODELED);
});

test.each([
  "import(name);",
  "import (name);",
  "import( name);",
  "readFile(name);",
  "readdir(name);",
  'readFileSync ("x");',
  'globSync("x");',
])("a policy input that chooses its files at run time is refused: %j", async (policyText) => {
  expect(await refusal({ policyText })).toBe(UNMODELED);
});

test.each([
  'import { defineConfig } from "vitest/config";',
  'import { join } from "node:path";',
  `import self from "./${POLICY}";`,
])("a policy input without an undeclared file is measured: %j", async (policyText) => {
  expect(await refusal({ policyText })).toEqual(REFUSED_ONLY_FOR_ITS_HASH);
});

test("a cited decision is accepted", async () => {
  expect(await refusal({ record: { decision: "docs/adr/0001.md#12" } })).toEqual(REFUSED_ONLY_FOR_ITS_HASH);
});

test.each(["see docs/adr/0001.md#12", "docs/adr/0001.md#12 and more"])(
  "a decision with text around the citation is refused: %j",
  async (decision) => {
    expect(await refusal({ record: { decision } })).toBe(
      'G6: malformed candidate superman.ratchet.json: decision must match "<record>#<number>"',
    );
  },
);

test.each([`x${"0".repeat(64)}`, `${"0".repeat(64)}x`])(
  "a hash with a character too many is refused: %j",
  async (hash) => {
    expect(await refusal({ record: { qualityInputsHash: hash } })).toBe(
      "G6: malformed candidate superman.ratchet.json: qualityInputsHash must be 64-char lowercase hex",
    );
  },
);

test.each(["my-spec/topic", "spec/topic/more", "spec/topic_more"])(
  "only a whole spec branch name may record a first baseline: %j",
  async (branch) => {
    expect(await refusal({ branch })).toBe("G6: only a spec-kind PR can initialize or refresh a recorded baseline");
  },
);
