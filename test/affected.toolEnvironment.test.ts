import { describe, expect, test } from "vitest";
import { createCsharpProvider } from "../src/affected/csharp.ts";
import { createElixirProvider } from "../src/affected/elixir.ts";
import { createMoonProvider } from "../src/affected/moonProvider.ts";
import { createNxProvider } from "../src/affected/nxProvider.ts";
import { createRustProvider } from "../src/affected/rust.ts";
import { createTurboProvider } from "../src/affected/turboProvider.ts";
import type { AffectedProvider } from "../src/affected/types.ts";
import { affectedTestConfig } from "./support/affectedEnv.ts";
import { type Reply, responderHost } from "./support/execHost.ts";

const CALLER = {
  PATH: "/caller/bin",
  HOME: "/home/dev",
  HTTPS_PROXY: "http://proxy.invalid:3128",
  CALLER_SETTING: "made-up",
  DECLARED_SETTING: "declared value",
};

const MIX_PROJECT = `defmodule Demo.MixProject do
  use Mix.Project

  def project do
    [app: :demo, version: "0.1.0", deps: []]
  end
end
`;

const PROVIDERS: Record<string, { provider: AffectedProvider; files: Record<string, string>; changed: string }> = {
  "cargo --version": {
    provider: createRustProvider(),
    files: { "Cargo.toml": "", "src/lib.rs": "" },
    changed: "src/lib.rs",
  },
  "dotnet --version": {
    provider: createCsharpProvider(),
    files: { "Demo.sln": "", "Demo/Demo.cs": "" },
    changed: "Demo/Demo.cs",
  },
  "elixir --version": {
    provider: createElixirProvider(),
    files: { "mix.exs": MIX_PROJECT, "lib/demo.ex": "", "test/demo_test.exs": "" },
    changed: "lib/demo.ex",
  },
  "moon project-graph --json": {
    provider: createMoonProvider(),
    files: { ".moon/workspace.yml": "", "packages/a.ts": "" },
    changed: "packages/a.ts",
  },
  "nx graph": {
    provider: createNxProvider(),
    files: { "nx.json": "{}", "packages/a.ts": "" },
    changed: "packages/a.ts",
  },
  "turbo ls": {
    provider: createTurboProvider(),
    files: { "turbo.json": "{}", "packages/a.ts": "" },
    changed: "packages/a.ts",
  },
};

async function start(command: string, reply: Reply, env: Record<string, string> = CALLER) {
  const { provider, files, changed } = PROVIDERS[command];
  const { host, calls } = responderHost([[() => true, reply]], "/repo");
  const config = affectedTestConfig();
  const answer = provider.affected({
    changed: [{ path: changed, status: "M" }],
    base: "1".repeat(40),
    head: "2".repeat(40),
    repo: {
      root: "/repo",
      config: { ...config, gates: { ...config.gates, env: ["DECLARED_SETTING"] } },
      baseFiles: Object.keys(files),
      candidateFiles: Object.keys(files),
      host,
      env,
      readBlob: async (_revision, path) => files[path],
    },
  });
  const report = await answer.then(JSON.stringify, (error: Error) => JSON.stringify(error.message));
  return { calls, report };
}

const TWO_LEFT_OUT =
  "\\n2 variable(s) of the caller were not passed on; declare a needed name in gates.env of superman.config.json";

describe.each(Object.keys(PROVIDERS))("the change provider that starts %s", (command) => {
  test("hands on the variables every tool gets and the declared one", async () => {
    const { calls } = await start(command, { status: 1 });

    expect([calls[0].program, ...calls[0].args].join(" ")).toMatch(new RegExp(`^${command}`, "u"));
    expect(calls[0].env).toMatchObject({
      PATH: "/repo/node_modules/.bin:/caller/bin",
      HOME: "/home/dev",
      DECLARED_SETTING: "declared value",
    });
    expect(calls[0].env).not.toHaveProperty("CALLER_SETTING");
    expect(calls[0].env).not.toHaveProperty("HTTPS_PROXY");
  });

  test("tells after a failure how many variables were left out, and no name", async () => {
    const { report } = await start(command, { status: 1, stderr: "broken" });

    expect(report).toContain(TWO_LEFT_OUT);
    expect(report).not.toMatch(/CALLER_SETTING|HTTPS_PROXY|made-up|proxy\.invalid/u);
  });

  test("tells nothing after a failure behind which nothing was left out", async () => {
    const { report } = await start(command, { status: 1, stderr: "broken" }, { PATH: "/caller/bin" });

    expect(report).toContain("broken");
    expect(report).not.toContain("not passed on");
  });
});

test("a missing cargo executable tells its spawn error and how many variables were left out", async () => {
  const { report } = await start("cargo --version", { throwNotFound: true });

  expect(JSON.parse(report)).toBe(
    "spawn cargo ENOENT\n2 variable(s) of the caller were not passed on; declare a needed name in gates.env of superman.config.json",
  );
});
