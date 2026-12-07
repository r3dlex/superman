import { describe, expect, test } from "vitest";
import { validateRatchetChange } from "../src/gates/ratchetPolicy.ts";

const SHA_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function versionedBase(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    profiles: {
      corpus: {
        lane: "corpus",
        engine: "stryker",
        scope: ["src/**/*.ts"],
        semantics: { excludedMutations: ["StringLiteral"] },
        dispositions: [],
        mutationScore: 90,
        jscpdPct: 2,
        counts: { killed: 90, total: 100 },
        inputsHash: "hash-before",
        qualityInputsHash: "qhash-1",
        run: { sha: SHA_A, lane: "corpus", scope: "whole-scope" },
        ...overrides,
      },
    },
  };
}

describe("validateRatchetChange (spec and chore PR kinds)", () => {
  test("spec PRs may create, delete, or update valid JSON objects and fail closed on invalid JSON", () => {
    expect(validateRatchetChange({ beforeText: undefined, afterText: '{"mutationScore":90}', prKind: "spec" })).toEqual(
      {
        ok: true,
        errors: [],
      },
    );
    expect(validateRatchetChange({ beforeText: '{"mutationScore":90}', afterText: undefined, prKind: "spec" })).toEqual(
      {
        ok: true,
        errors: [],
      },
    );
    expect(
      validateRatchetChange({ beforeText: '{"mutationScore":90}', afterText: '{"mutationScore":80}', prKind: "spec" }),
    ).toEqual({
      ok: true,
      errors: [],
    });
    for (const bad of ["{broken", "[]", "null", "42"]) {
      const res = validateRatchetChange({ beforeText: undefined, afterText: bad, prKind: "spec" });
      expect(res.ok, bad).toBe(false);
      expect(res.errors[0]).toMatch(/valid JSON object/u);
    }
  });

  test("chore PRs are always refused", () => {
    const res = validateRatchetChange({ beforeText: "{}", afterText: "{}", prKind: "chore" });
    expect(res.ok).toBe(false);
    expect(res.errors[0]).toMatch(/Chore PRs may not modify/u);
  });
});

describe("validateRatchetChange (ticket PRs — creation, deletion, JSON, schema switch)", () => {
  test("refuses creating, deleting, invalid/non-object JSON, and schema switching", () => {
    const created = validateRatchetChange({ beforeText: undefined, afterText: "{}", prKind: "ticket" });
    expect(created.ok).toBe(false);
    expect(created.errors[0]).toMatch(/Creating or deleting/u);
    const deleted = validateRatchetChange({ beforeText: "{}", afterText: undefined, prKind: "ticket" });
    expect(deleted.ok).toBe(false);
    expect(deleted.errors[0]).toMatch(/Creating or deleting/u);
    expect(validateRatchetChange({ beforeText: "{bad", afterText: "{}", prKind: "ticket" }).ok).toBe(false);
    expect(validateRatchetChange({ beforeText: "{}", afterText: "{bad", prKind: "ticket" }).ok).toBe(false);
    expect(validateRatchetChange({ beforeText: "[]", afterText: "{}", prKind: "ticket" }).ok).toBe(false);
    expect(validateRatchetChange({ beforeText: "{}", afterText: "null", prKind: "ticket" }).ok).toBe(false);

    const legacy = JSON.stringify({ mutationScore: 90, jscpdPct: 0 });
    const versioned = JSON.stringify(versionedBase());
    const toVersioned = validateRatchetChange({ beforeText: legacy, afterText: versioned, prKind: "ticket" });
    expect(toVersioned.ok).toBe(false);
    expect(toVersioned.errors[0]).toMatch(/schema/u);
    const toLegacy = validateRatchetChange({ beforeText: versioned, afterText: legacy, prKind: "ticket" });
    expect(toLegacy.ok).toBe(false);
    expect(toLegacy.errors[0]).toMatch(/schema/u);
    // Partial versioned shapes (only version or only profiles) still count as versioned.
    const onlyVersion = validateRatchetChange({ beforeText: legacy, afterText: '{"version":1}', prKind: "ticket" });
    expect(onlyVersion.ok).toBe(false);
    expect(onlyVersion.errors[0]).toMatch(/schema/u);
    const onlyProfiles = validateRatchetChange({ beforeText: legacy, afterText: '{"profiles":{}}', prKind: "ticket" });
    expect(onlyProfiles.ok).toBe(false);
    expect(onlyProfiles.errors[0]).toMatch(/schema/u);
  });
});

describe("validateRatchetChange (ticket PRs — legacy scalar shape)", () => {
  const base = JSON.stringify({
    mutationScore: 90,
    jscpdPct: 2,
    qualityInputsHash: "abc",
    decision: "gate1#64",
    extra: 1,
  });

  test("allows unchanged or strictly tightened metrics", () => {
    expect(validateRatchetChange({ beforeText: base, afterText: base, prKind: "ticket" })).toEqual({
      ok: true,
      errors: [],
    });
    const tightened = JSON.stringify({
      mutationScore: 95.5,
      jscpdPct: 0,
      qualityInputsHash: "abc",
      decision: "gate1#64",
      extra: 1,
    });
    expect(validateRatchetChange({ beforeText: base, afterText: tightened, prKind: "ticket" })).toEqual({
      ok: true,
      errors: [],
    });
    // Prefix-matched mutationScore* keys allow tightening and refuse lowering.
    const prefixedBefore = JSON.stringify({ mutationScoreBroad: 80, jscpdPct: 1 });
    expect(
      validateRatchetChange({
        beforeText: prefixedBefore,
        afterText: JSON.stringify({ mutationScoreBroad: 85, jscpdPct: 1 }),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });
    expect(
      validateRatchetChange({
        beforeText: prefixedBefore,
        afterText: JSON.stringify({ mutationScoreBroad: 75, jscpdPct: 1 }),
        prKind: "ticket",
      }).ok,
    ).toBe(false);
  });

  test("refuses regressions, added/removed keys, metadata changes, and invalid metric values", () => {
    const bad = JSON.stringify({
      mutationScore: 89.9,
      jscpdPct: 2.1,
      qualityInputsHash: "def",
      decision: "gate1#65",
      extra: 2,
      added: 1,
    });
    const res = validateRatchetChange({ beforeText: base, afterText: bad, prKind: "ticket" });
    expect(res.ok).toBe(false);
    expect(res.errors.join("\n")).toMatch(/mutationScore lowered/u);
    expect(res.errors.join("\n")).toMatch(/jscpdPct raised/u);
    expect(res.errors.join("\n")).toMatch(/^Ratchet key "qualityInputsHash" changed/mu);
    expect(res.errors.join("\n")).toMatch(/^Ratchet key "decision" changed/mu);
    expect(res.errors.join("\n")).toMatch(/^Unknown ratchet key "extra" changed/mu);
    expect(res.errors.join("\n")).toMatch(/added or removed/u);

    // Removed key
    const removed = JSON.stringify({ mutationScore: 90, jscpdPct: 2, qualityInputsHash: "abc", decision: "gate1#64" });
    expect(validateRatchetChange({ beforeText: base, afterText: removed, prKind: "ticket" }).ok).toBe(false);

    // Non-numeric / out-of-range metrics on either side
    for (const [b, a] of [
      [
        { mutationScore: "90", jscpdPct: 0 },
        { mutationScore: "90", jscpdPct: 0 },
      ],
      [
        { mutationScore: 90, jscpdPct: "0" },
        { mutationScore: 90, jscpdPct: "0" },
      ],
      [
        { mutationScore: -1, jscpdPct: 0 },
        { mutationScore: 0, jscpdPct: 0 },
      ],
      [
        { mutationScore: 90, jscpdPct: 0 },
        { mutationScore: 101, jscpdPct: 0 },
      ],
      [
        { mutationScore: 90, jscpdPct: 105 },
        { mutationScore: 90, jscpdPct: 0 },
      ],
      [
        { mutationScore: 90, jscpdPct: 1 },
        { mutationScore: 90, jscpdPct: -0.1 },
      ],
    ]) {
      const check = validateRatchetChange({
        beforeText: JSON.stringify(b),
        afterText: JSON.stringify(a),
        prKind: "ticket",
      });
      expect(check.ok, JSON.stringify([b, a])).toBe(false);
    }
  });
});

describe("validateRatchetChange (ticket PRs — versioned per-profile shape)", () => {
  test("allows unchanged or atomically tightened comparable profiles", () => {
    const before = versionedBase();
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(before),
        afterText: JSON.stringify(before),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });

    // Atomic mutation + jscpd tightening with matching counts, inputsHash, and corpus run provenance.
    const tightened = versionedBase({
      mutationScore: 95,
      jscpdPct: 1,
      counts: { killed: 95, total: 100 },
      inputsHash: "hash-after",
      run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
    });
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(before),
        afterText: JSON.stringify(tightened),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });

    // Atomic jscpd-only tightening (mutationScore & counts unchanged).
    const jscpdOnly = versionedBase({
      jscpdPct: 0.5,
      inputsHash: "hash-jscpd",
      run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
    });
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(before),
        afterText: JSON.stringify(jscpdOnly),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });

    // A PR-lane profile may tighten with pr/changed-hunks run provenance.
    const prBase = {
      version: 1,
      profiles: {
        pr: {
          lane: "pr",
          engine: "stryker",
          mutationScore: 90,
          counts: { killed: 9, total: 10 },
          inputsHash: "h1",
          run: { sha: SHA_A, lane: "pr", scope: "changed-hunks" },
        },
      },
    };
    const prTight = {
      version: 1,
      profiles: {
        pr: {
          lane: "pr",
          engine: "stryker",
          mutationScore: 100,
          counts: { killed: 10, total: 10 },
          inputsHash: "h2",
          run: { sha: SHA_B, lane: "pr", scope: "changed-hunks" },
        },
      },
    };
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(prBase),
        afterText: JSON.stringify(prTight),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });
  });

  test("refuses version, top-level, profile add/delete, metric add/delete, scope/engine/semantics/disposition changes", () => {
    const before = versionedBase();
    const cases: Array<[string, unknown, RegExp]> = [
      ["version changed", { ...versionedBase(), version: 2 }, /version/u],
      ["version invalid", { ...versionedBase(), version: 0 }, /version/u],
      ["profiles not object", { version: 1, profiles: [] }, /profiles/u],
      ["top-level key added", { ...versionedBase(), decision: "x#1" }, /top-level key/u],
      [
        "profile added",
        { version: 1, profiles: { ...before.profiles, extra: before.profiles.corpus } },
        /profile "extra" added/u,
      ],
      ["profile deleted", { version: 1, profiles: {} }, /profile "corpus" deleted/u],
      ["profile non-object", { version: 1, profiles: { corpus: null } }, /must be an object/u],
      ["scope changed", versionedBase({ scope: ["src/a.ts"] }), /changing "scope"/u],
      ["engine changed", versionedBase({ engine: "muex" }), /changing "engine"/u],
      ["semantics changed", versionedBase({ semantics: {} }), /changing "semantics"/u],
      ["disposition added", versionedBase({ dispositions: [{ id: "m1" }] }), /disposition additions or changes/u],
      ["qualityInputsHash changed", versionedBase({ qualityInputsHash: "qhash-2" }), /qualityInputsHash/u],
      [
        "metric removed",
        (() => {
          const p = versionedBase();
          delete (p.profiles.corpus as Record<string, unknown>).jscpdPct;
          return p;
        })(),
        /metric "jscpdPct" added or removed/u,
      ],
      ["mutationScore lowered", versionedBase({ mutationScore: 89 }), /mutationScore lowered/u],
      ["jscpdPct raised", versionedBase({ jscpdPct: 3 }), /jscpdPct raised/u],
      [
        "metadata rewritten without tightening",
        versionedBase({ inputsHash: "hash-after", run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" } }),
        /only refresh atomically with a valid tightening/u,
      ],
    ];

    for (const [label, after, pattern] of cases) {
      const res = validateRatchetChange({
        beforeText: JSON.stringify(before),
        afterText: JSON.stringify(after),
        prKind: "ticket",
      });
      expect(res.ok, label).toBe(false);
      expect(res.errors.join("\n"), label).toMatch(pattern);
    }

    // Version change emits only the version error (not a duplicate top-level key error); invalid versions on both sides fail.
    const verChanged = validateRatchetChange({
      beforeText: JSON.stringify(before),
      afterText: JSON.stringify({ ...versionedBase(), version: 2 }),
      prKind: "ticket",
    });
    expect(verChanged.errors).toEqual(["Ratchet version missing, invalid, or changed: needs a spec-kind PR"]);
    for (const badVer of [0, 1.5, "1"]) {
      const badVerRes = validateRatchetChange({
        beforeText: JSON.stringify({ ...versionedBase(), version: badVer }),
        afterText: JSON.stringify({ ...versionedBase(), version: badVer }),
        prKind: "ticket",
      });
      expect(badVerRes.ok, String(badVer)).toBe(false);
      expect(badVerRes.errors[0]).toMatch(/Ratchet version/u);
    }

    // Own-property presence check catches adding "__proto__": {} at top-level or inside a profile.
    const beforeText = JSON.stringify(before);
    const protoTop = `{"__proto__":{},${beforeText.slice(1)}`;
    const protoTopRes = validateRatchetChange({ beforeText, afterText: protoTop, prKind: "ticket" });
    expect(protoTopRes.ok).toBe(false);
    expect(protoTopRes.errors[0]).toMatch(/top-level key "__proto__"/u);

    const protoProfile = beforeText.replace('"lane":"corpus"', '"__proto__":{},"lane":"corpus"');
    const protoProfileRes = validateRatchetChange({ beforeText, afterText: protoProfile, prKind: "ticket" });
    expect(protoProfileRes.ok).toBe(false);
    expect(protoProfileRes.errors[0]).toMatch(/changing "__proto__"/u);
  });

  test("refuses broad/corpus tightening from narrowed PR provenance or incomplete atomic refresh", () => {
    const before = versionedBase();
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      [
        "pr lane on corpus profile",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: "hash-after",
          run: { sha: SHA_B, lane: "pr", scope: "whole-scope" },
        },
        /provenance/u,
      ],
      [
        "changed-hunks scope on corpus profile",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: "hash-after",
          run: { sha: SHA_B, lane: "corpus", scope: "changed-hunks" },
        },
        /provenance/u,
      ],
      [
        "unchanged inputsHash",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: "hash-before",
          run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
        },
        /inputsHash/u,
      ],
      [
        "missing inputsHash",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: "",
          run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
        },
        /inputsHash/u,
      ],
      [
        "unchanged run.sha",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: "hash-after",
          run: { sha: SHA_A, lane: "corpus", scope: "whole-scope" },
        },
        /run\.sha/u,
      ],
      [
        "invalid run.sha",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: "hash-after",
          run: { sha: "not-a-sha", lane: "corpus", scope: "whole-scope" },
        },
        /run\.sha/u,
      ],
      [
        "missing run provenance",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: "hash-after",
          run: undefined,
        },
        /run provenance/u,
      ],
      [
        "mismatched counts vs score",
        {
          mutationScore: 95,
          counts: { killed: 90, total: 100 },
          inputsHash: "hash-after",
          run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
        },
        /counts/u,
      ],
      [
        "invalid counts (killed > total)",
        {
          mutationScore: 95,
          counts: { killed: 101, total: 100 },
          inputsHash: "hash-after",
          run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
        },
        /valid integer killed\/total/u,
      ],
      [
        "invalid counts (total <= 0)",
        {
          mutationScore: 95,
          counts: { killed: 0, total: 0 },
          inputsHash: "hash-after",
          run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
        },
        /valid integer killed\/total/u,
      ],
      [
        "micro-bump without refreshing counts",
        {
          mutationScore: 90.005,
          counts: { killed: 90, total: 100 },
          inputsHash: "hash-after",
          run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
        },
        /counts/u,
      ],
    ];

    for (const [label, patch, pattern] of cases) {
      const res = validateRatchetChange({
        beforeText: JSON.stringify(before),
        afterText: JSON.stringify(versionedBase(patch)),
        prKind: "ticket",
      });
      expect(res.ok, label).toBe(false);
      expect(res.errors.join("\n"), label).toMatch(pattern);
    }

    // Named "broad" profile without explicit lane field still refuses narrowed PR provenance.
    const broadBase = {
      version: 1,
      profiles: {
        broad: {
          engine: "stryker",
          mutationScore: 80,
          counts: { killed: 80, total: 100 },
          inputsHash: "h1",
          run: { sha: SHA_A, lane: "broad", scope: "full-inventory" },
        },
      },
    };
    const broadNarrowed = {
      version: 1,
      profiles: {
        broad: {
          engine: "stryker",
          mutationScore: 85,
          counts: { killed: 85, total: 100 },
          inputsHash: "h2",
          run: { sha: SHA_B, lane: "pull-request", scope: "changed-lines" },
        },
      },
    };
    const resBroad = validateRatchetChange({
      beforeText: JSON.stringify(broadBase),
      afterText: JSON.stringify(broadNarrowed),
      prKind: "ticket",
    });
    expect(resBroad.ok).toBe(false);
    expect(resBroad.errors.join("\n")).toMatch(/provenance/u);
  });

  test("covers versioned metric validation, counts/run boundaries, top-level keys, and lane/scope mismatches", () => {
    // Unchanged top-level extra key passes; changed or removed fails.
    const withTop = { ...versionedBase(), decision: "gate1#64" };
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(withTop),
        afterText: JSON.stringify(withTop),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(withTop),
        afterText: JSON.stringify({ ...versionedBase(), decision: "gate1#65" }),
        prKind: "ticket",
      }).ok,
    ).toBe(false);

    // Non-percentage metrics inside versioned profile fail on either side alone or both sides with the metric-range message.
    for (const [label, bScore, aScore] of [
      ["both non-numeric", "90", "90"],
      ["before non-numeric", "90", 95],
      ["after non-numeric", 90, "95"],
    ] as const) {
      const badMetric = validateRatchetChange({
        beforeText: JSON.stringify(versionedBase({ mutationScore: bScore })),
        afterText: JSON.stringify(versionedBase({ mutationScore: aScore })),
        prKind: "ticket",
      });
      expect(badMetric.ok, label).toBe(false);
      expect(badMetric.errors.join("\n"), label).toMatch(/must be a finite number between 0 and 100/u);
    }

    // Missing counts when mutationScore tightens fails; jscpd-only profile without mutationScore passes with or without counts.
    const noCountsBase = versionedBase();
    delete (noCountsBase.profiles.corpus as Record<string, unknown>).counts;
    const noCountsTight = versionedBase({
      mutationScore: 95,
      inputsHash: "h2",
      run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
    });
    delete (noCountsTight.profiles.corpus as Record<string, unknown>).counts;
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(noCountsBase),
        afterText: JSON.stringify(noCountsTight),
        prKind: "ticket",
      }).errors.join("\n"),
    ).toMatch(/requires measured counts/u);

    const jscpdOnlyNoCounts = {
      version: 1,
      profiles: {
        dup: { jscpdPct: 2, inputsHash: "h1", run: { sha: SHA_A, lane: "corpus", scope: "whole-scope" } },
      },
    };
    const jscpdOnlyTight = {
      version: 1,
      profiles: {
        dup: { jscpdPct: 1, inputsHash: "h2", run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" } },
      },
    };
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(jscpdOnlyNoCounts),
        afterText: JSON.stringify(jscpdOnlyTight),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });

    const jscpdOnlyWithCounts = {
      version: 1,
      profiles: {
        dup: {
          jscpdPct: 1,
          counts: { killed: 5, total: 10 },
          inputsHash: "h2",
          run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
        },
      },
    };
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(jscpdOnlyNoCounts),
        afterText: JSON.stringify(jscpdOnlyWithCounts),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });

    // Empty run.lane / run.scope, scope mismatch, lane mismatch, non-integer counts, killed < 0, tolerance boundary.
    const before = versionedBase();
    for (const [label, patch, pattern] of [
      [
        "empty run.lane",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: "h2",
          run: { sha: SHA_B, lane: "  ", scope: "whole-scope" },
        },
        /run\.lane/u,
      ],
      [
        "empty run.scope",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: "h2",
          run: { sha: SHA_B, lane: "corpus", scope: "   " },
        },
        /run\.scope/u,
      ],
      [
        "non-string run.sha",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: "h2",
          run: { sha: [SHA_B], lane: "corpus", scope: "whole-scope" },
        },
        /run\.sha/u,
      ],
      [
        "sha too short (single hex char)",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: "h2",
          run: { sha: "a", lane: "corpus", scope: "whole-scope" },
        },
        /run\.sha/u,
      ],
      [
        "sha with leading prefix garbage",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: "h2",
          run: { sha: `x${SHA_B}`, lane: "corpus", scope: "whole-scope" },
        },
        /run\.sha/u,
      ],
      [
        "sha with trailing suffix garbage",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: "h2",
          run: { sha: `${SHA_B}x`, lane: "corpus", scope: "whole-scope" },
        },
        /run\.sha/u,
      ],
      [
        "non-string run.lane",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: "h2",
          run: { sha: SHA_B, lane: 123, scope: "whole-scope" },
        },
        /run\.lane/u,
      ],
      [
        "non-string run.scope",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: "h2",
          run: { sha: SHA_B, lane: "corpus", scope: 123 },
        },
        /run\.scope/u,
      ],
      [
        "non-string inputsHash",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: 123,
          run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
        },
        /inputsHash/u,
      ],
      [
        "whitespace inputsHash",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: "   ",
          run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
        },
        /inputsHash/u,
      ],
      [
        "scope mismatch on corpus lane",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100 },
          inputsHash: "h2",
          run: { sha: SHA_B, lane: "corpus", scope: "subset" },
        },
        /provenance/u,
      ],
      [
        "non-integer killed counts",
        {
          mutationScore: 95,
          counts: { killed: 95.5, total: 100 },
          inputsHash: "h2",
          run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
        },
        /valid integer killed\/total/u,
      ],
      [
        "non-integer total counts",
        {
          mutationScore: 95,
          counts: { killed: 95, total: 100.5 },
          inputsHash: "h2",
          run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
        },
        /valid integer killed\/total/u,
      ],
      [
        "negative killed counts",
        {
          mutationScore: 95,
          counts: { killed: -1, total: 100 },
          inputsHash: "h2",
          run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
        },
        /valid integer killed\/total/u,
      ],
      [
        "tolerance exceeded (95.02 vs 95/100)",
        {
          mutationScore: 95.02,
          counts: { killed: 95, total: 100 },
          inputsHash: "h2",
          run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
        },
        /do not match/u,
      ],
    ] as const) {
      const res = validateRatchetChange({
        beforeText: JSON.stringify(before),
        afterText: JSON.stringify(versionedBase(patch)),
        prKind: "ticket",
      });
      expect(res.ok, label).toBe(false);
      expect(res.errors.join("\n"), label).toMatch(pattern);
    }

    // Score within 0.01 tolerance (95.01 for 95/100) and exact tolerance boundary (0 + 0.01 + 1e-9 for 0/100) pass.
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(before),
        afterText: JSON.stringify(
          versionedBase({
            mutationScore: 95.01,
            counts: { killed: 95, total: 100 },
            inputsHash: "h2",
            run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
          }),
        ),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });

    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(versionedBase({ mutationScore: 0, counts: { killed: 0, total: 50 } })),
        afterText: JSON.stringify(
          versionedBase({
            mutationScore: 0.01 + 1e-9,
            counts: { killed: 0, total: 100 },
            inputsHash: "h2",
            run: { sha: SHA_B, lane: "corpus", scope: "whole-scope" },
          }),
        ),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });

    // Isolates isBroadOrCorpus (lane vs name, case-insensitive), isNarrowed (lane vs scope), laneMismatch, and absent before.run.
    const provenanceRejects: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      [
        "explicit BROAD lane on non-broad profile name rejects narrowed scope without before.run",
        { nightly: { lane: "BROAD", mutationScore: 80, inputsHash: "h1" } },
        {
          nightly: {
            lane: "BROAD",
            mutationScore: 85,
            counts: { killed: 85, total: 100 },
            inputsHash: "h2",
            run: { sha: SHA_B, lane: "BROAD", scope: "CHANGED-HUNKS" },
          },
        },
      ],
      [
        "explicit CORPUS lane on non-corpus profile name rejects narrowed scope without before.run",
        { nightly: { lane: "CORPUS", mutationScore: 80, inputsHash: "h1" } },
        {
          nightly: {
            lane: "CORPUS",
            mutationScore: 85,
            counts: { killed: 85, total: 100 },
            inputsHash: "h2",
            run: { sha: SHA_B, lane: "CORPUS", scope: "changed-hunks" },
          },
        },
      ],
      [
        "mixed-case Broad profile name without lane field rejects narrowed pr lane",
        { "My-Broad-Suite": { mutationScore: 80, inputsHash: "h1" } },
        {
          "My-Broad-Suite": {
            mutationScore: 85,
            counts: { killed: 85, total: 100 },
            inputsHash: "h2",
            run: { sha: SHA_B, lane: "pr", scope: "whole-scope" },
          },
        },
      ],
      [
        "mixed-case Corpus profile name without lane field rejects narrowed pr lane",
        { "My-Corpus-Suite": { mutationScore: 80, inputsHash: "h1" } },
        {
          "My-Corpus-Suite": {
            mutationScore: 85,
            counts: { killed: 85, total: 100 },
            inputsHash: "h2",
            run: { sha: SHA_B, lane: "pr", scope: "whole-scope" },
          },
        },
      ],
      [
        "laneMismatch alone rejects different non-narrowed run lane on custom profile",
        {
          custom: {
            lane: "nightly",
            mutationScore: 80,
            inputsHash: "h1",
            run: { sha: SHA_A, lane: "nightly", scope: "whole-scope" },
          },
        },
        {
          custom: {
            lane: "nightly",
            mutationScore: 85,
            counts: { killed: 85, total: 100 },
            inputsHash: "h2",
            run: { sha: SHA_B, lane: "other", scope: "whole-scope" },
          },
        },
      ],
    ];
    for (const [label, bProfiles, aProfiles] of provenanceRejects) {
      const res = validateRatchetChange({
        beforeText: JSON.stringify({ version: 1, profiles: bProfiles }),
        afterText: JSON.stringify({ version: 1, profiles: aProfiles }),
        prKind: "ticket",
      });
      expect(res.ok, label).toBe(false);
      expect(res.errors.join("\n"), label).toMatch(/provenance/u);
    }

    // Valid tightening when before.run is absent or omits scope, and case-insensitive lane match passes.
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify({
          version: 1,
          profiles: { custom: { lane: "nightly", mutationScore: 80, inputsHash: "h1" } },
        }),
        afterText: JSON.stringify({
          version: 1,
          profiles: {
            custom: {
              lane: "nightly",
              mutationScore: 85,
              counts: { killed: 85, total: 100 },
              inputsHash: "h2",
              run: { sha: SHA_B, lane: "NIGHTLY", scope: "whole-scope" },
            },
          },
        }),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });

    expect(
      validateRatchetChange({
        beforeText: JSON.stringify({
          version: 1,
          profiles: { custom: { mutationScore: 80, inputsHash: "h1", run: { sha: SHA_A } } },
        }),
        afterText: JSON.stringify({
          version: 1,
          profiles: {
            custom: {
              mutationScore: 85,
              counts: { killed: 85, total: 100 },
              inputsHash: "h2",
              run: { sha: SHA_B, lane: "nightly", scope: "whole-scope" },
            },
          },
        }),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });
  });
});
