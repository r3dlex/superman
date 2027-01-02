import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ExecHost } from "../src/exec.ts";
import type { TicketKind } from "../src/gates/pathPolicy.ts";
import {
  checkDerivedReadiness,
  checkMarkdownCitations,
  checkRequirementOwnership,
  type DerivedReadinessInput,
  listTicketFiles,
  onlyStatusLineChanged,
  parseTicketKind,
  type ReadinessTicket,
  resolveTicketTraceability,
  type TicketKindResult,
  type TicketResolution,
  type TicketStatus,
  type TicketTreeEntry,
  type TraceabilityCheckResult,
  type TraceabilityFinding,
  type TraceabilityInput,
  type TraceabilityResult,
} from "../src/gates/traceability.ts";
import type { TreeEntry } from "../src/git.ts";
import { type Call, nodeHost, type Reply, responderHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function lsTreeStdout(entries: readonly TreeEntry[]): string {
  return entries.map((entry) => `${entry.mode} blob deadbeef\t${entry.path}\0`).join("");
}

type FakeGitConfig = {
  trees?: Record<string, Reply>;
  blobs?: Record<string, Reply>;
  changedTracker?: Reply;
  diffs?: Record<string, Reply>;
  mergeBase?: Reply;
};

function fakeGitHost(config: FakeGitConfig): { host: ExecHost; calls: Call[] } {
  return responderHost([
    [
      ({ args }) => args[0] === "ls-tree" && args[1] === "-r" && args[2] === "-z" && args[3] !== undefined,
      ({ args }) => config.trees?.[args[3]] ?? { status: 1, stderr: "missing tree" },
    ],
    [
      ({ args }) => args[0] === "show" && args[1] !== undefined,
      ({ args }) => config.blobs?.[args[1]] ?? { status: 1, stderr: "missing blob" },
    ],
    [({ args }) => args[0] === "merge-base", () => config.mergeBase ?? { status: 1, stderr: "no merge-base" }],
    [({ args }) => args[0] === "diff" && args[1] === "--name-only", () => config.changedTracker ?? { stdout: "" }],
    [
      ({ args }) => args[0] === "diff" && args[1] === "-U0" && args[2] === "--no-ext-diff",
      ({ args }) => config.diffs?.[args.at(-1) ?? ""] ?? { status: 1, stderr: "missing diff" },
    ],
  ]);
}

function expectFailure(result: TraceabilityResult, pattern: RegExp): void {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.errors.some((error: string) => pattern.test(error))).toBe(true);
  }
}

const BASE = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CAND = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MBASE = "cccccccccccccccccccccccccccccccccccccccc";

describe("listTicketFiles", () => {
  test("counts only direct numbered Markdown files under trackerRoot/slug/issues", () => {
    const entries: TreeEntry[] = [
      { mode: "100644", path: ".scratch/demo/spec.md" },
      { mode: "100644", path: ".scratch/demo/issues/01-alpha.md" },
      { mode: "100755", path: ".scratch/demo/issues/002-exec.md" },
      { mode: "120000", path: ".scratch/demo/issues/3-link.md" },
      { mode: "100644", path: ".scratch/demo/issues/04-.md" },
      { mode: "100644", path: ".scratch/demo/issues/10-ten.md" },
      { mode: "100644", path: ".scratch/demo/issues/sub/05-nested.md" },
      { mode: "100644", path: ".scratch/demo/issues/06-nested/file.md" },
      { mode: "100644", path: ".scratch/demo/issues/07-not-md.txt" },
      { mode: "100644", path: ".scratch/demo/issues/08-backup.md.bak" },
      { mode: "100644", path: ".scratch/demo/issues/12-axmd" },
      { mode: "100644", path: ".scratch/demo/issues/abc01-prefix.md" },
      { mode: "100644", path: ".scratch/demo/issues/readme.md" },
      { mode: "100644", path: ".scratch/demo/issues/09.md" },
      { mode: "100644", path: ".scratch/other/issues/11-other-slug.md" },
      { mode: "100644", path: ".scratch/xxxx/issues/01-same-len-slug.md" },
      { mode: "100644", path: ".scratch/demo/questions/13-question.md" },
    ];

    const expected: TicketTreeEntry[] = [
      { number: 1, rawNumber: "01", path: ".scratch/demo/issues/01-alpha.md", mode: "100644" },
      { number: 2, rawNumber: "002", path: ".scratch/demo/issues/002-exec.md", mode: "100755" },
      { number: 3, rawNumber: "3", path: ".scratch/demo/issues/3-link.md", mode: "120000" },
      { number: 4, rawNumber: "04", path: ".scratch/demo/issues/04-.md", mode: "100644" },
      { number: 10, rawNumber: "10", path: ".scratch/demo/issues/10-ten.md", mode: "100644" },
    ];

    expect(listTicketFiles(entries, ".scratch", "demo")).toEqual(expected);
    expect(listTicketFiles(entries, ".scratch///", "demo")).toEqual(expected);

    const nestedRootEntries: TreeEntry[] = [{ mode: "100644", path: "a/b/demo/issues/01-ok.md" }];
    expect(listTicketFiles(nestedRootEntries, "a/b//", "demo")).toEqual([
      { number: 1, rawNumber: "01", path: "a/b/demo/issues/01-ok.md", mode: "100644" },
    ]);
  });
});

describe("onlyStatusLineChanged", () => {
  test("accepts diffs where every changed content line is a bold or plain Status line", () => {
    const boldDiff = [
      "diff --git a/.scratch/demo/issues/01-a.md b/.scratch/demo/issues/01-a.md",
      "index 1111111..2222222 100644",
      "--- a/.scratch/demo/issues/01-a.md",
      "+++ b/.scratch/demo/issues/01-a.md",
      "@@ -5 +5 @@",
      "-**Status:** ready-for-agent",
      "+**Status:** resolved",
    ].join("\n");
    expect(onlyStatusLineChanged(boldDiff)).toBe(true);

    const plainCrlfDiff = "--- a/01-a.md\r\n+++ b/01-a.md\r\n@@ -1 +1 @@\r\n-Status: blocked\r\n+Status: resolved\r\n";
    expect(onlyStatusLineChanged(plainCrlfDiff)).toBe(true);
    expect(onlyStatusLineChanged("+**Status:** resolved")).toBe(true);
    expect(onlyStatusLineChanged("-Status: blocked")).toBe(true);
  });

  test("rejects empty diffs, headers only, body edits, bad Status formatting, and rule lines", () => {
    expect(onlyStatusLineChanged("")).toBe(false);
    expect(onlyStatusLineChanged("--- a/01.md\n+++ b/01.md\n")).toBe(false);
    expect(
      onlyStatusLineChanged(
        "--- a/01.md\n+++ b/01.md\n@@ -1,2 +1,2 @@\n-**Status:** blocked\n+**Status:** resolved\n+Extra line\n",
      ),
    ).toBe(false);
    expect(onlyStatusLineChanged("-**Status:**blocked\n+**Status:**resolved\n")).toBe(false);
    expect(onlyStatusLineChanged("-*Status:* blocked\n+*Status:* resolved\n")).toBe(false);
    expect(onlyStatusLineChanged("-**Kind:** behavior\n+**Kind:** refactor\n")).toBe(false);
    expect(onlyStatusLineChanged("----\n+---\n")).toBe(false);
    expect(onlyStatusLineChanged("++++\n")).toBe(false);
    expect(onlyStatusLineChanged("-  **Status:** blocked\n+  **Status:** resolved\n")).toBe(false);
    expect(onlyStatusLineChanged("- text +Status: resolved\n")).toBe(false);
  });
});

describe("parseTicketKind", () => {
  test("parses valid behavior, refactor, knowledge, and regression-test Kind lines in bold or plain form", () => {
    const cases: readonly [string, TicketKind][] = [
      ["# 01\n\n**Kind:** behavior\n", "behavior"],
      ["# 02\r\nKind: refactor  \r\n", "refactor"],
      ["# 03\n**Kind:**\tknowledge\n", "knowledge"],
      ["# 04\n\n**Kind:** regression-test\n", "regression-test"],
      ["# 05\r\nKind: regression-test  \r\n", "regression-test"],
    ];
    for (const [markdown, kind] of cases) {
      const result: TicketKindResult = parseTicketKind(markdown);
      expect(result).toEqual({ ok: true, kind });
    }
  });

  test("ignores prose mentions not anchored at line start", () => {
    const markdown = "# 01\n\nNotes about Kind: refactor in prose.\n\n**Kind:** behavior\n";
    expect(parseTicketKind(markdown)).toEqual({ ok: true, kind: "behavior" });
  });

  test("fails closed with specific reasons when Kind is missing, repeated, empty, or invalid", () => {
    const missing = parseTicketKind("# 01\n\n**Status:** ready-for-agent\n");
    expect(missing).toEqual({ ok: false, reason: "missing Kind line" });

    const repeated = parseTicketKind("**Kind:** behavior\n**Kind:** refactor\n");
    expect(repeated.ok).toBe(false);
    if (!repeated.ok) expect(repeated.reason).toContain("multiple Kind lines");

    const repeatedBlank = parseTicketKind("**Kind:** behavior\n**Kind:**   \n");
    expect(repeatedBlank.ok).toBe(false);
    if (!repeatedBlank.ok) expect(repeatedBlank.reason).toContain("multiple Kind lines");

    for (const bad of ["**Kind:**   \n", "**Kind:** feature\n", "**Kind:** behavior extra\n"]) {
      const res = parseTicketKind(bad);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toContain("invalid Kind");
        expect(res.reason).toContain("(expected behavior, refactor, knowledge, or regression-test)");
      }
    }
  });
});

describe("resolveTicketTraceability (responderHost)", () => {
  test("rejects invalid ticket template and non-matching branches", async () => {
    const { host } = fakeGitHost({});
    const badTemplate: TraceabilityInput = {
      cwd: "/repo",
      branch: "ticket/demo-01",
      baseSha: BASE,
      candidateSha: CAND,
      ticketTemplate: "ticket/{slug}",
      target: host,
    };
    expectFailure(await resolveTicketTraceability(badTemplate), /invalid ticket branch template/u);

    const nonTicket = await resolveTicketTraceability({
      cwd: "/repo",
      branch: "spec/demo",
      baseSha: BASE,
      candidateSha: CAND,
      target: host,
    });
    expectFailure(nonTicket, /does not match ticket branch template/u);
  });

  test("fails closed when git ls-tree fails, overflows, or returns malformed output", async () => {
    const failBase = fakeGitHost({ trees: { [BASE]: { status: 1 }, [CAND]: { stdout: "" } } });
    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-01",
        baseSha: BASE,
        candidateSha: CAND,
        target: failBase.host,
      }),
      new RegExp(`cannot read tree for ${BASE}`),
    );

    const notFound = fakeGitHost({ trees: { [BASE]: { throwNotFound: true } } });
    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-01",
        baseSha: BASE,
        candidateSha: CAND,
        target: notFound.host,
      }),
      new RegExp(`cannot read tree for ${BASE}`),
    );

    const badCand = fakeGitHost({
      trees: {
        [BASE]: { stdout: lsTreeStdout([{ mode: "100644", path: ".scratch/demo/spec.md" }]) },
        [CAND]: { stdout: "malformed-without-tab\0" },
      },
    });
    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-01",
        baseSha: BASE,
        candidateSha: CAND,
        target: badCand.host,
      }),
      new RegExp(`cannot read tree for ${CAND}`),
    );
  });

  const createApprovedBaseAlphaFixture = () => {
    const baseTree: TreeEntry[] = [
      { mode: "100644", path: ".scratch/demo/spec.md" },
      { mode: "100644", path: ".scratch/demo/issues/01-alpha.md" },
    ];
    const fake = fakeGitHost({
      trees: { [BASE]: { stdout: lsTreeStdout(baseTree) }, [CAND]: { stdout: lsTreeStdout(baseTree) } },
      blobs: {
        [`${BASE}:.scratch/demo/issues/01-alpha.md`]: { stdout: "# 01\n**Kind:** knowledge\n**Status:** blocked\n" },
        [`${CAND}:.scratch/demo/issues/01-alpha.md`]: { stdout: "# 01\n**Kind:** behavior\n**Status:** resolved\n" },
      },
      changedTracker: { stdout: ".scratch/demo/issues/01-alpha.md\0" },
      diffs: {
        ".scratch/demo/issues/01-alpha.md": {
          stdout:
            "--- a/.scratch/demo/issues/01-alpha.md\n+++ b/.scratch/demo/issues/01-alpha.md\n@@ -3 +3 @@\n-**Status:** blocked\n+**Status:** resolved\n",
        },
      },
    });
    const expected: TicketResolution = {
      ticket: ".scratch/demo/issues/01-alpha.md",
      kind: "knowledge",
      brought: false,
      slug: "demo",
      number: 1,
    };
    return { fake, expected };
  };

  test("resolveTicketTraceability resolves an approved-base ticket with exact spelling, reads Kind from baseSha, uses a three-dot diff, and rejects spelling mismatches", async () => {
    const { fake, expected } = createApprovedBaseAlphaFixture();

    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-001",
        baseSha: BASE,
        candidateSha: CAND,
        target: { host: fake.host, env: { SUPERMAN_TEST_ENV: "yes" } },
      }),
      /does not match branch spelling 001/u,
    );

    const result: TraceabilityResult = await resolveTicketTraceability({
      cwd: "/repo",
      branch: "ticket/demo-01",
      baseSha: BASE,
      candidateSha: CAND,
      target: { host: fake.host, env: { SUPERMAN_TEST_ENV: "yes" } },
    });

    expect(result).toEqual({ ok: true, resolution: expected });
    expect(fake.calls[0]?.env?.SUPERMAN_TEST_ENV).toBe("yes");
    expect(
      fake.calls.some(
        (call) =>
          call.args.join(" ") === `diff -U0 --no-ext-diff ${BASE}...${CAND} -- .scratch/demo/issues/01-alpha.md`,
      ),
    ).toBe(true);
  });

  test("resolveTicketTraceability resolves a ticket when GitOptions omits env, and through the default host when target is omitted", async () => {
    const { fake, expected } = createApprovedBaseAlphaFixture();
    const withOptionsNoEnv = await resolveTicketTraceability({
      cwd: "/repo",
      branch: "ticket/demo-01",
      baseSha: BASE,
      candidateSha: CAND,
      target: { host: fake.host },
    });
    expect(withOptionsNoEnv).toEqual({ ok: true, resolution: expected });

    const previous = Reflect.get(globalThis, "Deno");
    Reflect.set(globalThis, "Deno", fake.host);
    try {
      expect(
        await resolveTicketTraceability({
          cwd: "/repo",
          branch: "ticket/demo-01",
          baseSha: BASE,
          candidateSha: CAND,
        }),
      ).toEqual({ ok: true, resolution: expected });
    } finally {
      if (previous === undefined) Reflect.deleteProperty(globalThis, "Deno");
      else Reflect.set(globalThis, "Deno", previous);
    }
  });

  test("supports custom trackerRoot and custom ticketTemplate", async () => {
    const tree: TreeEntry[] = [
      { mode: "100644", path: "tracker/demo/spec.md" },
      { mode: "100644", path: "tracker/demo/issues/07-custom.md" },
    ];
    const { host } = fakeGitHost({
      trees: { [BASE]: { stdout: lsTreeStdout(tree) }, [CAND]: { stdout: lsTreeStdout(tree) } },
      blobs: { [`${BASE}:tracker/demo/issues/07-custom.md`]: { stdout: "Kind: refactor\n" } },
      changedTracker: { stdout: "" },
    });

    const result = await resolveTicketTraceability({
      cwd: "/repo",
      branch: "issue/07/demo",
      baseSha: BASE,
      candidateSha: CAND,
      trackerRoot: "tracker/",
      ticketTemplate: "issue/{nn}/{slug}",
      target: host,
    });
    expect(result).toEqual({
      ok: true,
      resolution: {
        ticket: "tracker/demo/issues/07-custom.md",
        kind: "refactor",
        brought: false,
        slug: "demo",
        number: 7,
      },
    });
  });

  test("fails when spec.md is missing, base has duplicate ticket numbers, or base mode/blob/Kind is invalid", async () => {
    const noSpec = fakeGitHost({
      trees: {
        [BASE]: { stdout: lsTreeStdout([{ mode: "100644", path: ".scratch/demo/issues/01-a.md" }]) },
        [CAND]: { stdout: lsTreeStdout([{ mode: "100644", path: ".scratch/demo/issues/01-a.md" }]) },
      },
      blobs: { [`${BASE}:.scratch/demo/issues/01-a.md`]: { stdout: "**Kind:** behavior\n" } },
    });
    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-01",
        baseSha: BASE,
        candidateSha: CAND,
        target: noSpec.host,
      }),
      /\.scratch\/demo\/spec\.md does not exist/u,
    );

    const dupBaseTree: TreeEntry[] = [
      { mode: "100644", path: ".scratch/demo/spec.md" },
      { mode: "100644", path: ".scratch/demo/issues/01-a.md" },
      { mode: "100644", path: ".scratch/demo/issues/001-b.md" },
    ];
    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-01",
        baseSha: BASE,
        candidateSha: CAND,
        target: fakeGitHost({
          trees: { [BASE]: { stdout: lsTreeStdout(dupBaseTree) }, [CAND]: { stdout: lsTreeStdout(dupBaseTree) } },
        }).host,
      }),
      /base holds multiple files for ticket 1: \.scratch\/demo\/issues\/01-a\.md, \.scratch\/demo\/issues\/001-b\.md/u,
    );

    const badBaseMode: TreeEntry[] = [
      { mode: "100644", path: ".scratch/demo/spec.md" },
      { mode: "100755", path: ".scratch/demo/issues/01-a.md" },
    ];
    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-01",
        baseSha: BASE,
        candidateSha: CAND,
        target: fakeGitHost({
          trees: { [BASE]: { stdout: lsTreeStdout(badBaseMode) }, [CAND]: { stdout: lsTreeStdout(badBaseMode) } },
          blobs: { [`${BASE}:.scratch/demo/issues/01-a.md`]: { stdout: "**Kind:** behavior\n" } },
        }).host,
      }),
      /base ticket .* must have mode 100644/u,
    );

    const validBaseTree: TreeEntry[] = [
      { mode: "100644", path: ".scratch/demo/spec.md" },
      { mode: "100644", path: ".scratch/demo/issues/01-a.md" },
    ];
    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-01",
        baseSha: BASE,
        candidateSha: CAND,
        target: fakeGitHost({
          trees: { [BASE]: { stdout: lsTreeStdout(validBaseTree) }, [CAND]: { stdout: lsTreeStdout(validBaseTree) } },
        }).host,
      }),
      /cannot read \.scratch\/demo\/issues\/01-a\.md/u,
    );

    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-01",
        baseSha: BASE,
        candidateSha: CAND,
        target: fakeGitHost({
          trees: { [BASE]: { stdout: lsTreeStdout(validBaseTree) }, [CAND]: { stdout: lsTreeStdout(validBaseTree) } },
          blobs: { [`${BASE}:.scratch/demo/issues/01-a.md`]: { stdout: "**Kind:** bogus\n" } },
        }).host,
      }),
      /invalid Kind "bogus"/u,
    );
  });

  const approvedBaseTree: TreeEntry[] = [
    { mode: "100644", path: ".scratch/demo/spec.md" },
    { mode: "100644", path: ".scratch/demo/issues/01-a.md" },
  ];
  const approvedBaseBlobs = { [`${BASE}:.scratch/demo/issues/01-a.md`]: { stdout: "**Kind:** behavior\n" } };

  test("resolveTicketTraceability rejects deletion of an approved-base ticket on candidate", async () => {
    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-01",
        baseSha: BASE,
        candidateSha: CAND,
        target: fakeGitHost({
          trees: {
            [BASE]: { stdout: lsTreeStdout(approvedBaseTree) },
            [CAND]: { stdout: lsTreeStdout([{ mode: "100644", path: ".scratch/demo/spec.md" }]) },
          },
          blobs: approvedBaseBlobs,
          changedTracker: { stdout: "" },
        }).host,
      }),
      /deleted or renamed on candidate/u,
    );
  });

  test("resolveTicketTraceability rejects non-regular candidate modes on an approved-base ticket", async () => {
    for (const mode of ["100755", "120000", "160000"]) {
      const badCandTree: TreeEntry[] = [
        { mode: "100644", path: ".scratch/demo/spec.md" },
        { mode, path: ".scratch/demo/issues/01-a.md" },
      ];
      expectFailure(
        await resolveTicketTraceability({
          cwd: "/repo",
          branch: "ticket/demo-01",
          baseSha: BASE,
          candidateSha: CAND,
          target: fakeGitHost({
            trees: {
              [BASE]: { stdout: lsTreeStdout(approvedBaseTree) },
              [CAND]: { stdout: lsTreeStdout(badCandTree) },
            },
            blobs: approvedBaseBlobs,
            changedTracker: { stdout: "" },
          }).host,
        }),
        /candidate ticket .* must have mode 100644/u,
      );
    }
  });

  test("resolveTicketTraceability rejects git diff --name-only failure and edits to other tracker files", async () => {
    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-01",
        baseSha: BASE,
        candidateSha: CAND,
        target: fakeGitHost({
          trees: {
            [BASE]: { stdout: lsTreeStdout(approvedBaseTree) },
            [CAND]: { stdout: lsTreeStdout(approvedBaseTree) },
          },
          blobs: approvedBaseBlobs,
          changedTracker: { status: 1 },
        }).host,
      }),
      /cannot diff \.scratch/u,
    );

    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-01",
        baseSha: BASE,
        candidateSha: CAND,
        target: fakeGitHost({
          trees: {
            [BASE]: { stdout: lsTreeStdout(approvedBaseTree) },
            [CAND]: { stdout: lsTreeStdout(approvedBaseTree) },
          },
          blobs: approvedBaseBlobs,
          changedTracker: { stdout: ".scratch/demo/spec.md\0" },
        }).host,
      }),
      /may not change tracker path \.scratch\/demo\/spec\.md/u,
    );
  });

  test("resolveTicketTraceability rejects git diff -U0 failure and non-Status edits to the ticket", async () => {
    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-01",
        baseSha: BASE,
        candidateSha: CAND,
        target: fakeGitHost({
          trees: {
            [BASE]: { stdout: lsTreeStdout(approvedBaseTree) },
            [CAND]: { stdout: lsTreeStdout(approvedBaseTree) },
          },
          blobs: approvedBaseBlobs,
          changedTracker: { stdout: ".scratch/demo/issues/01-a.md\0" },
          diffs: { ".scratch/demo/issues/01-a.md": { status: 1 } },
        }).host,
      }),
      /cannot diff \.scratch\/demo\/issues\/01-a\.md/u,
    );

    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-01",
        baseSha: BASE,
        candidateSha: CAND,
        target: fakeGitHost({
          trees: {
            [BASE]: { stdout: lsTreeStdout(approvedBaseTree) },
            [CAND]: { stdout: lsTreeStdout(approvedBaseTree) },
          },
          blobs: approvedBaseBlobs,
          changedTracker: { stdout: ".scratch/demo/issues/01-a.md\0" },
          diffs: {
            ".scratch/demo/issues/01-a.md": { stdout: "-**Kind:** behavior\n+**Kind:** refactor\n" },
          },
        }).host,
      }),
      /may only edit the Status line/u,
    );
  });

  const broughtBaseTree: TreeEntry[] = [{ mode: "100644", path: ".scratch/demo/spec.md" }];
  const broughtCandTree: TreeEntry[] = [
    { mode: "100644", path: ".scratch/demo/spec.md" },
    { mode: "100644", path: ".scratch/demo/issues/02-fix.md" },
  ];

  test("resolveTicketTraceability resolves a valid brought ticket when merge-base equals baseSha without an extra ls-tree", async () => {
    const sameMb = fakeGitHost({
      trees: { [BASE]: { stdout: lsTreeStdout(broughtBaseTree) }, [CAND]: { stdout: lsTreeStdout(broughtCandTree) } },
      mergeBase: { stdout: `${BASE}\n` },
      blobs: { [`${CAND}:.scratch/demo/issues/02-fix.md`]: { stdout: "# 02\n**Kind:** behavior\n" } },
      changedTracker: { stdout: ".scratch/demo/issues/02-fix.md\0" },
    });
    expect(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-02",
        baseSha: BASE,
        candidateSha: CAND,
        target: sameMb.host,
      }),
    ).toEqual({
      ok: true,
      resolution: {
        ticket: ".scratch/demo/issues/02-fix.md",
        kind: "behavior",
        brought: true,
        slug: "demo",
        number: 2,
      },
    });
    expect(sameMb.calls.filter((call) => call.args[0] === "ls-tree")).toHaveLength(2);
  });

  test("resolveTicketTraceability resolves a valid refactor brought ticket when merge-base differs from baseSha", async () => {
    const diffMb = fakeGitHost({
      trees: {
        [BASE]: { stdout: lsTreeStdout(broughtBaseTree) },
        [MBASE]: { stdout: lsTreeStdout(broughtBaseTree) },
        [CAND]: { stdout: lsTreeStdout(broughtCandTree) },
      },
      mergeBase: { stdout: `${MBASE}\n` },
      blobs: { [`${CAND}:.scratch/demo/issues/02-fix.md`]: { stdout: "# 02\n**Kind:** refactor\n" } },
      changedTracker: { stdout: ".scratch/demo/issues/02-fix.md\0" },
    });
    expect(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-02",
        baseSha: BASE,
        candidateSha: CAND,
        target: diffMb.host,
      }),
    ).toEqual({
      ok: true,
      resolution: {
        ticket: ".scratch/demo/issues/02-fix.md",
        kind: "refactor",
        brought: true,
        slug: "demo",
        number: 2,
      },
    });
    expect(diffMb.calls.filter((call) => call.args[0] === "ls-tree")).toHaveLength(3);
  });

  test("resolveTicketTraceability short-circuits when merge-base fails, returns empty, or merge-base ls-tree fails", async () => {
    for (const mb of [{ status: 1 }, { stdout: "   \n" }]) {
      const mbFail = await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-02",
        baseSha: BASE,
        candidateSha: CAND,
        target: fakeGitHost({
          trees: {
            [BASE]: { stdout: lsTreeStdout(broughtBaseTree) },
            [CAND]: { stdout: lsTreeStdout(broughtCandTree) },
          },
          mergeBase: mb,
        }).host,
      });
      expectFailure(mbFail, /cannot resolve merge-base/u);
      if (!mbFail.ok) expect(mbFail.errors).toHaveLength(1);
    }

    const mbTreeFail = await resolveTicketTraceability({
      cwd: "/repo",
      branch: "ticket/demo-02",
      baseSha: BASE,
      candidateSha: CAND,
      target: fakeGitHost({
        trees: { [BASE]: { stdout: lsTreeStdout(broughtBaseTree) }, [CAND]: { stdout: lsTreeStdout(broughtCandTree) } },
        mergeBase: { stdout: `${MBASE}\n` },
      }).host,
    });
    expectFailure(mbTreeFail, /cannot read tree for merge-base/u);
    if (!mbTreeFail.ok) expect(mbTreeFail.errors).toHaveLength(1);
  });

  test("resolveTicketTraceability rejects a brought ticket whose number already existed at merge-base, whose zero-padding disagrees, or when 0 or 2 issue files are added", async () => {
    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-02",
        baseSha: BASE,
        candidateSha: CAND,
        target: fakeGitHost({
          trees: {
            [BASE]: { stdout: lsTreeStdout(broughtBaseTree) },
            [MBASE]: { stdout: lsTreeStdout(broughtCandTree) },
            [CAND]: { stdout: lsTreeStdout(broughtCandTree) },
          },
          mergeBase: { stdout: `${MBASE}\n` },
          blobs: { [`${CAND}:.scratch/demo/issues/02-fix.md`]: { stdout: "**Kind:** behavior\n" } },
          changedTracker: { stdout: ".scratch/demo/issues/02-fix.md\0" },
        }).host,
      }),
      /merge-base already holds ticket 2/u,
    );

    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-02",
        baseSha: BASE,
        candidateSha: CAND,
        target: fakeGitHost({
          trees: {
            [BASE]: { stdout: lsTreeStdout(broughtBaseTree) },
            [CAND]: {
              stdout: lsTreeStdout([...broughtBaseTree, { mode: "100644", path: ".scratch/demo/issues/002-fix.md" }]),
            },
          },
          mergeBase: { stdout: `${BASE}\n` },
          blobs: { [`${CAND}:.scratch/demo/issues/002-fix.md`]: { stdout: "**Kind:** behavior\n" } },
          changedTracker: { stdout: ".scratch/demo/issues/002-fix.md\0" },
        }).host,
      }),
      /does not match branch spelling 02/u,
    );

    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-02",
        baseSha: BASE,
        candidateSha: CAND,
        target: fakeGitHost({
          trees: {
            [BASE]: { stdout: lsTreeStdout(broughtBaseTree) },
            [CAND]: { stdout: lsTreeStdout(broughtBaseTree) },
          },
          mergeBase: { stdout: `${BASE}\n` },
          changedTracker: { stdout: "" },
        }).host,
      }),
      /expected exactly one brought ticket file.*found 0/u,
    );

    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-02",
        baseSha: BASE,
        candidateSha: CAND,
        target: fakeGitHost({
          trees: {
            [BASE]: { stdout: lsTreeStdout(broughtBaseTree) },
            [CAND]: {
              stdout: lsTreeStdout([
                ...broughtBaseTree,
                { mode: "100644", path: ".scratch/demo/issues/02-a.md" },
                { mode: "100644", path: ".scratch/demo/issues/002-b.md" },
              ]),
            },
          },
          mergeBase: { stdout: `${BASE}\n` },
          changedTracker: { stdout: ".scratch/demo/issues/02-a.md\0.scratch/demo/issues/002-b.md\0" },
        }).host,
      }),
      /expected exactly one brought ticket file.*found 2/u,
    );
  });

  test("resolveTicketTraceability rejects non-regular brought ticket modes without reading blobs, an unreadable blob, a missing or knowledge Kind, spec.md edits, and diff errors", async () => {
    for (const mode of ["100755", "120000", "160000"]) {
      const badMode = fakeGitHost({
        trees: {
          [BASE]: { stdout: lsTreeStdout(broughtBaseTree) },
          [CAND]: { stdout: lsTreeStdout([...broughtBaseTree, { mode, path: ".scratch/demo/issues/02-fix.md" }]) },
        },
        mergeBase: { stdout: `${BASE}\n` },
        changedTracker: { stdout: ".scratch/demo/issues/02-fix.md\0" },
      });
      expectFailure(
        await resolveTicketTraceability({
          cwd: "/repo",
          branch: "ticket/demo-02",
          baseSha: BASE,
          candidateSha: CAND,
          target: badMode.host,
        }),
        /brought ticket .* must have mode 100644/u,
      );
      expect(badMode.calls.some((call) => call.args[0] === "show")).toBe(false);
    }

    const badBroughtBlobs: readonly [Record<string, Reply>, RegExp][] = [
      [{}, /cannot read brought ticket/u],
      [{ [`${CAND}:.scratch/demo/issues/02-fix.md`]: { stdout: "# No kind\n" } }, /missing Kind line/u],
      [
        { [`${CAND}:.scratch/demo/issues/02-fix.md`]: { stdout: "**Kind:** knowledge\n" } },
        /cannot declare Kind: knowledge/u,
      ],
      [
        { [`${CAND}:.scratch/demo/issues/02-fix.md`]: { stdout: "**Kind:** regression-test\n" } },
        /cannot declare Kind: regression-test/u,
      ],
    ];
    for (const [blobs, pattern] of badBroughtBlobs) {
      expectFailure(
        await resolveTicketTraceability({
          cwd: "/repo",
          branch: "ticket/demo-02",
          baseSha: BASE,
          candidateSha: CAND,
          target: fakeGitHost({
            trees: {
              [BASE]: { stdout: lsTreeStdout(broughtBaseTree) },
              [CAND]: { stdout: lsTreeStdout(broughtCandTree) },
            },
            mergeBase: { stdout: `${BASE}\n` },
            blobs,
            changedTracker: { stdout: ".scratch/demo/issues/02-fix.md\0" },
          }).host,
        }),
        pattern,
      );
    }

    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-02",
        baseSha: BASE,
        candidateSha: CAND,
        target: fakeGitHost({
          trees: {
            [BASE]: { stdout: lsTreeStdout(broughtBaseTree) },
            [CAND]: { stdout: lsTreeStdout(broughtCandTree) },
          },
          mergeBase: { stdout: `${BASE}\n` },
          blobs: { [`${CAND}:.scratch/demo/issues/02-fix.md`]: { stdout: "**Kind:** behavior\n" } },
          changedTracker: { stdout: ".scratch/demo/issues/02-fix.md\0.scratch/demo/spec.md\0" },
        }).host,
      }),
      /brought ticket PR may not change tracker path \.scratch\/demo\/spec\.md/u,
    );

    expectFailure(
      await resolveTicketTraceability({
        cwd: "/repo",
        branch: "ticket/demo-02",
        baseSha: BASE,
        candidateSha: CAND,
        target: fakeGitHost({
          trees: {
            [BASE]: { stdout: lsTreeStdout(broughtBaseTree) },
            [CAND]: { stdout: lsTreeStdout(broughtCandTree) },
          },
          mergeBase: { stdout: `${BASE}\n` },
          blobs: { [`${CAND}:.scratch/demo/issues/02-fix.md`]: { stdout: "**Kind:** behavior\n" } },
          changedTracker: { status: 1 },
        }).host,
      }),
      /cannot diff \.scratch/u,
    );
  });
});

function writeRepoFile(repo: string, rel: string, content: string): void {
  const full = join(repo, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function commitAll(repo: string, message: string): string {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

describe("resolveTicketTraceability (temp-git nodeHost integration)", () => {
  test("verifies normal Status-only edit, body-edit refusal, and spec-edit refusal in a real Git repo", async () => {
    const repo = initRepo("superman-trace-normal-");
    tempDirs.push(repo);
    const host = nodeHost();
    writeRepoFile(repo, ".scratch/demo/spec.md", "# Spec\n");
    writeRepoFile(
      repo,
      ".scratch/demo/issues/01-task.md",
      "# 01\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
    );
    const baseSha = commitAll(repo, "base");

    git(repo, "checkout", "-q", "-b", "ticket/demo-01");
    writeRepoFile(repo, ".scratch/demo/issues/01-task.md", "# 01\n\n**Status:** resolved\n\n**Kind:** behavior\n");
    const statusOnlySha = commitAll(repo, "status only");

    expect(
      await resolveTicketTraceability({
        cwd: repo,
        branch: "ticket/demo-01",
        baseSha,
        candidateSha: statusOnlySha,
        target: host,
      }),
    ).toEqual({
      ok: true,
      resolution: {
        ticket: ".scratch/demo/issues/01-task.md",
        kind: "behavior",
        brought: false,
        slug: "demo",
        number: 1,
      },
    });

    writeRepoFile(
      repo,
      ".scratch/demo/issues/01-task.md",
      "# 01 edited\n\n**Status:** resolved\n\n**Kind:** behavior\n",
    );
    const bodyEditSha = commitAll(repo, "body edit");
    expectFailure(
      await resolveTicketTraceability({
        cwd: repo,
        branch: "ticket/demo-01",
        baseSha,
        candidateSha: bodyEditSha,
        target: host,
      }),
      /may only edit the Status line/u,
    );
  });

  test("resolveTicketTraceability reads regression-test Kind from the approved base", async () => {
    const repo = initRepo("superman-trace-regression-");
    tempDirs.push(repo);
    const host = nodeHost();
    writeRepoFile(repo, ".scratch/demo/spec.md", "# Spec\n");
    writeRepoFile(
      repo,
      ".scratch/demo/issues/01-task.md",
      "# 01\n\n**Status:** ready-for-agent\n\n**Kind:** regression-test\n",
    );
    const baseSha = commitAll(repo, "base");

    git(repo, "checkout", "-q", "-b", "ticket/demo-01");
    writeRepoFile(
      repo,
      ".scratch/demo/issues/01-task.md",
      "# 01\n\n**Status:** resolved\n\n**Kind:** regression-test\n",
    );
    writeRepoFile(repo, "test/regression.test.ts", "export const regression = true;\n");
    const candidateSha = commitAll(repo, "status and regression test");

    expect(
      await resolveTicketTraceability({
        cwd: repo,
        branch: "ticket/demo-01",
        baseSha,
        candidateSha,
        target: host,
      }),
    ).toEqual({
      ok: true,
      resolution: {
        ticket: ".scratch/demo/issues/01-task.md",
        kind: "regression-test",
        brought: false,
        slug: "demo",
        number: 1,
      },
    });
  });

  test("resolveTicketTraceability refuses a ticket PR that changes regression-test Kind", async () => {
    const repo = initRepo("superman-trace-regression-kind-");
    tempDirs.push(repo);
    const host = nodeHost();
    writeRepoFile(repo, ".scratch/demo/spec.md", "# Spec\n");
    writeRepoFile(
      repo,
      ".scratch/demo/issues/01-task.md",
      "# 01\n\n**Status:** ready-for-agent\n\n**Kind:** regression-test\n",
    );
    const baseSha = commitAll(repo, "base");

    git(repo, "checkout", "-q", "-b", "ticket/demo-01");
    writeRepoFile(repo, ".scratch/demo/issues/01-task.md", "# 01\n\n**Status:** resolved\n\n**Kind:** behavior\n");
    const candidateSha = commitAll(repo, "attempt reclassification");

    expectFailure(
      await resolveTicketTraceability({
        cwd: repo,
        branch: "ticket/demo-01",
        baseSha,
        candidateSha,
        target: host,
      }),
      /may only edit the Status line/u,
    );
  });

  test("verifies brought ticket success, executable refusal, symlink refusal, and merge-base renumbering refusal in Git", async () => {
    const repo = initRepo("superman-trace-brought-");
    tempDirs.push(repo);
    const host = nodeHost();
    writeRepoFile(repo, ".scratch/demo/spec.md", "# Spec\n");
    writeRepoFile(repo, ".scratch/demo/issues/01-existing.md", "# 01\n**Kind:** behavior\n");
    const baseSha = commitAll(repo, "base");

    git(repo, "checkout", "-q", "-b", "ticket/demo-02");
    writeRepoFile(repo, ".scratch/demo/issues/02-fix.md", "# 02\n**Kind:** behavior\n");
    const okSha = commitAll(repo, "add brought ticket");
    expect(
      await resolveTicketTraceability({
        cwd: repo,
        branch: "ticket/demo-02",
        baseSha,
        candidateSha: okSha,
        target: host,
      }),
    ).toEqual({
      ok: true,
      resolution: {
        ticket: ".scratch/demo/issues/02-fix.md",
        kind: "behavior",
        brought: true,
        slug: "demo",
        number: 2,
      },
    });

    chmodSync(join(repo, ".scratch/demo/issues/02-fix.md"), 0o755);
    const execSha = commitAll(repo, "make executable");
    expectFailure(
      await resolveTicketTraceability({
        cwd: repo,
        branch: "ticket/demo-02",
        baseSha,
        candidateSha: execSha,
        target: host,
      }),
      /must have mode 100644/u,
    );

    git(repo, "checkout", "-q", "-b", "ticket/demo-03", baseSha);
    writeRepoFile(repo, "outside.md", "# 03\n**Kind:** behavior\n");
    symlinkSync("../../../outside.md", join(repo, ".scratch/demo/issues/03-link.md"));
    const linkSha = commitAll(repo, "symlink ticket");
    expectFailure(
      await resolveTicketTraceability({
        cwd: repo,
        branch: "ticket/demo-03",
        baseSha,
        candidateSha: linkSha,
        target: host,
      }),
      /must have mode 100644/u,
    );

    git(repo, "checkout", "-q", "-b", "ticket/demo-01-branch", baseSha);
    writeRepoFile(repo, "src.txt", "change\n");
    const branchSha = commitAll(repo, "work on old ticket 01");
    git(repo, "checkout", "-q", "main");
    rmSync(join(repo, ".scratch/demo/issues/01-existing.md"));
    const movedMainSha = commitAll(repo, "remove 01 on main");
    expectFailure(
      await resolveTicketTraceability({
        cwd: repo,
        branch: "ticket/demo-01",
        baseSha: movedMainSha,
        candidateSha: branchSha,
        target: host,
      }),
      /merge-base already holds ticket 1/u,
    );
  });
});

function ticketDoc(status: TicketStatus | string, blockedBy: string, bold = true): string {
  return bold
    ? `# Ticket\n\n**Blocked by:** ${blockedBy}\n\n**Status:** ${status}\n`
    : `# Ticket\r\nBlocked by: ${blockedBy}\r\nStatus: ${status}\r\n`;
}

describe("checkDerivedReadiness", () => {
  test("passes when declared statuses agree with computed readiness across all grammar forms and optional ticketMap", () => {
    const tickets: ReadinessTicket[] = [
      { number: 1, path: ".scratch/demo/issues/01-boot.md", content: ticketDoc("resolved", "Gate 1 bootstrap") },
      {
        number: 2,
        path: ".scratch/demo/issues/02-ready.md",
        content: ticketDoc("ready-for-agent", "01, spec/superman-v0--flows", false),
      },
      { number: 3, path: ".scratch/demo/issues/03-none.md", content: ticketDoc("ready-for-agent", "None") },
      {
        number: 4,
        path: ".scratch/demo/issues/04-blocked.md",
        content: ticketDoc("blocked", "02, spec/superman-v0-missing"),
      },
      { number: 5, path: ".scratch/demo/issues/05-post.md", content: ticketDoc("post-v0", "04") },
      { number: 6, path: ".scratch/demo/issues/06-post-sat.md", content: ticketDoc("post-v0", "None") },
    ];
    const input: DerivedReadinessInput = {
      tickets,
      resolvedTickets: new Set([1]),
      satisfiedSelectors: new Set(["spec/superman-v0--flows"]),
      gate1Satisfied: true,
      ticketMap: new Map([
        [1, "Gate 1 bootstrap"],
        [2, "01,spec/superman-v0--flows"],
        [3, "  none  "],
        [4, "02, spec/superman-v0-missing"],
        [5, "04"],
        [6, "None"],
      ]),
    };

    const result: TraceabilityCheckResult = checkDerivedReadiness(input);
    expect(result).toEqual({ ok: true, findings: [] });
  });

  test("checkDerivedReadiness fails when declared Status disagrees with computed readiness", () => {
    const tickets: ReadinessTicket[] = [
      { number: 1, path: "01.md", content: ticketDoc("ready-for-agent", "Gate 1 bootstrap") },
      { number: 2, path: "02.md", content: ticketDoc("ready-for-agent", "01") },
      { number: 3, path: "03.md", content: ticketDoc("ready-for-agent", "spec/demo-gate") },
      { number: 4, path: "04.md", content: ticketDoc("blocked", "None") },
      { number: 5, path: "05.md", content: ticketDoc("resolved", "01") },
    ];
    const result = checkDerivedReadiness({
      tickets,
      resolvedTickets: new Set(),
      satisfiedSelectors: new Set(),
      gate1Satisfied: false,
    });
    expect(result.ok).toBe(false);
    expect(result.findings.map((f: TraceabilityFinding) => f.file)).toEqual([
      "01.md",
      "02.md",
      "03.md",
      "04.md",
      "05.md",
    ]);
    expect(result.findings[0]?.message).toContain("unsatisfied blockers");
    expect(result.findings[3]?.message).toContain("all blockers are satisfied");
    expect(result.findings[4]?.message).toContain("declared Status: resolved");
  });

  test("checkDerivedReadiness does not fall back to gate1Satisfied and fails a blocked ticket whose blockers are satisfied", () => {
    const gate1True = checkDerivedReadiness({
      tickets: [
        { number: 1, path: "t-id.md", content: ticketDoc("ready-for-agent", "09") },
        { number: 2, path: "t-spec.md", content: ticketDoc("ready-for-agent", "spec/unmet") },
        { number: 3, path: "t-blocked-sat.md", content: ticketDoc("blocked", "01") },
      ],
      resolvedTickets: new Set([1]),
      satisfiedSelectors: new Set(),
      gate1Satisfied: true,
    });
    expect(gate1True.ok).toBe(false);
    expect(gate1True.findings.map((f: { file?: string }) => f.file)).toEqual([
      "t-id.md",
      "t-spec.md",
      "t-blocked-sat.md",
    ]);
  });

  test("fails closed on missing, duplicated, or malformed Status and Blocked by fields", () => {
    const tickets: ReadinessTicket[] = [
      { number: 1, path: "no-status.md", content: "**Blocked by:** None\n" },
      {
        number: 2,
        path: "dup-status.md",
        content: "**Blocked by:** None\n**Status:** blocked\n**Status:** resolved\n",
      },
      { number: 3, path: "bad-status.md", content: ticketDoc("claimed", "None") },
      { number: 4, path: "no-blocked.md", content: "**Status:** blocked\n" },
      { number: 5, path: "dup-blocked.md", content: "**Blocked by:** None\n**Blocked by:** 01\n**Status:** blocked\n" },
      { number: 6, path: "empty-blocked.md", content: ticketDoc("blocked", "   ") },
      { number: 7, path: "single-digit.md", content: ticketDoc("blocked", "1") },
      { number: 8, path: "prose-blocker.md", content: ticketDoc("blocked", "Gate 1 bootstrap §17") },
      { number: 9, path: "trailing-comma.md", content: ticketDoc("blocked", "01, ") },
      { number: 10, path: "bad-spec.md", content: ticketDoc("blocked", "spec/") },
      { number: 11, path: "extra-none.md", content: ticketDoc("blocked", "None extra") },
      { number: 12, path: "prefixed-id.md", content: ticketDoc("blocked", "a01") },
      { number: 13, path: "suffixed-id.md", content: ticketDoc("blocked", "01a") },
      { number: 14, path: "prefixed-spec.md", content: ticketDoc("blocked", "xspec/foo") },
      { number: 15, path: "spaced-spec.md", content: ticketDoc("blocked", "spec/foo bar") },
      { number: 16, path: "prefix-none.md", content: ticketDoc("blocked", "not none") },
    ];
    const result = checkDerivedReadiness({
      tickets,
      resolvedTickets: new Set(),
      satisfiedSelectors: new Set(),
      gate1Satisfied: false,
    });
    expect(result.ok).toBe(false);
    expect(result.findings.map((f: { file?: string }) => f.file)).toEqual(tickets.map((t) => t.path));
    expect(result.findings[0]?.message).toContain("(none)");
    expect(result.findings[1]?.message).toContain("blocked, resolved");
    expect(result.findings[2]?.message).toContain("claimed");
    expect(result.findings[3]?.message).toContain("expected exactly one Blocked by line");
    expect(result.findings[5]?.message).toContain("empty");
    expect(result.findings[6]?.message).toContain("invalid Blocked by token");
    expect(result.findings[10]?.message).toContain("invalid Blocked by token");
    expect(result.findings[15]?.message).toContain("invalid Blocked by token");
  });

  test("fails when ticketMap is missing a ticket, has an extra ticket, mismatches blockers, or has invalid grammar", () => {
    const tickets: ReadinessTicket[] = [
      { number: 1, path: "01.md", content: ticketDoc("blocked", "02") },
      { number: 2, path: "02.md", content: ticketDoc("ready-for-agent", "None") },
      { number: 3, path: "03.md", content: ticketDoc("blocked", "01, 02") },
      { number: 4, path: "04.md", content: ticketDoc("blocked", "01") },
      { number: 5, path: "05.md", content: "**Status:** blocked\n" },
      { number: 6, path: "06.md", content: ticketDoc("blocked", "01") },
    ];
    const result = checkDerivedReadiness({
      tickets,
      resolvedTickets: new Set(),
      satisfiedSelectors: new Set(),
      gate1Satisfied: false,
      ticketMap: new Map([
        [1, "03"],
        [3, "01"],
        [4, "invalid prose"],
        [5, "None"],
        [6, "01, 02"],
        [99, "None"],
      ]),
    });
    expect(result.ok).toBe(false);
    expect(result.findings.map((f: { message: string }) => f.message)).toEqual([
      expect.stringContaining("disagree"),
      expect.stringContaining("missing from ticketMap"),
      expect.stringContaining("disagree"),
      expect.stringContaining("ticketMap entry invalid"),
      expect.stringContaining("expected exactly one Blocked by line"),
      expect.stringContaining("disagree"),
      expect.stringContaining("missing ticket 99"),
    ]);
  });

  test("rejects Status: open as an unknown status while enforcing Blocked by grammar and ticketMap", () => {
    const openTickets: ReadinessTicket[] = [
      { number: 1, path: "01-open-none.md", content: ticketDoc("open", "none") },
      { number: 2, path: "02-open-blocked.md", content: ticketDoc("open", "01") },
    ];
    const result = checkDerivedReadiness({
      tickets: openTickets,
      resolvedTickets: new Set([1]),
      satisfiedSelectors: new Set(),
      gate1Satisfied: true,
    });
    expect(result.ok).toBe(false);
    expect(result.findings.map((f: TraceabilityFinding) => f.file)).toEqual(["01-open-none.md", "02-open-blocked.md"]);
    expect(result.findings[0]?.message).toContain("invalid or missing Status (open)");

    const missingBlocked = checkDerivedReadiness({
      tickets: [{ number: 1, path: "open-no-blocked.md", content: "**Status:** blocked\n" }],
      resolvedTickets: new Set(),
      satisfiedSelectors: new Set(),
      gate1Satisfied: true,
    });
    expect(missingBlocked.ok).toBe(false);
    expect(missingBlocked.findings[0]?.message).toContain("expected exactly one Blocked by line");

    expect(onlyStatusLineChanged("-**Status:** blocked\n+**Status:** resolved\n")).toBe(true);
    expect(onlyStatusLineChanged("-Status: blocked\n+Status: resolved\n")).toBe(true);
  });
});

describe("checkRequirementOwnership", () => {
  test("passes valid disposition and requirement tables while ignoring unrelated tables and fenced code blocks", () => {
    const spec = [
      "# Spec",
      "",
      "| Gate | Local | CI |",
      "| --- | --- | --- |",
      "| G1 | none | TBD |",
      "",
      "| Ticket | Milestone | Title | Blocked by |",
      "| --- | --- | --- | --- |",
      "| TBD | M2 | Draft row in non-requirement table | none |",
      "",
      "| Requirement | Status |",
      "| --- | --- |",
      "| Unrelated | none |",
      "",
      "| Requirement | Owner |",
      "| --- | --- |",
      "| Active row before fence | ticket 05 |",
      "````markdown",
      "```",
      "```` not a closing fence",
      "| Requirement | Owner |",
      "| --- | --- |",
      "| FakeAfterNonClose | unowned |",
      "code ending with ````",
      "| Requirement | Owner |",
      "| --- | --- |",
      "| FakeAfterEndBackticks | unowned |",
      "~~~~",
      "| Requirement | Owner |",
      "| --- | --- |",
      "| FakeAfterTilde | unowned |",
      "| Fake2 | ticket 99 |",
      "````  ",
      "| Pipe prose after fence without separator | unowned |",
      "",
      "| Requirement | Owner |",
      "| --- | --- |",
      "| Active row before blank | ticket 05 |",
      "",
      "| Pipe prose after blank without separator | unowned |",
      "",
      "| Requirement | Owner |",
      "| Not a separator | ticket 05 |",
      "| Still not a table | unowned |",
      "",
      "  ~~~md",
      "| Former row | Disposition |",
      "| --- | --- |",
      "| Fake3 | TBD |",
      "  ~~~  ",
      "",
      "| Gate | IgnoredAfterTildeFence |",
      "| --- | --- |",
      "| G3 | unowned |",
      "",
      "  | Former row | Disposition |  ",
      "  | --- | --- |  ",
      "  | GC03 | Moved to ticket  05 |  ",
      "| Escaped \\| pipe | none of these moved; owned by ticket 05, fallback: none |",
      "| GC07 | Moved to `spec/superman-v0-docs` |",
      "| GC09 | Tickets 05, 06 and 13–15, plus tickets 05/06 and 13-14 and tickets 05-05 |",
      "| Done 1 | Done: `ea544b0` |",
      "",
      "| Owner | Requirement |",
      "| --- | --- |",
      "  | ticket 05 | Column zero owner |  ",
      "",
      "Requirement | Owner",
      "--- | ---",
      "No outer pipes | ticket 05",
      "Docs cleanup | spec/superman-v0-docs",
      "",
      "| Requirement | Ticket |",
      "| --- | --- |",
      "| Bare ref | 06 |",
      "",
      "| Ticket | Requirement |",
      "| --- | --- |",
      "| 06 | Col zero ticket |",
      "",
      "| Trailing header with no separator | Owner |",
    ].join("\n");

    const valid = new Set([1, 5, 6, 13, 14, 15]);
    expect(checkRequirementOwnership(spec, valid)).toEqual({ ok: true, findings: [] });
  });

  test("flags unowned, TBD, none, empty/short cells, unknown ticket IDs, unknown range IDs, and inverted ranges", () => {
    const spec = [
      "| Requirement | Owner |",
      "| --- | --- |",
      "| R1 | unowned |",
      "| R1b | deferred without an owner |",
      "| R1c | spec/bad! |",
      "| R2 | TBD |",
      "| R3 | None |",
      "| R4 |   |",
      "| R5 | - |",
      "| R6 | ticket 12 |",
      "| R7 | tickets 05 , 99 |",
      "| R8 | tickets 06 – 08 |",
      "| R9 | tickets 08-06 |",
      "| R10 | — |",
      "| R11 | n/a |",
      "| R12 | currently unowned |",
      "| R13 |",
      "| R14 | tickets 05/99 |",
      "| R15 | tickets 08-12 |",
      "| R16 | ticket  99 |",
      "| R17 | tickets 05  and  99 |",
      "  | R18 | unowned |  ",
      "",
      "| Requirement | Ticket |",
      "| --- | --- |",
      "| R19 | 88 |",
      "",
      "Requirement | Owner",
      "--- | ---",
      "Bare table row | unowned",
      "",
      "````md",
      "```",
      "~~~~",
      "code ending with ````",
      "| Requirement | Owner |",
      "| --- | --- |",
      "| Inside | unowned |",
      "````  ",
      "| Requirement | Owner |",
      "| --- | --- |",
      "| After backtick | unowned |",
      "~~~",
      "| Inside tilde | unowned |",
      "~~~",
      "| Requirement | Owner |",
      "| --- | --- |",
      "| After tilde | unowned |",
      "",
      "| Owner | Requirement |",
      "| --- | --- |",
      "| unowned | Col zero failure |",
      "",
      "| Ticket | Requirement |",
      "| --- | --- |",
      "| 88 | Col zero unknown ticket |",
    ].join("\n");

    const valid = new Set([1, 2, 3, 4, 5, 6, 8, 9, 10, 11]);
    const result = checkRequirementOwnership(spec, valid);
    expect(result.ok).toBe(false);
    expect(result.findings.map((f: { line?: number }) => f.line)).toEqual([
      3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 26, 30, 42, 48, 52, 56,
    ]);
    expect(result.findings[0]?.message).toContain("unowned");
    expect(result.findings[1]?.message).toContain("deferred without an owner");
    expect(result.findings[2]?.message).toContain("spec/bad!");
    expect(result.findings[7]?.message).toContain("unknown ticket ID 12");
    expect(result.findings[8]?.message).toContain("unknown ticket ID 99");
    expect(result.findings[9]?.message).toContain("unknown ticket ID 7");
    expect(result.findings[10]?.message).toContain("invalid ticket range 8-6");
    expect(result.findings[14]?.message).toContain("(empty)");
    expect(result.findings[16]?.message).toContain("unknown ticket ID 12");
    expect(result.findings[18]?.message).toContain("unknown ticket ID 99");
    expect(result.findings[20]?.message).toContain("unknown ticket ID 88");
  });
});

describe("checkMarkdownCitations", () => {
  test("passes valid relative links, GitHub heading anchors, duplicate headings, directory links, external URLs, and valid path:line citations", () => {
    const files = new Map<string, string>([
      [
        ".scratch/demo/spec.md",
        [
          "# Spec Title",
          "",
          "##   Current state  ",
          "Normative text on line 4.",
          "#### 5.2 CLI commands",
          "## 2026-11-04 — Step 3 `tsrs` & §5.3",
          "## **Bold**, ~~strike~~, snake_case, and [link](other.md)",
          "## Notes",
          "First notes.",
          "## Notes",
          "Second notes.",
          "## Notes",
          "| Col A | Col B |",
          "| --- | --- |",
          "| - | - |",
          "| --- | real text |",
          "| foo--- | bar--- |",
          "| ---foo | ---bar |",
          "Text # Not a heading",
        ].join("\n"),
      ],
      [".scratch/demo/other.md", "# Other\nBody line.\n"],
      ["docs/adr/0017.md", "# ADR 0017\nAccepted decision.\n"],
      ["src/cli.ts", "export const v = 1;\n// [not-markdown](missing.md) and missing.md:99\n"],
      [
        ".scratch/demo/record.md",
        [
          "# Record",
          "",
          'See [spec]( spec.md ), [angle](<spec.md#current-state>), [titled](spec.md "Spec"), [dir](../../docs/adr/), ![img](missing.png).',
          "Anchors: [state](spec.md#Current-State), [cli](spec.md#52-cli-commands),",
          "[date](spec.md#2026-11-04--step-3-tsrs--53), [bold](spec.md#bold-strike-snake_case-and-link),",
          "[notes1](spec.md#notes), [notes2](spec.md#notes-1), [notes3](spec.md#notes-2), [self](#record).",
          "External: [web](HTTPS://example.com?f=ghost.md:1), [http](http://example.com?f=ghost.md:1), [mail](mailto:a@b.com:25), [file](file:///tmp/x.ts?f=ghost.md:1).",
          "Code span skipped: `[ghost](missing.md)` and non-citations 12:30, v1.0:20, ADR 0016:40.",
          "Inline citations: `spec.md:1`, `spec.md:15`, `spec.md:16`, `spec.md:17`, `spec.md:18`, `spec.md:19`, `docs/adr/0017.md:2`, `src/cli.ts:1`.",
          "~~struck~~ and inline ~~~ or ``` text stay outside fences.",
          "````markdown bad.md:1",
          "```",
          "[fenced](missing.md) and missing.md:1",
          "````",
          "~~~",
          "[tilde](missing.md) and spec.md:2",
          "~~~",
        ].join("\n"),
      ],
    ]);

    expect(checkMarkdownCitations(files)).toEqual({ ok: true, findings: [] });
  });

  test("checkMarkdownCitations flags broken links, escaped paths, missing directories, invalid or fenced anchors, missing files, out-of-range lines, and blank or table-separator lines", () => {
    const files = new Map<string, string>([
      [
        ".scratch/demo/spec.md",
        [
          "# Spec",
          "",
          "| H1 | H2 |",
          "| --- | :---: |",
          "   ",
          "---|---",
          "```md",
          "## Fenced Heading",
          "```",
          "Text # Not a heading",
          "Real line 11",
        ].join("\n"),
      ],
      [".scratch/demo/spec.m", "decoy for angle-bracket && check\n"],
      ["src/cli.ts", "export const v = 1;\n# fake-heading\n"],
      ["README.md", "[escape exact](..)\n"],
      [
        ".scratch/demo/grilling.md",
        [
          "# Grilling",
          "1. [missing file](nope.md#ignored-anchor)",
          "2. [escape](../../../../etc/passwd)",
          "3. [missing dir](missing-dir/)",
          "4. [bad anchor](spec.md#nonexistent)",
          "5. [empty anchor](spec.md#)",
          "6. [fenced anchor](spec.md#fenced-heading)",
          "7. [bad self](#missing-self)",
          "8. Missing file citation `ghost.md:1`",
          "9. Escaping citation `../../../../etc/passwd.txt:1`",
          "10. Zero line `spec.md:0`",
          "11. Out of range `spec.md:12`",
          "12. C4 blank line `spec.md:2`",
          "13. C4 whitespace blank `spec.md:5`",
          "14. C4 pipe separator `spec.md:4`",
          "15. C4 bare separator `spec.md:6`",
          "16. Unclosed angle [bad](<spec.md)",
          "17. Mid-path http scheme [not-url](notes-http:foo.md)",
          "18. Non-heading hash [not-heading](spec.md#not-a-heading)",
          "19. Inline tilde ~~not-fence~~ followed by `spec.md:2`",
          "20. Inline triple backtick ```text``` followed by `spec.md:2`",
          "21. After URL [web](https://example.com:8080/a) `spec.md:2`",
          "22. After mailto [mail](mailto:a@b.com:25) `spec.md:2`",
          "23. Spaced missing [spaced]( nope.md )",
          "24. Angle missing [angle-missing](<nope.md>)",
          "25. Non-md anchor [ts-anchor](../../src/cli.ts#fake-heading)",
          "```",
          "ignored `spec.md:2`",
          "```",
          "26. After backtick fence `spec.md:2`",
          "~~~",
          "ignored `spec.md:2`",
          "~~~",
          "27. After tilde fence `spec.md:2`",
        ].join("\n"),
      ],
    ]);

    const result = checkMarkdownCitations(files);
    expect(result.ok).toBe(false);
    expect(result.findings.filter((f: { file?: string }) => f.file === "README.md")).toEqual([
      { file: "README.md", line: 1, message: "link escapes repository root: .." },
    ]);
    const grillingFindings = result.findings.filter((f: { file?: string }) => f.file === ".scratch/demo/grilling.md");
    expect(grillingFindings.map((f: { line?: number }) => f.line)).toEqual([
      2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 30, 34,
    ]);
    expect(grillingFindings[0]?.message).toContain("unresolved link target");
    expect(grillingFindings[1]?.message).toContain("escapes repository root");
    expect(grillingFindings[2]?.message).toContain("unresolved directory link");
    expect(grillingFindings[3]?.message).toContain("unresolved anchor");
    expect(grillingFindings[7]?.message).toContain("unresolved citation target");
    expect(grillingFindings[9]?.message).toContain("out of range");
    expect(grillingFindings[10]?.message).toContain("out of range");
    expect(grillingFindings[11]?.message).toContain("is blank");
    expect(grillingFindings[13]?.message).toContain("is a table separator");
  });
});
