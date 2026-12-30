import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { runDoctor } from "../src/doctor.ts";
import { type Call, responderHost } from "./support/execHost.ts";

const VALID_CONFIG = JSON.parse(readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8"));
const DECLARED = "DECLARED_SETTING";
const NOT_FOR_PROBES = [DECLARED, "CALLER_SETTING", "GIT_INDEX_FILE"];
const root = mkdtempSync(join(tmpdir(), "superman-doctor-environment-"));
const DENO = join(root, "caller-deno");
const CALLER = {
  PATH: "/caller/bin",
  HOME: "/home/dev",
  TRIVY_CACHE_DIR: "/caller/trivy",
  SUPERMAN_DENO_BIN: DENO,
  SUPERMAN_NODE_BIN: "/caller/node",
  [DECLARED]: "declared value",
  CALLER_SETTING: "made-up",
  GIT_INDEX_FILE: "/elsewhere/index",
};

let calls: Call[] = [];

beforeAll(async () => {
  const engine = { language: "elixir", tool: "made-up-engine", scope: ["lib/**/*.ex"], options: [] };
  const gates = { ...VALID_CONFIG.gates, env: [DECLARED], mutation: { enabled: true, engines: [engine] } };
  const pins = { pnpm: "12.29.0", archgate: "0.61.0", tsrs: "0.76.0", biome: "2.6.4", trivy: "0.76.1", node: "26" };
  const lock = {
    version: 1,
    pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
    overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
    tools: { ...pins, "made-up-engine": "1.0.0" },
  };
  const denoPin = { version: "2.9.8", [`${process.platform}-${process.arch}`]: { binarySha256: "0".repeat(64) } };
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, ".superman", "ci"), { recursive: true });
  writeFileSync(join(root, ".superman", "ci", "tool-assets.json"), JSON.stringify({ deno: denoPin }));
  writeFileSync(DENO, "deno");
  writeFileSync(join(root, "superman.config.json"), JSON.stringify({ ...VALID_CONFIG, gates }));
  writeFileSync(join(root, "superman.lock.json"), JSON.stringify(lock));
  writeFileSync(join(root, "mix.exs"), "defmodule Demo.MixProject do\nend\n");
});

beforeEach(async () => {
  const recording = responderHost([[({ program }) => program === DENO, {}]], root);
  const http = async () => ({ status: 404, text: async () => "{}" });
  await runDoctor({ cwd: root, host: recording.host, env: CALLER, http });
  calls = recording.calls;
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const versionProbesOf = (program: string) =>
  calls.filter((call) => call.program === program && call.args.includes("--version"));

describe("doctor probes a tool's version with the environment a gate gives that tool", () => {
  test.each([
    ["pnpm", "pnpm"],
    ["archgate", "archgate"],
    ["tsrs", "tsrs"],
    ["biome", "biome"],
    ["the mutation engine", "made-up-engine"],
    ["elixir", "elixir"],
    ["trivy", "trivy"],
    ["deno", DENO],
    ["node", "/caller/node"],
  ])("%s", (_tool, program) => {
    const probes = versionProbesOf(program);

    expect(probes).toHaveLength(1);
    expect(probes[0].env).toMatchObject({
      HOME: "/home/dev",
      PATH: `${join(root, "node_modules", ".bin")}:/caller/bin`,
    });
    for (const name of NOT_FOR_PROBES) expect(probes[0].env).not.toHaveProperty(name);
  });

  test("only trivy gets the names listed for trivy", () => {
    const trivy = versionProbesOf("trivy");
    const biome = versionProbesOf("biome");

    expect(trivy).toHaveLength(1);
    expect(biome).toHaveLength(1);
    expect(trivy[0].env).toHaveProperty("TRIVY_CACHE_DIR", "/caller/trivy");
    expect(biome[0].env).not.toHaveProperty("TRIVY_CACHE_DIR");
  });

  test("git and gh keep the environment of the caller", () => {
    const forge = calls.filter(({ program }) => program === "git" || program === "gh");

    expect(new Set(forge.map(({ program }) => program))).toEqual(new Set(["git", "gh"]));
    for (const { env } of forge) expect(env).toMatchObject(CALLER);
  });
});
