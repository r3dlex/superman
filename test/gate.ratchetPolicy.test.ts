import { describe, expect, test } from "vitest";
import { computeSourceDigest } from "../src/gates/qualityRecord.ts";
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
  test("validateRatchetChange refuses ticket creation, deletion, invalid or non-object JSON, and full schema switching", () => {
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
  });

  test("validateRatchetChange classifies partial version-only or profiles-only objects as versioned and refuses switching", () => {
    const legacy = JSON.stringify({ mutationScore: 90, jscpdPct: 0 });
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

  test("validateRatchetChange allows unchanged or tightened legacy scalar metrics", () => {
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
  });

  test("validateRatchetChange allows tightening and refuses lowering prefixed mutationScore* keys", () => {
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

  test("validateRatchetChange refuses regressions, added keys, and metadata changes on legacy scalar ratchets", () => {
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
  });

  test("validateRatchetChange refuses removed keys and non-numeric or out-of-range metric values on either side", () => {
    const removed = JSON.stringify({ mutationScore: 90, jscpdPct: 2, qualityInputsHash: "abc", decision: "gate1#64" });
    expect(validateRatchetChange({ beforeText: base, afterText: removed, prKind: "ticket" }).ok).toBe(false);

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
  test("validateRatchetChange accepts unchanged and atomically tightened corpus profiles with matching counts and provenance", () => {
    const before = versionedBase();
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(before),
        afterText: JSON.stringify(before),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });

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
  });

  test("validateRatchetChange accepts atomic jscpd-only tightening and PR-lane tightening with changed-hunks provenance", () => {
    const before = versionedBase();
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

  test("validateRatchetChange refuses version, top-level key, profile, metric, scope, engine, semantics, disposition, and quality-inputs hash edits, regressions, and metadata refreshed without a tightening", () => {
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
  });

  test("validateRatchetChange emits only the version error on version change and rejects invalid versions on both sides", () => {
    const before = versionedBase();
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
  });

  test("validateRatchetChange rejects own-property __proto__ injection at top level or inside a profile", () => {
    const beforeText = JSON.stringify(versionedBase());
    const protoTop = `{"__proto__":{},${beforeText.slice(1)}`;
    const protoTopRes = validateRatchetChange({ beforeText, afterText: protoTop, prKind: "ticket" });
    expect(protoTopRes.ok).toBe(false);
    expect(protoTopRes.errors[0]).toMatch(/top-level key "__proto__"/u);

    const protoProfile = beforeText.replace('"lane":"corpus"', '"__proto__":{},"lane":"corpus"');
    const protoProfileRes = validateRatchetChange({ beforeText, afterText: protoProfile, prKind: "ticket" });
    expect(protoProfileRes.ok).toBe(false);
    expect(protoProfileRes.errors[0]).toMatch(/changing "__proto__"/u);
  });

  test("validateRatchetChange refuses broad or corpus tightening from narrowed PR provenance or incomplete atomic refresh", () => {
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
  });

  test("validateRatchetChange refuses narrowed PR provenance on a profile named broad even without an explicit lane field", () => {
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

  test("validateRatchetChange allows an unchanged top-level extra key and rejects a changed one", () => {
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
  });

  test("validateRatchetChange rejects non-numeric versioned metrics on either or both sides with the metric-range message", () => {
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
  });

  test("validateRatchetChange requires counts when mutationScore tightens and accepts jscpd-only tightening with or without counts", () => {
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
  });

  test("validateRatchetChange refuses a tightening whose run sha, lane, scope, inputsHash, or counts are empty, malformed, or mismatched, or whose score exceeds its counts by more than 0.01", () => {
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
  });

  test("validateRatchetChange accepts a mutationScore up to exactly 0.01 above its measured counts", () => {
    const before = versionedBase();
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
  });

  test("validateRatchetChange refuses narrowed run provenance on profiles marked broad or corpus by lane or name in any letter case, and a run lane that differs from a custom profile lane", () => {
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
  });

  test("validateRatchetChange accepts a tightening whose run lane differs from the profile lane only in case, or whose base run is absent or names only a sha", () => {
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

const DIGEST_A = "1".repeat(64);
const DIGEST_B = "2".repeat(64);

function m05Profile(profile: "bounded" | "product" | "broad", overrides: Record<string, unknown> = {}) {
  const files = (overrides.files as Record<string, string> | undefined) ?? { "src/a.ts": DIGEST_A };
  return {
    profile,
    engine: "stryker-js",
    scope: profile === "broad" ? "full-inventory" : "src/**",
    lane: profile === "broad" ? "broad" : "product",
    qualityInputsHash: DIGEST_A,
    sourceDigest: computeSourceDigest(files),
    files,
    mutationScore: 90,
    jscpdPct: 1,
    counts: {
      Killed: 9,
      Survived: 1,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      totalMutants: 10,
    },
    receiptRef: {
      receiptDigest: DIGEST_A,
      verdict: "pass",
      inputIntegrityStatus: "pass",
      gateStatus: "pass",
      reportPresent: true,
    },
    dispositions: [],
    evaluatedSha: SHA_A,
    ...overrides,
  };
}

describe("validateRatchetChange (ticket PRs — versioned quality-record profiles)", () => {
  const baseDoc = {
    version: 1,
    decision: "gate1#64",
    profiles: {
      product: m05Profile("product"),
      broad: m05Profile("broad"),
    },
  };
  const baseText = JSON.stringify(baseDoc);

  test("validateRatchetChange accepts unchanged profiles and valid mutationScore tightening with raw status sums", () => {
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(baseDoc),
        afterText: JSON.stringify(baseDoc),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });

    const tightened = {
      ...baseDoc,
      profiles: {
        ...baseDoc.profiles,
        product: m05Profile("product", {
          mutationScore: 100,
          files: { "src/a.ts": DIGEST_B, "src/b.ts": DIGEST_B },
          counts: { ...m05Profile("product").counts, Killed: 10, Survived: 0, totalMutants: 10 },
          evaluatedSha: SHA_B,
        }),
      },
    };
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(baseDoc),
        afterText: JSON.stringify(tightened),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });

    for (const countsOverride of [
      { Killed: 19, Survived: 1, NoCoverage: 0, Timeout: 0, totalMutants: 20 },
      { Killed: 19, Survived: 0, NoCoverage: 1, Timeout: 0, totalMutants: 20 },
      { Killed: 19, Survived: 0, NoCoverage: 0, Timeout: 1, totalMutants: 20 },
    ]) {
      expect(
        validateRatchetChange({
          beforeText: JSON.stringify(baseDoc),
          afterText: JSON.stringify({
            ...baseDoc,
            profiles: {
              ...baseDoc.profiles,
              product: m05Profile("product", {
                mutationScore: 95,
                counts: { ...m05Profile("product").counts, ...countsOverride },
                evaluatedSha: SHA_B,
              }),
            },
          }),
          prKind: "ticket",
        }),
      ).toEqual({ ok: true, errors: [] });
    }
  });

  test("validateRatchetChange accepts jscpd-only tightening, profiles omitting jscpdPct, and exact SCORE_TOLERANCE boundaries", () => {
    const jscpdOnly = {
      ...baseDoc,
      profiles: {
        ...baseDoc.profiles,
        product: m05Profile("product", { jscpdPct: 0, evaluatedSha: SHA_B }),
      },
    };
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(baseDoc),
        afterText: JSON.stringify(jscpdOnly),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });

    const noJscpdBefore = m05Profile("product");
    delete (noJscpdBefore as Record<string, unknown>).jscpdPct;
    const noJscpdBaseDoc = { ...baseDoc, profiles: { ...baseDoc.profiles, product: noJscpdBefore } };
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(noJscpdBaseDoc),
        afterText: JSON.stringify(noJscpdBaseDoc),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });
    const noJscpdAfter = m05Profile("product", {
      mutationScore: 100,
      counts: { ...m05Profile("product").counts, Killed: 10, Survived: 0, totalMutants: 10 },
      evaluatedSha: SHA_B,
    });
    delete (noJscpdAfter as Record<string, unknown>).jscpdPct;
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(noJscpdBaseDoc),
        afterText: JSON.stringify({
          ...noJscpdBaseDoc,
          profiles: { ...noJscpdBaseDoc.profiles, product: noJscpdAfter },
        }),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });

    const zeroBase = {
      ...baseDoc,
      profiles: {
        ...baseDoc.profiles,
        product: m05Profile("product", {
          mutationScore: 0,
          jscpdPct: 1,
          counts: { ...m05Profile("product").counts, Killed: 0, Survived: 10, totalMutants: 10 },
        }),
      },
    };
    const atTolerance = {
      ...zeroBase,
      profiles: {
        ...zeroBase.profiles,
        product: m05Profile("product", {
          mutationScore: 0.01 + 1e-9,
          jscpdPct: 0,
          counts: { ...m05Profile("product").counts, Killed: 0, Survived: 10, totalMutants: 10 },
          evaluatedSha: SHA_B,
        }),
      },
    };
    expect(
      validateRatchetChange({
        beforeText: JSON.stringify(zeroBase),
        afterText: JSON.stringify(atTolerance),
        prKind: "ticket",
      }),
    ).toEqual({ ok: true, errors: [] });
  });

  test("validateRatchetChange refuses broad edits, profile add/delete, dropped files, immutable changes, regressions, invalid counts, and bad provenance", () => {
    const cases: Array<[string, unknown, RegExp]> = [
      [
        "broad profile modified in ticket PR",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            broad: m05Profile("broad", {
              mutationScore: 100,
              counts: { ...m05Profile("broad").counts, Killed: 10, Survived: 0 },
              evaluatedSha: SHA_B,
            }),
          },
        },
        /may not modify broad profile/u,
      ],
      ["top-level decision changed", { ...baseDoc, decision: "gate1#65" }, /top-level key "decision"/u],
      [
        "profile added",
        { ...baseDoc, profiles: { ...baseDoc.profiles, bounded: m05Profile("bounded") } },
        /profile "bounded" added/u,
      ],
      ["profile deleted", { ...baseDoc, profiles: { product: baseDoc.profiles.product } }, /profile "broad" deleted/u],
      [
        "dropped bound file",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            product: m05Profile("product", {
              mutationScore: 100,
              counts: { ...m05Profile("product").counts, Killed: 10, Survived: 0 },
              files: { "src/other.ts": DIGEST_B },
              evaluatedSha: SHA_B,
            }),
          },
        },
        /may not drop bound file "src\/a\.ts"/u,
      ],
      [
        "scope changed",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            product: m05Profile("product", {
              scope: "src/only.ts",
              mutationScore: 100,
              counts: { ...m05Profile("product").counts, Killed: 10, Survived: 0 },
              evaluatedSha: SHA_B,
            }),
          },
        },
        /changing "scope"/u,
      ],
      [
        "jscpdPct removed",
        (() => {
          const p = m05Profile("product", {
            mutationScore: 100,
            counts: { ...m05Profile("product").counts, Killed: 10, Survived: 0 },
            evaluatedSha: SHA_B,
          });
          delete (p as Record<string, unknown>).jscpdPct;
          return { ...baseDoc, profiles: { ...baseDoc.profiles, product: p } };
        })(),
        /metric "jscpdPct" added or removed/u,
      ],
      [
        "mutationScore lowered",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            product: m05Profile("product", {
              mutationScore: 80,
              counts: { ...m05Profile("product").counts, Killed: 8, Survived: 2, totalMutants: 10 },
            }),
          },
        },
        /mutationScore lowered/u,
      ],
      [
        "float-only bump without ratio tightening",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            product: m05Profile("product", {
              mutationScore: 90.01,
              counts: { ...m05Profile("product").counts, Killed: 9, Survived: 1, totalMutants: 10 },
              evaluatedSha: SHA_B,
            }),
          },
        },
        /only refresh atomically with a valid tightening/u,
      ],
      [
        "mismatched sourceDigest on tightening",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            product: m05Profile("product", {
              mutationScore: 100,
              sourceDigest: DIGEST_B,
              counts: { ...m05Profile("product").counts, Killed: 10, Survived: 0, totalMutants: 10 },
              evaluatedSha: SHA_B,
            }),
          },
        },
        /sourceDigest does not match/u,
      ],
      [
        "CompileError > 0 on tightening",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            product: m05Profile("product", {
              mutationScore: 100,
              counts: { ...m05Profile("product").counts, Killed: 10, Survived: 0, CompileError: 1, totalMutants: 10 },
              evaluatedSha: SHA_B,
            }),
          },
        },
        /invalidating mutation counts/u,
      ],
      [
        "RuntimeError > 0 on tightening",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            product: m05Profile("product", {
              mutationScore: 100,
              counts: { ...m05Profile("product").counts, Killed: 10, Survived: 0, RuntimeError: 1, totalMutants: 10 },
              evaluatedSha: SHA_B,
            }),
          },
        },
        /invalidating mutation counts/u,
      ],
      [
        "Ignored > 0 on tightening",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            product: m05Profile("product", {
              mutationScore: 100,
              counts: { ...m05Profile("product").counts, Killed: 10, Survived: 0, Ignored: 1, totalMutants: 10 },
              evaluatedSha: SHA_B,
            }),
          },
        },
        /invalidating mutation counts/u,
      ],
      [
        "Pending > 0 on tightening",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            product: m05Profile("product", {
              mutationScore: 100,
              counts: { ...m05Profile("product").counts, Killed: 10, Survived: 0, Pending: 1, totalMutants: 10 },
              evaluatedSha: SHA_B,
            }),
          },
        },
        /invalidating mutation counts/u,
      ],
      [
        "totalMutants disagrees with raw sum",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            product: m05Profile("product", {
              mutationScore: 90.91,
              counts: { ...m05Profile("product").counts, Killed: 10, Survived: 0, totalMutants: 11 },
              evaluatedSha: SHA_B,
            }),
          },
        },
        /disagrees with raw sum/u,
      ],
      [
        "jscpdPct raised",
        {
          ...baseDoc,
          profiles: { ...baseDoc.profiles, product: m05Profile("product", { jscpdPct: 2 }) },
        },
        /jscpdPct raised/u,
      ],
      [
        "evidence refreshed without tightening",
        {
          ...baseDoc,
          profiles: { ...baseDoc.profiles, product: m05Profile("product", { evaluatedSha: SHA_B }) },
        },
        /only refresh atomically with a valid tightening/u,
      ],
      [
        "evaluatedSha unchanged on tightening",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            product: m05Profile("product", {
              mutationScore: 100,
              counts: { ...m05Profile("product").counts, Killed: 10, Survived: 0 },
            }),
          },
        },
        /evaluatedSha must refresh/u,
      ],
      [
        "evaluatedSha missing on tightening",
        (() => {
          const p = m05Profile("product", {
            mutationScore: 100,
            counts: { ...m05Profile("product").counts, Killed: 10, Survived: 0 },
          });
          delete (p as Record<string, unknown>).evaluatedSha;
          return { ...baseDoc, profiles: { ...baseDoc.profiles, product: p } };
        })(),
        /evaluatedSha must refresh/u,
      ],
      [
        "failed receiptRef verdict",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            product: m05Profile("product", {
              mutationScore: 100,
              counts: { ...m05Profile("product").counts, Killed: 10, Survived: 0 },
              evaluatedSha: SHA_B,
              receiptRef: { ...m05Profile("product").receiptRef, verdict: "fail" },
            }),
          },
        },
        /passing receiptRef provenance/u,
      ],
      [
        "reportPresent false",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            product: m05Profile("product", {
              mutationScore: 100,
              counts: { ...m05Profile("product").counts, Killed: 10, Survived: 0 },
              evaluatedSha: SHA_B,
              receiptRef: { ...m05Profile("product").receiptRef, reportPresent: false },
            }),
          },
        },
        /passing receiptRef provenance/u,
      ],
      [
        "inputIntegrityStatus fail",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            product: m05Profile("product", {
              mutationScore: 100,
              counts: { ...m05Profile("product").counts, Killed: 10, Survived: 0 },
              evaluatedSha: SHA_B,
              receiptRef: { ...m05Profile("product").receiptRef, inputIntegrityStatus: "fail" },
            }),
          },
        },
        /passing receiptRef provenance/u,
      ],
      [
        "gateStatus fail",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            product: m05Profile("product", {
              mutationScore: 100,
              counts: { ...m05Profile("product").counts, Killed: 10, Survived: 0 },
              evaluatedSha: SHA_B,
              receiptRef: { ...m05Profile("product").receiptRef, gateStatus: "fail" },
            }),
          },
        },
        /passing receiptRef provenance/u,
      ],
      [
        "zero totalMutants",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            product: m05Profile("product", {
              mutationScore: 100,
              counts: { ...m05Profile("product").counts, Killed: 0, Survived: 0, totalMutants: 0 },
              evaluatedSha: SHA_B,
            }),
          },
        },
        /totalMutants must be positive/u,
      ],
      [
        "mismatched counts vs mutationScore",
        {
          ...baseDoc,
          profiles: {
            ...baseDoc.profiles,
            product: m05Profile("product", {
              mutationScore: 100,
              jscpdPct: 0,
              counts: { ...m05Profile("product").counts, Killed: 9, Survived: 1, totalMutants: 10 },
              evaluatedSha: SHA_B,
            }),
          },
        },
        /do not match mutationScore/u,
      ],
    ];

    for (const [label, after, pattern] of cases) {
      const res = validateRatchetChange({ beforeText: baseText, afterText: JSON.stringify(after), prKind: "ticket" });
      expect(res.ok, label).toBe(false);
      expect(res.errors.join("\n"), label).toMatch(pattern);
    }
  });

  test("validateRatchetChange refuses malformed base or proposed quality-record docs", () => {
    const badBase = validateRatchetChange({
      beforeText: JSON.stringify({ version: 1, profiles: { product: { sourceDigest: "bad" } } }),
      afterText: baseText,
      prKind: "ticket",
    });
    expect(badBase.ok).toBe(false);
    expect(badBase.errors[0]).toMatch(/Base ratchet invalid/u);

    const badProposed = validateRatchetChange({
      beforeText: baseText,
      afterText: JSON.stringify({ version: 1, profiles: { product: { receiptRef: {} } } }),
      prKind: "ticket",
    });
    expect(badProposed.ok).toBe(false);
    expect(badProposed.errors[0]).toMatch(/Proposed ratchet invalid/u);
  });

  test("validateRatchetChange refuses a ticket PR that adds jscpdPct to a quality-record profile without running the provenance checks", () => {
    const noJscpdProd = m05Profile("product");
    delete (noJscpdProd as Record<string, unknown>).jscpdPct;
    const noJscpdDoc = { ...baseDoc, profiles: { ...baseDoc.profiles, product: noJscpdProd } };
    const addedJscpd = validateRatchetChange({
      beforeText: JSON.stringify(noJscpdDoc),
      afterText: JSON.stringify({
        ...noJscpdDoc,
        profiles: { ...noJscpdDoc.profiles, product: m05Profile("product", { jscpdPct: 0 }) },
      }),
      prKind: "ticket",
    });
    expect(addedJscpd.ok).toBe(false);
    expect(addedJscpd.errors.join("\n")).toMatch(/metric "jscpdPct" added or removed/u);
    expect(addedJscpd.errors.join("\n")).not.toMatch(/evaluatedSha/u);
  });

  test("validateRatchetChange detects versioned quality-record docs from sourceDigest or receiptRef alone and rejects mixed legacy-versioned transitions", () => {
    const sourceDigestOnly = JSON.stringify({ version: 1, profiles: { product: { sourceDigest: "bad" } } });
    const sourceOnlyRes = validateRatchetChange({
      beforeText: sourceDigestOnly,
      afterText: sourceDigestOnly,
      prKind: "ticket",
    });
    expect(sourceOnlyRes.ok).toBe(false);
    expect(sourceOnlyRes.errors[0]).toMatch(/Base ratchet invalid/u);

    const receiptRefOnly = JSON.stringify({ version: 1, profiles: { product: { receiptRef: {} } } });
    const receiptOnlyRes = validateRatchetChange({
      beforeText: receiptRefOnly,
      afterText: receiptRefOnly,
      prKind: "ticket",
    });
    expect(receiptOnlyRes.ok).toBe(false);
    expect(receiptOnlyRes.errors[0]).toMatch(/Base ratchet invalid/u);

    const legacyVersionedText = JSON.stringify(versionedBase());
    const legacyToM05 = validateRatchetChange({
      beforeText: legacyVersionedText,
      afterText: baseText,
      prKind: "ticket",
    });
    expect(legacyToM05.ok).toBe(false);
    expect(legacyToM05.errors[0]).toMatch(/Base ratchet invalid/u);

    const m05ToLegacy = validateRatchetChange({
      beforeText: baseText,
      afterText: legacyVersionedText,
      prKind: "ticket",
    });
    expect(m05ToLegacy.ok).toBe(false);
    expect(m05ToLegacy.errors[0]).toMatch(/Proposed ratchet invalid/u);
  });

  test("validateRatchetChange rejects zero base totalMutants and catches rounded-float regressions via integer cross-multiplication", () => {
    const zeroBaseTotal = {
      ...baseDoc,
      profiles: {
        ...baseDoc.profiles,
        product: m05Profile("product", {
          mutationScore: 0,
          counts: { ...m05Profile("product").counts, Killed: 0, Survived: 0, totalMutants: 0 },
        }),
      },
    };
    const zeroBaseRes = validateRatchetChange({
      beforeText: JSON.stringify(zeroBaseTotal),
      afterText: baseText,
      prKind: "ticket",
    });
    expect(zeroBaseRes.ok).toBe(false);
    expect(zeroBaseRes.errors.join("\n")).toMatch(/base counts\.totalMutants must be positive/u);

    const highBase = {
      ...baseDoc,
      profiles: {
        ...baseDoc.profiles,
        product: m05Profile("product", {
          mutationScore: 99.9,
          counts: { ...m05Profile("product").counts, Killed: 999, Survived: 1, totalMutants: 1000 },
        }),
      },
    };
    const roundedDrop = {
      ...baseDoc,
      profiles: {
        ...baseDoc.profiles,
        product: m05Profile("product", {
          mutationScore: 99.9,
          jscpdPct: 0,
          counts: { ...m05Profile("product").counts, Killed: 9989, Survived: 11, totalMutants: 10000 },
          evaluatedSha: SHA_B,
        }),
      },
    };
    const dropRes = validateRatchetChange({
      beforeText: JSON.stringify(highBase),
      afterText: JSON.stringify(roundedDrop),
      prKind: "ticket",
    });
    expect(dropRes.ok).toBe(false);
    expect(dropRes.errors.join("\n")).toMatch(/mutationScore lowered 999\/1000 -> 9989\/10000/u);
  });

  test("validateRatchetChange requires valid schema, matching sourceDigest, and a top-level or per-profile decision citation for spec PRs editing versioned quality-record profiles", () => {
    const withTopDecision = {
      version: 1,
      decision: "gate1#64",
      profiles: { product: m05Profile("product"), broad: m05Profile("broad") },
    };
    expect(
      validateRatchetChange({
        beforeText: undefined,
        afterText: JSON.stringify(withTopDecision),
        prKind: "spec",
      }),
    ).toEqual({ ok: true, errors: [] });

    const withPerProfileDecisions = {
      version: 1,
      profiles: {
        product: m05Profile("product", { decision: "gate1#64" }),
        broad: m05Profile("broad", { decision: "gate1#65" }),
      },
    };
    expect(
      validateRatchetChange({
        beforeText: undefined,
        afterText: JSON.stringify(withPerProfileDecisions),
        prKind: "spec",
      }),
    ).toEqual({ ok: true, errors: [] });

    const missingDecision = {
      version: 1,
      profiles: {
        product: m05Profile("product", { decision: "gate1#64" }),
        broad: m05Profile("broad"),
      },
    };
    const missingRes = validateRatchetChange({
      beforeText: undefined,
      afterText: JSON.stringify(missingDecision),
      prKind: "spec",
    });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.errors).toEqual(['Profile "broad": spec-kind ratchet update requires a decision citation']);

    const badSourceDigest = {
      version: 1,
      decision: "gate1#64",
      profiles: { product: m05Profile("product", { sourceDigest: DIGEST_B }) },
    };
    const badDigestRes = validateRatchetChange({
      beforeText: undefined,
      afterText: JSON.stringify(badSourceDigest),
      prKind: "spec",
    });
    expect(badDigestRes.ok).toBe(false);
    expect(badDigestRes.errors).toEqual([
      'Profile "product": sourceDigest does not match canonical sorted file hashes',
    ]);

    const badSchema = {
      version: 1,
      decision: "not-a-valid-decision",
      profiles: { product: m05Profile("product") },
    };
    const badSchemaRes = validateRatchetChange({
      beforeText: undefined,
      afterText: JSON.stringify(badSchema),
      prKind: "spec",
    });
    expect(badSchemaRes.ok).toBe(false);
    expect(badSchemaRes.errors[0]).toMatch(/Proposed ratchet invalid/u);
  });

  test("ticket 153: ticket PR cannot create or delete ratchet for unmeasured transitions while spec PR with decision citation activates a versioned profile", () => {
    const activated = JSON.stringify({
      version: 1,
      decision: "gate1.md#153",
      profiles: { product: m05Profile("product") },
    });
    expect(validateRatchetChange({ beforeText: undefined, afterText: activated, prKind: "ticket" }).ok).toBe(false);
    expect(validateRatchetChange({ beforeText: activated, afterText: undefined, prKind: "ticket" }).ok).toBe(false);
    expect(validateRatchetChange({ beforeText: undefined, afterText: activated, prKind: "spec" })).toEqual({
      ok: true,
      errors: [],
    });
  });
});
