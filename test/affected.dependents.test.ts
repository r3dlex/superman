import { describe, expect, test } from "vitest";
import { walkDependents } from "../src/affected/dependents.ts";
import { propagateDependents } from "../src/affected/providers.ts";
import type { AffectedTypecheckProject } from "../src/config.ts";

const project = (id: string): AffectedTypecheckProject => ({
  id,
  root: `pkgs/${id}`,
  match: [`pkgs/${id}/**`],
  command: ["tsrs", "-p", `pkgs/${id}`],
});

const byId = new Map(["a", "b", "c"].map((id) => [id, project(id)]));

describe("walkDependents", () => {
  test("reads one node's edges in compareText order, so a diamond keeps the shortest lexically first chain", () => {
    const chains = walkDependents(
      "root",
      new Map([
        ["root", ["zeta", "alpha"]],
        ["alpha", ["beta"]],
        ["zeta", ["beta"]],
      ]),
      (id) => `projects:${id}`,
    );
    expect([...chains]).toEqual([
      ["root", "projects:root"],
      ["alpha", "projects:root → projects:alpha"],
      ["zeta", "projects:root → projects:zeta"],
      ["beta", "projects:root → projects:alpha → projects:beta"],
    ]);
  });
});

describe("propagateDependents", () => {
  test("adds each reverse dependent with its labeled chain and leaves the changed project's own reasons alone", () => {
    const selected = new Map([
      ["a", { project: project("a"), reasons: new Set(["pkgs/a/x.ts → projects:a (compiler-project)"]) }],
    ]);
    propagateDependents({
      startId: "a",
      originPath: "pkgs/a/x.ts",
      tag: "changed",
      byId,
      reverse: new Map([
        ["a", new Set(["b"])],
        ["b", new Set(["c"])],
        ["c", new Set(["b"])],
      ]),
      selected,
    });
    expect([...selected.keys()]).toEqual(["a", "b", "c"]);
    expect([...(selected.get("a")?.reasons ?? [])]).toEqual(["pkgs/a/x.ts → projects:a (compiler-project)"]);
    expect([...(selected.get("b")?.reasons ?? [])]).toEqual([
      "pkgs/a/x.ts → projects:a → projects:b (project-reference)",
    ]);
    expect([...(selected.get("c")?.reasons ?? [])]).toEqual([
      "pkgs/a/x.ts → projects:a → projects:b → projects:c (project-reference)",
    ]);
  });

  test("a deleted origin path tags each propagated reason deleted", () => {
    const selected = new Map([["a", { project: project("a"), reasons: new Set<string>() }]]);
    propagateDependents({
      startId: "a",
      originPath: "pkgs/a/old.ts",
      tag: "deleted",
      byId,
      reverse: new Map([["a", new Set(["b"])]]),
      selected,
    });
    expect([...(selected.get("b")?.reasons ?? [])]).toEqual([
      "pkgs/a/old.ts → projects:a → projects:b (project-reference, deleted)",
    ]);
  });
});
