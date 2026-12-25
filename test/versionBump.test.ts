import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { renderRootPluginManifest } from "../src/releaseVersion.ts";
import {
  ALL_RELEASE_VERSION_PATHS,
  type AtomicVersionFieldFinding,
  buildVersionBumpReceiptRecord,
  CANONICAL_RELEASE_MANIFEST_PATH,
  classifyReleaseVersionStep,
  createRevisionTreeView,
  DERIVED_RELEASE_VERSION_PATHS,
  evaluateAtomicVersionFieldAllowance,
  evaluateReleaseVersionTransition,
  hasCanonicalReleaseManifest,
  inspectRevisionReleaseVersions,
  nextReleaseVersion,
  type ReleaseVersionTransitionResult,
  type RevisionReleaseInspection,
  type RevisionTreeView,
} from "../src/versionBump.ts";

type VersionBumpClass = "major" | "minor" | "patch" | "none";

type VirtualFile = { text: string; mode?: string };

function buildVersionFiles(version = "0.1.0"): Record<string, VirtualFile> {
  return {
    "plugin.json": { text: `${JSON.stringify(renderRootPluginManifest({ version }), null, 2)}\n` },
    "package.json": {
      text: `${JSON.stringify({ name: "superman-ai", version, private: true, license: "MIT" }, null, 2)}\n`,
    },
    ".claude-plugin/plugin.json": {
      text: `${JSON.stringify(
        {
          name: "superman",
          version,
          description: "Superman overlay skills for human-in-the-loop agent guardrails.",
          author: { name: "r3dlex" },
          repository: "https://github.com/r3dlex/superman",
          license: "MIT",
        },
        null,
        2,
      )}\n`,
    },
    ".codex-plugin/plugin.json": {
      text: `${JSON.stringify(
        {
          name: "superman",
          version,
          description: "Superman overlay skills for human-in-the-loop agent guardrails.",
          skills: "./skills/",
        },
        null,
        2,
      )}\n`,
    },
    "superman.lock.json": {
      text: `${JSON.stringify(
        {
          version: 1,
          pocock: { repo: "mattpocock/skills", sha: "59db609eb1e18aaf59b63284d0e52255aff0c63c", files: {} },
          overlay: { repo: "r3dlex/superman", version, files: { "skills/ship/SKILL.md": "abc" } },
          tools: {},
        },
        null,
        2,
      )}\n`,
    },
    "src/version.ts": {
      text: `export const RELEASE_VERSION = "${version}";\nexport const RELEASE_VERSION_LINE = \`superman \${RELEASE_VERSION}\\n\`;\n`,
    },
  };
}

function makeView(
  files: Record<string, VirtualFile | undefined>,
  unreadable: ReadonlySet<string> = new Set(),
): RevisionTreeView {
  const entries: { path: string; mode: string }[] = [];
  for (const [path, spec] of Object.entries(files)) {
    if (spec !== undefined) entries.push({ path, mode: spec.mode ?? "100644" });
  }
  return createRevisionTreeView(entries, async (path: string) => {
    if (unreadable.has(path)) return undefined;
    return files[path]?.text;
  });
}

function validDecl(bumpClass: VersionBumpClass, rationale = `Applies ${bumpClass} release step.`) {
  const declarationDigest = createHash("sha256").update(`${bumpClass}\n${rationale}`, "utf8").digest("hex");
  return { ok: true as const, declaration: { bumpClass, rationale, declarationDigest } };
}

test("strict SemVer mapping has no pre-1.0 special case and rejects skipped, decreased, and prerelease versions", () => {
  expect(CANONICAL_RELEASE_MANIFEST_PATH).toBe("plugin.json");
  expect(DERIVED_RELEASE_VERSION_PATHS).toEqual([
    "package.json",
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    "superman.lock.json",
    "src/version.ts",
  ]);
  expect(ALL_RELEASE_VERSION_PATHS).toEqual(["plugin.json", ...DERIVED_RELEASE_VERSION_PATHS]);

  expect(nextReleaseVersion("0.1.0", "major")).toBe("1.0.0");
  expect(nextReleaseVersion("0.1.0", "minor")).toBe("0.2.0");
  expect(nextReleaseVersion("0.1.0", "patch")).toBe("0.1.1");
  expect(nextReleaseVersion("0.1.0", "none")).toBe("0.1.0");

  expect(nextReleaseVersion("1.2.3", "major")).toBe("2.0.0");
  expect(nextReleaseVersion("1.2.3", "minor")).toBe("1.3.0");
  expect(nextReleaseVersion("1.2.3", "patch")).toBe("1.2.4");
  expect(nextReleaseVersion("1.2.3", "none")).toBe("1.2.3");

  expect(nextReleaseVersion("v0.1.0", "patch")).toBeUndefined();
  expect(nextReleaseVersion("0.1.0-rc.1", "patch")).toBeUndefined();
  expect(nextReleaseVersion("0.1.0", "invalid" as VersionBumpClass)).toBeUndefined();

  expect(classifyReleaseVersionStep("0.1.0", "1.0.0")).toBe("major");
  expect(classifyReleaseVersionStep("0.1.0", "0.2.0")).toBe("minor");
  expect(classifyReleaseVersionStep("0.1.0", "0.1.1")).toBe("patch");
  expect(classifyReleaseVersionStep("0.1.0", "0.1.0")).toBe("none");

  for (const [base, head] of [
    ["0.1.0", "0.1.2"],
    ["0.1.0", "0.3.0"],
    ["0.1.0", "2.0.0"],
    ["0.1.0", "0.2.1"],
    ["0.1.0", "1.1.0"],
    ["0.1.0", "1.0.1"],
    ["0.2.0", "0.1.0"],
    ["0.2.0", "0.1.9"],
    ["1.0.0", "0.9.9"],
    ["0.1.0", "0.2.0-alpha.1"],
    ["0.1.0-alpha.1", "0.1.0"],
    ["bad", "0.1.0"],
    ["0.1.0", "bad"],
  ] as const) {
    expect(classifyReleaseVersionStep(base, head), `${base} -> ${head}`).toBeUndefined();
  }
});

test("evaluateReleaseVersionTransition accepts valid major, minor, patch, and none transitions with and without PR body", async () => {
  const emptyA = makeView({ "src/app.ts": { text: "export const x = 1;\n" } });
  const emptyB = makeView({ "src/app.ts": { text: "export const x = 2;\n" } });
  expect(hasCanonicalReleaseManifest(emptyA, emptyB)).toBe(false);
  const withoutManifest: ReleaseVersionTransitionResult = await evaluateReleaseVersionTransition({
    base: emptyA,
    head: emptyB,
  });
  expect(withoutManifest).toEqual({ applicable: false });

  const steps: [VersionBumpClass, string][] = [
    ["major", "1.0.0"],
    ["minor", "0.2.0"],
    ["patch", "0.1.1"],
    ["none", "0.1.0"],
  ];
  for (const [bumpClass, targetVersion] of steps) {
    const base = makeView(buildVersionFiles("0.1.0"));
    const head = makeView(buildVersionFiles(targetVersion));
    const decl = validDecl(bumpClass);
    const withBody = await evaluateReleaseVersionTransition({ base, head, declaration: decl });
    expect(withBody.applicable).toBe(true);
    if (!withBody.applicable) continue;
    expect(withBody.ok, withBody.issues.join("\n")).toBe(true);
    expect(withBody.baseVersion).toBe("0.1.0");
    expect(withBody.headVersion).toBe(targetVersion);
    expect(withBody.expectedHeadVersion).toBe(targetVersion);
    expect(withBody.bumpClass).toBe(bumpClass);
    expect(withBody.derivedSynced).toBe(true);

    const prePr = await evaluateReleaseVersionTransition({ base, head });
    expect(prePr.applicable && prePr.ok, bumpClass).toBe(true);
    if (prePr.applicable) {
      expect(prePr.inferredClass).toBe(bumpClass);
      expect(prePr.derivedSynced).toBe(true);
    }
  }
});

test("evaluateReleaseVersionTransition rejects missing/split derived fields, wrong class, none with drift, stale base, and defects", async () => {
  const base010 = makeView(buildVersionFiles("0.1.0"));

  for (const derivedPath of DERIVED_RELEASE_VERSION_PATHS) {
    const splitFiles = buildVersionFiles("0.2.0");
    const staleFiles = buildVersionFiles("0.1.0");
    splitFiles[derivedPath] = staleFiles[derivedPath];
    const splitRes = await evaluateReleaseVersionTransition({
      base: base010,
      head: makeView(splitFiles),
      declaration: validDecl("minor"),
    });
    expect(splitRes.applicable && !splitRes.ok, `split ${derivedPath}`).toBe(true);
    if (splitRes.applicable) {
      expect(splitRes.derivedSynced).toBe(false);
      expect(splitRes.issues.some((issue: string) => issue.includes(derivedPath) && issue.includes("disagrees"))).toBe(
        true,
      );
    }

    const missingFiles: Record<string, VirtualFile | undefined> = buildVersionFiles("0.2.0");
    delete missingFiles[derivedPath];
    const missingRes = await evaluateReleaseVersionTransition({
      base: base010,
      head: makeView(missingFiles),
      declaration: validDecl("minor"),
    });
    expect(missingRes.applicable && !missingRes.ok, `missing ${derivedPath}`).toBe(true);
    if (missingRes.applicable) {
      expect(missingRes.issues).toContain(`head ${derivedPath} is missing`);
    }

    const driftedNone = buildVersionFiles("0.1.0");
    driftedNone[derivedPath] = buildVersionFiles("0.1.1")[derivedPath];
    const noneDriftRes = await evaluateReleaseVersionTransition({
      base: base010,
      head: makeView(driftedNone),
      declaration: validDecl("none"),
    });
    expect(noneDriftRes.applicable && !noneDriftRes.ok, `none drift ${derivedPath}`).toBe(true);
  }

  const wrongClassPatch = await evaluateReleaseVersionTransition({
    base: base010,
    head: makeView(buildVersionFiles("0.2.0")),
    declaration: validDecl("patch"),
  });
  expect(wrongClassPatch.applicable && !wrongClassPatch.ok).toBe(true);
  if (wrongClassPatch.applicable) {
    expect(wrongClassPatch.expectedHeadVersion).toBe("0.1.1");
    expect(wrongClassPatch.issues.join("\n")).toContain('expected "0.1.1"');
  }

  const pre1MajorConfusion = await evaluateReleaseVersionTransition({
    base: base010,
    head: makeView(buildVersionFiles("0.2.0")),
    declaration: validDecl("major"),
  });
  expect(pre1MajorConfusion.applicable && !pre1MajorConfusion.ok).toBe(true);
  if (pre1MajorConfusion.applicable) {
    expect(pre1MajorConfusion.expectedHeadVersion).toBe("1.0.0");
  }

  const staleBaseMinor = await evaluateReleaseVersionTransition({
    base: makeView(buildVersionFiles("0.2.0")),
    head: makeView(buildVersionFiles("0.2.0")),
    declaration: validDecl("minor"),
  });
  expect(staleBaseMinor.applicable && !staleBaseMinor.ok).toBe(true);
  if (staleBaseMinor.applicable) {
    expect(staleBaseMinor.expectedHeadVersion).toBe("0.3.0");
  }

  const skippedLocal = await evaluateReleaseVersionTransition({
    base: base010,
    head: makeView(buildVersionFiles("0.3.0")),
  });
  expect(skippedLocal.applicable && !skippedLocal.ok).toBe(true);

  const aliasHead = await evaluateReleaseVersionTransition({
    base: base010,
    head: makeView({ ...buildVersionFiles("0.1.0"), "Plugin.json": { text: "{}\n" } }),
  });
  expect(aliasHead.applicable && !aliasHead.ok).toBe(true);
  if (aliasHead.applicable) {
    expect(aliasHead.issues.join("\n")).toContain("Plugin.json");
  }

  const badModeFiles = buildVersionFiles("0.1.0");
  badModeFiles["plugin.json"] = { ...badModeFiles["plugin.json"], mode: "120000" };
  const badModeInspected: RevisionReleaseInspection = await inspectRevisionReleaseVersions(
    makeView(badModeFiles),
    "head",
  );
  expect(badModeInspected.issues).toContain("head plugin.json must be a regular file (mode 100644)");

  const unreadableInspected = await inspectRevisionReleaseVersions(
    makeView(buildVersionFiles("0.1.0"), new Set(["package.json"])),
    "head",
  );
  expect(unreadableInspected.issues).toContain("head package.json cannot be read");

  const prereleaseFiles = buildVersionFiles("0.1.0-rc.1");
  const prereleaseInspected = await inspectRevisionReleaseVersions(makeView(prereleaseFiles), "head");
  expect(prereleaseInspected.issues.some((i: string) => i.includes("stable SemVer"))).toBe(true);

  const invalidJsonFiles = buildVersionFiles("0.1.0");
  invalidJsonFiles["plugin.json"] = { text: "{broken" };
  invalidJsonFiles["package.json"] = { text: "[]\n" };
  invalidJsonFiles["superman.lock.json"] = { text: '{"overlay":null}\n' };
  invalidJsonFiles["src/version.ts"] = { text: "export const OTHER = 1;\n" };
  const invalidInspected = await inspectRevisionReleaseVersions(makeView(invalidJsonFiles), "head");
  expect(invalidInspected.issues).toContain("head plugin.json is invalid JSON");
  expect(invalidInspected.issues).toContain("head package.json must be a JSON object");
  expect(invalidInspected.issues).toContain("head superman.lock.json overlay must be an object");
  expect(invalidInspected.issues).toContain("head src/version.ts must declare exactly one RELEASE_VERSION export");

  const prereleaseRootOnly = buildVersionFiles("0.1.0");
  prereleaseRootOnly["plugin.json"] = buildVersionFiles("0.1.0-rc.1")["plugin.json"];
  expect((await inspectRevisionReleaseVersions(makeView(prereleaseRootOnly), "head")).issues).toEqual([
    'head plugin.json version "0.1.0-rc.1" must be a stable SemVer X.Y.Z release version',
  ]);

  const badRootSchema = buildVersionFiles("0.1.0");
  badRootSchema["plugin.json"] = {
    text: `${JSON.stringify({ ...renderRootPluginManifest({ version: "0.1.0" }), license: "" }, null, 2)}\n`,
  };
  const badRootInspected = await inspectRevisionReleaseVersions(makeView(badRootSchema), "head");
  expect(badRootInspected.canonicalVersion).toBeUndefined();
  expect(badRootInspected.issues).toEqual(['head plugin.json license must be "MIT"']);
  expect(Object.hasOwn(badRootInspected, "versions")).toBe(false);

  const crlfFiles = buildVersionFiles("0.1.0");
  crlfFiles["src/version.ts"] = {
    text: `export const RELEASE_VERSION = "0.1.0";\r\nexport const RELEASE_VERSION_LINE = \`superman \${RELEASE_VERSION}\\n\`;\r\n`,
  };
  const crlfInspected = await inspectRevisionReleaseVersions(makeView(crlfFiles), "head");
  expect(crlfInspected.issues).toEqual([]);

  const duplicateExportFiles = buildVersionFiles("0.1.0");
  duplicateExportFiles["src/version.ts"] = {
    text: 'export const RELEASE_VERSION = "0.1.0";\nexport const RELEASE_VERSION = "0.1.0";\n',
  };
  const duplicateExportInspected = await inspectRevisionReleaseVersions(makeView(duplicateExportFiles), "head");
  expect(duplicateExportInspected.issues).toEqual([
    "head src/version.ts must declare exactly one RELEASE_VERSION export",
  ]);

  const trailingTokenFiles = buildVersionFiles("0.1.0");
  trailingTokenFiles["src/version.ts"] = {
    text: 'export const RELEASE_VERSION = "0.1.0"; export const EXTRA = 1;\n',
  };
  expect((await inspectRevisionReleaseVersions(makeView(trailingTokenFiles), "head")).issues).toEqual([
    "head src/version.ts must declare exactly one RELEASE_VERSION export",
  ]);

  const leadingTokenFiles = buildVersionFiles("0.1.0");
  leadingTokenFiles["src/version.ts"] = {
    text: 'const PREFIX = 1; export const RELEASE_VERSION = "0.1.0";\n',
  };
  expect((await inspectRevisionReleaseVersions(makeView(leadingTokenFiles), "head")).issues).toEqual([
    "head src/version.ts must declare exactly one RELEASE_VERSION export",
  ]);

  const invalidConstantSemver = buildVersionFiles("0.1.0");
  invalidConstantSemver["src/version.ts"] = { text: 'export const RELEASE_VERSION = "not-semver";\n' };
  expect((await inspectRevisionReleaseVersions(makeView(invalidConstantSemver), "head")).issues).toEqual([
    'head src/version.ts RELEASE_VERSION "not-semver" is not valid SemVer',
  ]);

  const prereleaseConstantOnly = buildVersionFiles("0.1.0");
  prereleaseConstantOnly["src/version.ts"] = { text: 'export const RELEASE_VERSION = "0.1.0-rc.1";\n' };
  expect((await inspectRevisionReleaseVersions(makeView(prereleaseConstantOnly), "head")).issues).toEqual([
    'head src/version.ts RELEASE_VERSION "0.1.0-rc.1" must be a stable SemVer X.Y.Z release version',
  ]);

  const prereleaseDerivedOnly = buildVersionFiles("0.1.0");
  prereleaseDerivedOnly["package.json"] = { text: '{"name":"superman","version":"0.1.0-rc.1"}\n' };
  prereleaseDerivedOnly["superman.lock.json"] = { text: '{"overlay":{"version":"0.1.0-rc.2"}}\n' };
  expect((await inspectRevisionReleaseVersions(makeView(prereleaseDerivedOnly), "head")).issues).toEqual([
    'head package.json version "0.1.0-rc.1" must be a stable SemVer X.Y.Z release version',
    'head superman.lock.json overlay.version "0.1.0-rc.2" must be a stable SemVer X.Y.Z release version',
  ]);

  const invalidDerivedVersionTypes = buildVersionFiles("0.1.0");
  invalidDerivedVersionTypes["package.json"] = { text: '{"name":"superman","version":["0.1.0"]}\n' };
  invalidDerivedVersionTypes["superman.lock.json"] = { text: '{"overlay":{"version":"bad"}}\n' };
  expect((await inspectRevisionReleaseVersions(makeView(invalidDerivedVersionTypes), "head")).issues).toEqual([
    "head package.json version must be a valid SemVer string",
    "head superman.lock.json overlay.version must be a valid SemVer string",
  ]);

  const invalidPluginSchemas = buildVersionFiles("0.1.0");
  invalidPluginSchemas[".claude-plugin/plugin.json"] = { text: '{"name":"wrong","version":"0.2.0"}\n' };
  invalidPluginSchemas[".codex-plugin/plugin.json"] = { text: '{"name":"wrong","version":"0.2.0-rc.1"}\n' };
  const schemaIssues = (await inspectRevisionReleaseVersions(makeView(invalidPluginSchemas), "head")).issues;
  expect(schemaIssues.length).toBeGreaterThan(0);
  expect(schemaIssues.some((i: string) => i.includes("disagrees with plugin.json"))).toBe(false);
  expect(schemaIssues.some((i: string) => i.includes("stable SemVer"))).toBe(false);

  const missingCanonicalOnly: Record<string, VirtualFile | undefined> = buildVersionFiles("0.1.0");
  delete missingCanonicalOnly["plugin.json"];
  expect((await inspectRevisionReleaseVersions(makeView(missingCanonicalOnly), "head")).issues).toEqual([
    "head plugin.json is missing",
  ]);

  const aliasOnlyBase = makeView({ "Plugin.json": { text: "{}\n" } });
  const emptyView = makeView({ "src/app.ts": { text: "export const x = 1;\n" } });
  expect(hasCanonicalReleaseManifest(aliasOnlyBase, emptyView)).toBe(true);
  expect(hasCanonicalReleaseManifest(emptyView, aliasOnlyBase)).toBe(true);

  const multiAliasView = makeView({
    ...buildVersionFiles("0.1.0"),
    "plugin.JSON": { text: "{}\n" },
    "PLUGIN.json": { text: "{}\n" },
    "Plugin.json": { text: "{}\n" },
  });
  expect((await inspectRevisionReleaseVersions(multiAliasView, "head")).issues).toEqual([
    "head PLUGIN.json is a case/Unicode alias of canonical plugin.json",
    "head Plugin.json is a case/Unicode alias of canonical plugin.json",
    "head plugin.JSON is a case/Unicode alias of canonical plugin.json",
  ]);

  const brokenBase = makeView({ ...buildVersionFiles("0.1.0"), "plugin.json": { text: "{broken" } });
  const brokenBaseWithDecl = await evaluateReleaseVersionTransition({
    base: brokenBase,
    head: makeView(buildVersionFiles("0.2.0")),
    declaration: validDecl("minor"),
  });
  expect(brokenBaseWithDecl.applicable && !brokenBaseWithDecl.ok).toBe(true);
  if (brokenBaseWithDecl.applicable) {
    expect(Object.hasOwn(brokenBaseWithDecl, "baseVersion")).toBe(false);
    expect(Object.hasOwn(brokenBaseWithDecl, "expectedHeadVersion")).toBe(false);
    expect(brokenBaseWithDecl.headVersion).toBe("0.2.0");
    expect(brokenBaseWithDecl.issues).toEqual(["base plugin.json is invalid JSON"]);
    expect(Object.hasOwn(buildVersionBumpReceiptRecord(brokenBaseWithDecl), "matches")).toBe(false);
  }

  const brokenHeadWithDecl = await evaluateReleaseVersionTransition({
    base: base010,
    head: brokenBase,
    declaration: validDecl("minor"),
  });
  expect(brokenHeadWithDecl.applicable && !brokenHeadWithDecl.ok).toBe(true);
  if (brokenHeadWithDecl.applicable) {
    expect(brokenHeadWithDecl.baseVersion).toBe("0.1.0");
    expect(Object.hasOwn(brokenHeadWithDecl, "headVersion")).toBe(false);
    expect(brokenHeadWithDecl.expectedHeadVersion).toBe("0.2.0");
    expect(brokenHeadWithDecl.issues).toEqual(["head plugin.json is invalid JSON"]);
    expect(Object.hasOwn(buildVersionBumpReceiptRecord(brokenHeadWithDecl), "matches")).toBe(false);
  }

  const brokenBasePrePr = await evaluateReleaseVersionTransition({
    base: brokenBase,
    head: makeView(buildVersionFiles("0.2.0")),
  });
  expect(brokenBasePrePr.applicable && !brokenBasePrePr.ok).toBe(true);
  if (brokenBasePrePr.applicable) {
    expect(Object.hasOwn(brokenBasePrePr, "baseVersion")).toBe(false);
    expect(Object.hasOwn(brokenBasePrePr, "inferredClass")).toBe(false);
    expect(brokenBasePrePr.issues).toEqual(["base plugin.json is invalid JSON"]);
  }

  const brokenHeadPrePr = await evaluateReleaseVersionTransition({
    base: base010,
    head: brokenBase,
  });
  expect(brokenHeadPrePr.applicable && !brokenHeadPrePr.ok).toBe(true);
  if (brokenHeadPrePr.applicable) {
    expect(brokenHeadPrePr.baseVersion).toBe("0.1.0");
    expect(Object.hasOwn(brokenHeadPrePr, "headVersion")).toBe(false);
    expect(Object.hasOwn(brokenHeadPrePr, "inferredClass")).toBe(false);
    expect(brokenHeadPrePr.issues).toEqual(["head plugin.json is invalid JSON"]);
  }

  const brokenBaseBadDecl = await evaluateReleaseVersionTransition({
    base: brokenBase,
    head: brokenBase,
    declaration: { ok: false as const, reason: "G8: missing required Version-Bump declaration in PR body" },
  });
  expect(brokenBaseBadDecl.applicable && !brokenBaseBadDecl.ok).toBe(true);
  if (brokenBaseBadDecl.applicable) {
    expect(Object.hasOwn(brokenBaseBadDecl, "baseVersion")).toBe(false);
    expect(Object.hasOwn(brokenBaseBadDecl, "headVersion")).toBe(false);
    expect(buildVersionBumpReceiptRecord(brokenBaseBadDecl)).toEqual({ derivedSynced: false });
    expect(
      buildVersionBumpReceiptRecord(brokenBaseBadDecl, {
        derivedSynced: true,
        requireBooleanMatches: true,
        reviewedDeclarationMatches: false,
      }),
    ).toEqual({
      derivedSynced: true,
      matches: false,
      reviewedDeclarationMatches: false,
    });
  }
});

test("evaluateAtomicVersionFieldAllowance permits complete atomic field-only bumps and rejects partial or non-version edits", async () => {
  const baseFiles = buildVersionFiles("0.1.0");
  const headFiles = buildVersionFiles("0.2.0");

  const ticketAllowed = await evaluateAtomicVersionFieldAllowance({
    base: makeView(baseFiles),
    head: makeView(headFiles),
    changedFiles: [...ALL_RELEASE_VERSION_PATHS],
    prKind: "ticket",
  });
  const emptyFindings: AtomicVersionFieldFinding[] = [];
  expect(ticketAllowed.findings).toEqual(emptyFindings);
  expect([...ticketAllowed.exemptedPaths].sort()).toEqual([
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    "plugin.json",
    "superman.lock.json",
  ]);

  const choreHeadFiles = buildVersionFiles("0.1.1");
  choreHeadFiles["superman.lock.json"] = {
    text: `${JSON.stringify(
      {
        version: 1,
        pocock: { repo: "mattpocock/skills", sha: "59db609eb1e18aaf59b63284d0e52255aff0c63c", files: {} },
        overlay: { repo: "r3dlex/superman", version: "0.1.1", files: { "skills/ship/SKILL.md": "updated-hash" } },
        tools: {},
      },
      null,
      2,
    )}\n`,
  };
  const choreAllowed = await evaluateAtomicVersionFieldAllowance({
    base: makeView(baseFiles),
    head: makeView(choreHeadFiles),
    changedFiles: [...ALL_RELEASE_VERSION_PATHS, "skills/ship/SKILL.md"],
    prKind: "chore-skills",
  });
  expect(choreAllowed.findings).toEqual([]);
  expect([...choreAllowed.exemptedPaths].sort()).toEqual(["package.json", "plugin.json", "src/version.ts"]);

  const smuggledTicketLock = await evaluateAtomicVersionFieldAllowance({
    base: makeView(baseFiles),
    head: makeView(choreHeadFiles),
    changedFiles: [...ALL_RELEASE_VERSION_PATHS],
    prKind: "ticket",
  });
  expect(smuggledTicketLock.exemptedPaths.size).toBe(0);
  expect(smuggledTicketLock.findings).toEqual([
    { file: "superman.lock.json", message: "G4: ticket PRs may only change overlay.version in superman.lock.json" },
  ]);

  const smuggledTicketRoot = buildVersionFiles("0.2.0");
  smuggledTicketRoot["plugin.json"] = {
    text: `${JSON.stringify({ ...renderRootPluginManifest({ version: "0.2.0" }), description: "Tampered" }, null, 2)}\n`,
  };
  const smuggledTicketRootRes = await evaluateAtomicVersionFieldAllowance({
    base: makeView(baseFiles),
    head: makeView(smuggledTicketRoot),
    changedFiles: [...ALL_RELEASE_VERSION_PATHS],
    prKind: "ticket",
  });
  expect(smuggledTicketRootRes.exemptedPaths.size).toBe(0);
  expect(smuggledTicketRootRes.findings).toEqual([
    { file: "plugin.json", message: "G4: non-version plugin.json metadata changes require a spec-kind PR" },
  ]);

  const skippedStepAllowance = await evaluateAtomicVersionFieldAllowance({
    base: makeView(baseFiles),
    head: makeView(buildVersionFiles("0.3.0")),
    changedFiles: [...ALL_RELEASE_VERSION_PATHS],
    prKind: "ticket",
  });
  expect(skippedStepAllowance.exemptedPaths.size).toBe(0);
  expect(skippedStepAllowance.findings).toEqual([
    {
      file: "plugin.json",
      message:
        'G4: head plugin.json version "0.3.0" is not a single valid forward SemVer step (major, minor, patch) from base "0.1.0"',
    },
  ]);

  const smuggledTicketCodex = buildVersionFiles("0.2.0");
  smuggledTicketCodex[".codex-plugin/plugin.json"] = {
    text: `${JSON.stringify({ name: "superman", version: "0.2.0", description: "Tampered.", skills: "./skills/" }, null, 2)}\n`,
  };
  const smuggledTicketCodexRes = await evaluateAtomicVersionFieldAllowance({
    base: makeView(baseFiles),
    head: makeView(smuggledTicketCodex),
    changedFiles: [...ALL_RELEASE_VERSION_PATHS],
    prKind: "ticket",
  });
  expect(smuggledTicketCodexRes.findings).toEqual([
    {
      file: ".codex-plugin/plugin.json",
      message: "G4: ticket PRs may only change the version field of .codex-plugin/plugin.json",
    },
  ]);

  const smuggledChorePkgFiles = buildVersionFiles("0.1.1");
  smuggledChorePkgFiles["package.json"] = {
    text: `${JSON.stringify({ name: "superman-ai", version: "0.1.1", private: true, license: "MIT", extra: 1 }, null, 2)}\n`,
  };
  const smuggledChorePkg = await evaluateAtomicVersionFieldAllowance({
    base: makeView(baseFiles),
    head: makeView(smuggledChorePkgFiles),
    changedFiles: [...ALL_RELEASE_VERSION_PATHS],
    prKind: "chore-skills",
  });
  expect(smuggledChorePkg.findings).toEqual([
    { file: "package.json", message: "G4: chore/skills-* PRs may only change the version field of package.json" },
  ]);

  const smuggledChoreConstFiles = buildVersionFiles("0.1.1");
  smuggledChoreConstFiles["src/version.ts"] = {
    text: `${smuggledChoreConstFiles["src/version.ts"].text}export const EXTRA = true;\n`,
  };
  const smuggledChoreConst = await evaluateAtomicVersionFieldAllowance({
    base: makeView(baseFiles),
    head: makeView(smuggledChoreConstFiles),
    changedFiles: [...ALL_RELEASE_VERSION_PATHS],
    prKind: "chore-skills",
  });
  expect(smuggledChoreConst.exemptedPaths.size).toBe(0);
  expect(smuggledChoreConst.findings).toEqual([
    { file: "src/version.ts", message: "G4: chore/skills-* PRs may only change RELEASE_VERSION in src/version.ts" },
  ]);

  const crlfBase = buildVersionFiles("0.1.0");
  crlfBase["src/version.ts"] = {
    text: 'const DOC = \'export const RELEASE_VERSION = "0.1.0";\';\r\nexport const RELEASE_VERSION = "0.1.0";\r\n',
  };
  const crlfChoreHead = buildVersionFiles("0.1.1");
  crlfChoreHead["src/version.ts"] = {
    text: 'const DOC = \'export const RELEASE_VERSION = "0.1.0";\';\r\nexport const RELEASE_VERSION = "0.1.1";\r\n',
  };
  const crlfChoreAllowed = await evaluateAtomicVersionFieldAllowance({
    base: makeView(crlfBase),
    head: makeView(crlfChoreHead),
    changedFiles: [...ALL_RELEASE_VERSION_PATHS],
    prKind: "chore-skills",
  });
  expect(crlfChoreAllowed.findings).toEqual([]);
  expect([...crlfChoreAllowed.exemptedPaths].sort()).toEqual(["package.json", "plugin.json", "src/version.ts"]);

  const unanchoredTamperedHead = buildVersionFiles("0.1.1");
  unanchoredTamperedHead["src/version.ts"] = {
    text: 'const DOC = \'export const RELEASE_VERSION = "0.1.1";\';\r\nexport const RELEASE_VERSION = "0.1.0";\r\n',
  };
  const unanchoredTamperedRes = await evaluateAtomicVersionFieldAllowance({
    base: makeView(crlfBase),
    head: makeView(unanchoredTamperedHead),
    changedFiles: [...ALL_RELEASE_VERSION_PATHS],
    prKind: "chore-skills",
  });
  expect(unanchoredTamperedRes.exemptedPaths.size).toBe(0);
  expect(unanchoredTamperedRes.findings.length).toBeGreaterThan(0);

  const noManifestAllowance = await evaluateAtomicVersionFieldAllowance({
    base: makeView({ "src/app.ts": { text: "export const a = 1;\n" } }),
    head: makeView({ "src/app.ts": { text: "export const a = 2;\n" } }),
    changedFiles: ["src/app.ts"],
    prKind: "ticket",
  });
  expect(noManifestAllowance.findings).toEqual([]);

  let untouchedBlobReads = 0;
  const countingEntries = Object.keys(baseFiles).map((path) => ({ path, mode: "100644" }));
  const countingBase = createRevisionTreeView(countingEntries, async (path: string) => {
    untouchedBlobReads += 1;
    return baseFiles[path]?.text;
  });
  const countingHead = createRevisionTreeView(countingEntries, async (path: string) => {
    untouchedBlobReads += 1;
    return baseFiles[path]?.text;
  });
  const untouchedVersionPaths = await evaluateAtomicVersionFieldAllowance({
    base: countingBase,
    head: countingHead,
    changedFiles: ["src/app.ts"],
    prKind: "ticket",
  });
  expect(untouchedVersionPaths.findings).toEqual([]);
  expect(untouchedBlobReads).toBe(0);

  const baseAliasUntouchedChangedFiles = await evaluateAtomicVersionFieldAllowance({
    base: makeView({ ...baseFiles, "Plugin.json": { text: "{}\n" } }),
    head: makeView(baseFiles),
    changedFiles: ["src/app.ts"],
    prKind: "ticket",
  });
  expect(baseAliasUntouchedChangedFiles.findings).toEqual([
    { file: "plugin.json", message: "G4: base Plugin.json is a case/Unicode alias of canonical plugin.json" },
  ]);

  const baseMissingCanonicalUntouchedChangedFiles = await evaluateAtomicVersionFieldAllowance({
    base: makeView({ "src/app.ts": { text: "export const a = 1;\n" } }),
    head: makeView(baseFiles),
    changedFiles: ["src/app.ts"],
    prKind: "ticket",
  });
  expect(baseMissingCanonicalUntouchedChangedFiles.findings).toEqual([
    { file: "plugin.json", message: "G4: canonical plugin.json can only be introduced in a spec-kind PR" },
  ]);

  const introducedOnTicket = await evaluateAtomicVersionFieldAllowance({
    base: makeView({ "src/app.ts": { text: "export const a = 1;\n" } }),
    head: makeView(baseFiles),
    changedFiles: ["plugin.json"],
    prKind: "ticket",
  });
  expect(introducedOnTicket.findings).toEqual([
    { file: "plugin.json", message: "G4: canonical plugin.json can only be introduced in a spec-kind PR" },
  ]);

  const deletedOnTicket = await evaluateAtomicVersionFieldAllowance({
    base: makeView(baseFiles),
    head: makeView({ "src/app.ts": { text: "export const a = 1;\n" } }),
    changedFiles: ["plugin.json"],
    prKind: "ticket",
  });
  expect(deletedOnTicket.findings).toEqual([
    { file: "plugin.json", message: "G4: canonical plugin.json cannot be deleted" },
  ]);

  const badBasePkg = buildVersionFiles("0.1.0");
  badBasePkg["package.json"] = { text: "{broken" };
  const badBaseAllowance = await evaluateAtomicVersionFieldAllowance({
    base: makeView(badBasePkg),
    head: makeView(headFiles),
    changedFiles: [...ALL_RELEASE_VERSION_PATHS],
    prKind: "ticket",
  });
  expect(badBaseAllowance.findings).toEqual([
    { file: "package.json", message: "G4: base package.json is invalid JSON" },
  ]);

  const badHeadLock = buildVersionFiles("0.2.0");
  badHeadLock["superman.lock.json"] = { text: "{broken" };
  const badHeadAllowance = await evaluateAtomicVersionFieldAllowance({
    base: makeView(baseFiles),
    head: makeView(badHeadLock),
    changedFiles: [...ALL_RELEASE_VERSION_PATHS],
    prKind: "ticket",
  });
  expect(badHeadAllowance.findings).toEqual([
    { file: "superman.lock.json", message: "G4: head superman.lock.json is invalid JSON" },
  ]);

  const aliasUntouchedVersionPaths = await evaluateAtomicVersionFieldAllowance({
    base: makeView(baseFiles),
    head: makeView({ ...baseFiles, "Plugin.json": { text: "{}\n" } }),
    changedFiles: ["Plugin.json"],
    prKind: "ticket",
  });
  expect(aliasUntouchedVersionPaths.findings).toEqual([
    { file: "plugin.json", message: "G4: head Plugin.json is a case/Unicode alias of canonical plugin.json" },
  ]);

  const missingCanonicalUntouchedChangedFiles = await evaluateAtomicVersionFieldAllowance({
    base: makeView(baseFiles),
    head: makeView({ "src/app.ts": { text: "export const a = 1;\n" } }),
    changedFiles: ["src/app.ts"],
    prKind: "ticket",
  });
  expect(missingCanonicalUntouchedChangedFiles.findings).toEqual([
    { file: "plugin.json", message: "G4: canonical plugin.json cannot be deleted" },
  ]);

  const sameVersionPluginTouched = await evaluateAtomicVersionFieldAllowance({
    base: makeView(baseFiles),
    head: makeView(baseFiles),
    changedFiles: ["plugin.json"],
    prKind: "ticket",
  });
  expect(sameVersionPluginTouched.findings).toEqual([
    { file: "plugin.json", message: "G4: non-version plugin.json metadata changes require a spec-kind PR" },
  ]);

  const sameVersionChorePluginTouched = await evaluateAtomicVersionFieldAllowance({
    base: makeView(baseFiles),
    head: makeView(baseFiles),
    changedFiles: ["plugin.json"],
    prKind: "chore-skills",
  });
  expect(sameVersionChorePluginTouched.findings).toEqual([]);
  expect(sameVersionChorePluginTouched.exemptedPaths.size).toBe(0);

  const sameVersionPkgTouched = await evaluateAtomicVersionFieldAllowance({
    base: makeView(baseFiles),
    head: makeView(baseFiles),
    changedFiles: ["package.json"],
    prKind: "ticket",
  });
  expect(sameVersionPkgTouched.findings).toEqual([]);
});
