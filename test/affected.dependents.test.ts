import { describe, expect, test } from "vitest";
import { walkDependents } from "../src/affected/dependents.ts";

describe("walkDependents", () => {
  test("reads one node's edges in compareText order, so a diamond keeps the shortest lexically first chain", () => {
    const chains = walkDependents(
      "root",
      new Map([
        ["root", ["zeta", "alpha"]],
        ["alpha", ["beta"]],
        ["zeta", ["beta"]],
      ]),
      (id: string) => `projects:${id}`,
    );
    expect([...chains]).toEqual([
      ["root", "projects:root"],
      ["alpha", "projects:root → projects:alpha"],
      ["zeta", "projects:root → projects:zeta"],
      ["beta", "projects:root → projects:alpha → projects:beta"],
    ]);
  });
});
