import { describe, expect, test } from "vitest";
import { projectPnpmLockfile, readPnpmImporterEvidence } from "../src/gates/lockfileProjection.ts";

type FixtureOptions = {
  includeFirstDoc?: boolean;
  firstDocVersion?: string;
  lockfileVersion?: string;
  autoInstallPeers?: boolean;
  unknownSection?: string;
  secondImporter?: boolean;
  extraImporterGroups?: string;
  knipVersion?: string;
  knipIntegrity?: string;
  c8Version?: string;
  c8Integrity?: string;
  oxcParserIntegrity?: string;
  extraKnipOnlyDep?: boolean;
  testExcludeIntegrity?: string;
  vitestIntegrity?: string;
  rolldownIntegrity?: string;
  fseventsIntegrity?: string;
  jitiIntegrity?: string;
  yamlIntegrity?: string;
  picomatchIntegrity?: string;
  unreachedOxcTypesIntegrity?: string;
  aliasDep?: boolean;
  missingImporterTarget?: boolean;
  missingDepTarget?: boolean;
  missingOptionalDepTarget?: boolean;
  missingPackageEntry?: boolean;
  unrecognisedLine?: { where: "top" | "settings" | "importers" | "packages" | "snapshots"; line: string };
};

function buildLockfileFixture(opts: FixtureOptions = {}): string {
  const firstDocVersion = opts.firstDocVersion ?? "12.29.0";
  const lockfileVersion = opts.lockfileVersion ?? "'9.0'";
  const autoInstallPeers = opts.autoInstallPeers ?? true;
  const knipVersion = opts.knipVersion ?? "6.56.0";
  const knipIntegrity = opts.knipIntegrity ?? "sha512-knip-v1";
  const c8Version = opts.c8Version ?? "12.0.0";
  const c8Integrity = opts.c8Integrity ?? "sha512-c8-v1";
  const oxcParserIntegrity = opts.oxcParserIntegrity ?? "sha512-oxc-parser-v1";
  const testExcludeIntegrity = opts.testExcludeIntegrity ?? "sha512-test-exclude-v1";
  const vitestIntegrity = opts.vitestIntegrity ?? "sha512-vitest-v1";
  const rolldownIntegrity = opts.rolldownIntegrity ?? "sha512-rolldown-v1";
  const fseventsIntegrity = opts.fseventsIntegrity ?? "sha512-fsevents-v1";
  const jitiIntegrity = opts.jitiIntegrity ?? "sha512-jiti-v1";
  const yamlIntegrity = opts.yamlIntegrity ?? "sha512-yaml-v1";
  const picomatchIntegrity = opts.picomatchIntegrity ?? "sha512-picomatch-v1";
  const unreachedOxcTypesIntegrity = opts.unreachedOxcTypesIntegrity ?? "sha512-oxc-types-162-v1";

  const parts: string[] = [];
  if (opts.includeFirstDoc !== false) {
    parts.push(
      [
        "---",
        "lockfileVersion: '9.0'",
        "",
        "importers:",
        "",
        "  .:",
        "    configDependencies: {}",
        "    packageManagerDependencies:",
        "      pnpm:",
        `        specifier: ${firstDocVersion}`,
        `        version: ${firstDocVersion}`,
        "",
        "packages:",
        "",
        `  pnpm@${firstDocVersion}:`,
        "    resolution: {integrity: sha512-pnpm-v1}",
        "    hasBin: true",
        "",
        "snapshots:",
        "",
        `  pnpm@${firstDocVersion}: {}`,
        "",
      ].join("\n"),
    );
  }

  const doc2: string[] = [];
  if (opts.includeFirstDoc !== false) doc2.push("---");
  if (lockfileVersion !== "") doc2.push(`lockfileVersion: ${lockfileVersion}`);
  if (opts.unrecognisedLine?.where === "top") doc2.push(opts.unrecognisedLine.line);
  doc2.push("");
  doc2.push("settings:");
  doc2.push(`  autoInstallPeers: ${String(autoInstallPeers)}`);
  doc2.push("  excludeLinksFromLockfile: false");
  if (opts.unrecognisedLine?.where === "settings") doc2.push(opts.unrecognisedLine.line);

  if (opts.unknownSection) {
    doc2.push("");
    doc2.push(opts.unknownSection);
  }

  doc2.push("");
  doc2.push("importers:");
  doc2.push("");
  doc2.push("  .:");
  if (opts.extraImporterGroups) doc2.push(opts.extraImporterGroups);
  doc2.push("    devDependencies:");
  doc2.push("      c8:");
  doc2.push(`        specifier: ${c8Version}`);
  doc2.push(`        version: ${c8Version}`);
  doc2.push("      knip:");
  doc2.push(`        specifier: ${knipVersion}`);
  doc2.push(`        version: ${knipVersion}`);
  doc2.push("      vite:");
  doc2.push("        specifier: 8.3.7");
  doc2.push("        version: 8.3.7(jiti@2.7.0)(yaml@2.9.1)");
  doc2.push("      vitest:");
  doc2.push("        specifier: 5.1.2");
  doc2.push(
    opts.missingImporterTarget
      ? "        version: 9.9.9"
      : "        version: 5.1.2(vite@8.3.7(jiti@2.7.0)(yaml@2.9.1))",
  );
  if (opts.aliasDep) {
    doc2.push("      my-alias:");
    doc2.push("        specifier: npm:@scope/real-pkg@1.0.0");
    doc2.push("        version: '@scope/real-pkg@1.0.0'");
  }
  if (opts.unrecognisedLine?.where === "importers") doc2.push(opts.unrecognisedLine.line);
  if (opts.secondImporter) {
    doc2.push("");
    doc2.push("  packages/sub:");
    doc2.push("    dependencies:");
    doc2.push("      picomatch:");
    doc2.push("        specifier: 4.0.0");
    doc2.push("        version: 4.0.0");
  }

  doc2.push("");
  doc2.push("packages:");
  doc2.push("");
  if (opts.aliasDep) {
    doc2.push("  '@scope/real-pkg@1.0.0':");
    doc2.push("    resolution: {integrity: sha512-real-pkg-v1}");
    doc2.push("");
  }
  doc2.push("  '@oxc-project/types@0.126.0':");
  doc2.push("    resolution: {integrity: sha512-oxc-types-126-v1}");
  doc2.push("");
  doc2.push("  '@oxc-project/types@0.162.0':");
  doc2.push(`    resolution: {integrity: ${unreachedOxcTypesIntegrity}}`);
  doc2.push("");
  doc2.push(`  c8@${c8Version}:`);
  doc2.push(`    resolution: {integrity: ${c8Integrity}}`);
  doc2.push("    hasBin: true");
  doc2.push("");
  doc2.push("  fsevents@2.3.3:");
  doc2.push(`    resolution: {integrity: ${fseventsIntegrity}}`);
  doc2.push("    os: [darwin]");
  doc2.push("");
  doc2.push("  jiti@2.7.0:");
  doc2.push(`    resolution: {integrity: ${jitiIntegrity}}`);
  doc2.push("");
  doc2.push(`  knip@${knipVersion}:`);
  doc2.push(`    resolution: {integrity: ${knipIntegrity}}`);
  doc2.push("    hasBin: true");
  doc2.push("");
  doc2.push("  oxc-parser@0.162.0:");
  doc2.push(`    resolution: {integrity: ${oxcParserIntegrity}}`);
  doc2.push("");
  if (opts.extraKnipOnlyDep) {
    doc2.push("  unbash@1.0.0:");
    doc2.push("    resolution: {integrity: sha512-unbash-v1}");
    doc2.push("");
  }
  doc2.push("  picomatch@4.0.0:");
  doc2.push(`    resolution: {integrity: ${picomatchIntegrity}}`);
  doc2.push("");
  if (!opts.missingPackageEntry) {
    doc2.push("  rolldown@1.0.0:");
    doc2.push(`    resolution: {integrity: ${rolldownIntegrity}}`);
    doc2.push("");
  }
  doc2.push("  test-exclude@7.0.0:");
  doc2.push(`    resolution: {integrity: ${testExcludeIntegrity}}`);
  doc2.push("");
  doc2.push("  vite@8.3.7:");
  doc2.push("    resolution: {integrity: sha512-vite-v1}");
  doc2.push("    peerDependencies:");
  doc2.push("      jiti: '>=2.0.0'");
  doc2.push("      yaml: '>=2.0.0'");
  doc2.push("    peerDependenciesMeta:");
  doc2.push("      jiti:");
  doc2.push("        optional: true");
  doc2.push("      yaml:");
  doc2.push("        optional: true");
  doc2.push("");
  doc2.push("  vitest@5.1.2:");
  doc2.push(`    resolution: {integrity: ${vitestIntegrity}}`);
  doc2.push("");
  doc2.push("  yaml@2.9.1:");
  doc2.push(`    resolution: {integrity: ${yamlIntegrity}}`);
  if (opts.unrecognisedLine?.where === "packages") doc2.push(opts.unrecognisedLine.line);

  doc2.push("");
  doc2.push("snapshots:");
  doc2.push("");
  if (opts.aliasDep) {
    doc2.push("  '@scope/real-pkg@1.0.0': {}");
    doc2.push("");
  }
  doc2.push("  '@oxc-project/types@0.126.0': {}");
  doc2.push("");
  doc2.push("  '@oxc-project/types@0.162.0': {}");
  doc2.push("");
  doc2.push(`  c8@${c8Version}:`);
  doc2.push("    dependencies:");
  doc2.push("      picomatch: 4.0.0");
  doc2.push("      test-exclude: 7.0.0");
  doc2.push("");
  doc2.push("  fsevents@2.3.3:");
  doc2.push("    optional: true");
  doc2.push("");
  doc2.push("  jiti@2.7.0: {}");
  doc2.push("");
  doc2.push(`  knip@${knipVersion}:`);
  doc2.push("    dependencies:");
  doc2.push("      jiti: 2.7.0");
  doc2.push("      oxc-parser: 0.162.0");
  doc2.push("      picomatch: 4.0.0");
  if (opts.extraKnipOnlyDep) doc2.push("      unbash: 1.0.0");
  doc2.push("      yaml: 2.9.1");
  doc2.push("");
  doc2.push("  oxc-parser@0.162.0:");
  doc2.push("    dependencies:");
  doc2.push("      '@oxc-project/types': 0.162.0");
  doc2.push("");
  if (opts.extraKnipOnlyDep) {
    doc2.push("  unbash@1.0.0: {}");
    doc2.push("");
  }
  doc2.push("  picomatch@4.0.0: {}");
  doc2.push("");
  doc2.push("  rolldown@1.0.0:");
  doc2.push("    dependencies:");
  doc2.push(opts.missingDepTarget ? "      '@oxc-project/types': 9.9.9" : "      '@oxc-project/types': 0.126.0");
  doc2.push("");
  doc2.push("  test-exclude@7.0.0: {}");
  doc2.push("");
  doc2.push("  vite@8.3.7(jiti@2.7.0)(yaml@2.9.1):");
  doc2.push("    dependencies:");
  doc2.push("      rolldown: 1.0.0");
  doc2.push("    optionalDependencies:");
  doc2.push(opts.missingOptionalDepTarget ? "      fsevents: 9.9.9" : "      fsevents: 2.3.3");
  doc2.push("      jiti: 2.7.0");
  doc2.push("      yaml: 2.9.1");
  doc2.push("");
  doc2.push("  vitest@5.1.2(vite@8.3.7(jiti@2.7.0)(yaml@2.9.1)):");
  doc2.push("    dependencies:");
  doc2.push("      picomatch: 4.0.0");
  doc2.push("      vite: 8.3.7(jiti@2.7.0)(yaml@2.9.1)");
  doc2.push("    transitivePeerDependencies:");
  doc2.push("      - '@types/node'");
  doc2.push("");
  doc2.push("  yaml@2.9.1: {}");
  if (opts.unrecognisedLine?.where === "snapshots") doc2.push(opts.unrecognisedLine.line);
  doc2.push("");

  parts.push(doc2.join("\n"));
  return parts.join("");
}

describe("projectPnpmLockfile", () => {
  test("keeps projected output unchanged when knip, c8, or a package only they reach changes", () => {
    const base = projectPnpmLockfile(buildLockfileFixture());
    expect(projectPnpmLockfile(buildLockfileFixture({ knipVersion: "6.56.2" }))).toBe(base);
    expect(projectPnpmLockfile(buildLockfileFixture({ knipIntegrity: "sha512-knip-v2" }))).toBe(base);
    expect(projectPnpmLockfile(buildLockfileFixture({ c8Version: "12.0.1" }))).toBe(base);
    expect(projectPnpmLockfile(buildLockfileFixture({ c8Integrity: "sha512-c8-v2" }))).toBe(base);
    expect(projectPnpmLockfile(buildLockfileFixture({ oxcParserIntegrity: "sha512-oxc-parser-v2" }))).toBe(base);
    expect(projectPnpmLockfile(buildLockfileFixture({ extraKnipOnlyDep: true }))).toBe(base);
    expect(projectPnpmLockfile(buildLockfileFixture({ testExcludeIntegrity: "sha512-test-exclude-v2" }))).toBe(base);
    expect(base).not.toContain("knip@");
    expect(base).not.toContain("c8@");
    expect(base).not.toContain("oxc-parser@");
    expect(base).not.toContain("test-exclude@");
    expect(base).toContain("    devDependencies:");
    expect(base).toContain("      vitest:");
    expect(base).toContain("        specifier: 5.1.2");
    expect(base).toContain("        version: 5.1.2(vite@8.3.7(jiti@2.7.0)(yaml@2.9.1))");
    const doc2Snapshots = base.split("\nsnapshots:\n").at(-1) ?? "";
    expect(doc2Snapshots).toContain("\n    optional: true");
    expect(doc2Snapshots).toContain("\n    dependencies:");
    expect(doc2Snapshots).toContain("\n      rolldown: 1.0.0");
    expect(doc2Snapshots).toContain("\n    transitivePeerDependencies:");
    expect(doc2Snapshots).toContain("\n      - '@types/node'");
  });

  test("moves projected output when a kept direct, transitive, optional, shared, same-name unreached, settings, first-doc, or unknown-section entry changes", () => {
    const base = projectPnpmLockfile(buildLockfileFixture());
    expect(projectPnpmLockfile(buildLockfileFixture({ vitestIntegrity: "sha512-vitest-v2" }))).not.toBe(base);
    expect(projectPnpmLockfile(buildLockfileFixture({ rolldownIntegrity: "sha512-rolldown-v2" }))).not.toBe(base);
    expect(projectPnpmLockfile(buildLockfileFixture({ fseventsIntegrity: "sha512-fsevents-v2" }))).not.toBe(base);
    expect(projectPnpmLockfile(buildLockfileFixture({ jitiIntegrity: "sha512-jiti-v2" }))).not.toBe(base);
    expect(projectPnpmLockfile(buildLockfileFixture({ yamlIntegrity: "sha512-yaml-v2" }))).not.toBe(base);
    expect(projectPnpmLockfile(buildLockfileFixture({ picomatchIntegrity: "sha512-picomatch-v2" }))).not.toBe(base);
    expect(
      projectPnpmLockfile(buildLockfileFixture({ unreachedOxcTypesIntegrity: "sha512-oxc-types-162-v2" })),
    ).not.toBe(base);
    expect(projectPnpmLockfile(buildLockfileFixture({ autoInstallPeers: false }))).not.toBe(base);
    expect(projectPnpmLockfile(buildLockfileFixture({ firstDocVersion: "12.30.0" }))).not.toBe(base);

    const withUnknownA = projectPnpmLockfile(buildLockfileFixture({ unknownSection: "overrides:\n  foo: 1.0.0" }));
    const withUnknownB = projectPnpmLockfile(buildLockfileFixture({ unknownSection: "overrides:\n  foo: 2.0.0" }));
    expect(withUnknownA).not.toBe(base);
    expect(withUnknownA).not.toBe(withUnknownB);
    expect(withUnknownA).not.toContain("knip@");
    expect(withUnknownA).toContain("overrides:\n  foo: 1.0.0");
  });

  test("handles single-document lockfiles, empty importer groups, and npm aliases", () => {
    const singleBase = projectPnpmLockfile(
      buildLockfileFixture({
        includeFirstDoc: false,
        extraImporterGroups: "    configDependencies: {}",
        aliasDep: true,
      }),
    );
    const singleKnipBump = projectPnpmLockfile(
      buildLockfileFixture({
        includeFirstDoc: false,
        extraImporterGroups: "    configDependencies: {}",
        aliasDep: true,
        knipVersion: "6.57.0",
      }),
    );
    expect(singleKnipBump).toBe(singleBase);
    expect(singleBase.startsWith("lockfileVersion: '9.0'\n")).toBe(true);
    expect(singleBase).not.toContain("\n---\n");
    expect(singleBase).toContain("@scope/real-pkg@1.0.0");
    expect(singleBase).toContain("configDependencies: {}");
  });

  test.each<[string, FixtureOptions]>([
    ["another lockfile version", { lockfileVersion: "'6.0'" }],
    ["missing lockfile version", { lockfileVersion: "" }],
    ["unrecognised top-level line", { unrecognisedLine: { where: "top", line: "not a yaml line" } }],
    ["comment line at top level", { unrecognisedLine: { where: "top", line: "# comment" } }],
    ["bad indentation in settings", { unrecognisedLine: { where: "settings", line: " badIndent: true" } }],
    ["unknown importer group", { unrecognisedLine: { where: "importers", line: "    weirdGroup:" } }],
    ["unrecognised line in packages", { unrecognisedLine: { where: "packages", line: "    not-a-key" } }],
    ["unrecognised subkey in snapshots", { unrecognisedLine: { where: "snapshots", line: "    unknownSub: true" } }],
    ["missing kept importer target", { missingImporterTarget: true }],
    ["missing transitive dependency target", { missingDepTarget: true }],
    ["missing optional dependency target", { missingOptionalDepTarget: true }],
    ["missing package entry for reached snapshot", { missingPackageEntry: true }],
    ["second importer", { secondImporter: true }],
  ])("fails closed and returns the whole file verbatim on %s", (_label, opts) => {
    const raw = buildLockfileFixture(opts);
    expect(projectPnpmLockfile(raw)).toBe(raw);
    const rawWithKnipChange = buildLockfileFixture({ ...opts, knipIntegrity: "sha512-knip-v2" });
    expect(projectPnpmLockfile(rawWithKnipChange)).toBe(rawWithKnipChange);
    expect(projectPnpmLockfile(rawWithKnipChange)).not.toBe(raw);
  });

  test("fails closed on three YAML documents, document end marker, and empty importers", () => {
    const threeDocs = `${buildLockfileFixture()}---\nlockfileVersion: '9.0'\n`;
    expect(projectPnpmLockfile(threeDocs)).toBe(threeDocs);

    const withEndMarker = `${buildLockfileFixture()}...\n`;
    expect(projectPnpmLockfile(withEndMarker)).toBe(withEndMarker);

    const minimal = "lockfileVersion: '9.0'\n";
    expect(projectPnpmLockfile(minimal)).toBe(minimal);
  });

  test("handles double-quoted keys, escaped single quotes, single leading marker, diamond dependencies, and knip-only groups", () => {
    const raw = [
      "---",
      'lockfileVersion: "9.0"',
      "",
      "settings: {}",
      "",
      "importers:",
      "",
      "  .:",
      "    dependencies:",
      "      knip:",
      "        specifier: 6.56.0",
      "        version: 6.56.0",
      "    optionalDependencies:",
      '      "my-pkg":',
      '        specifier: "1.0.0"',
      '        version: "1.0.0"',
      "      other-pkg:",
      "        specifier: 1.0.0",
      "        version: 1.0.0",
      "",
      "packages:",
      "",
      "  knip@6.56.0: {}",
      '  "my-pkg@1.0.0":',
      "    resolution: {integrity: sha512-mypkg}",
      "    cpu:",
      "      - arm64",
      "  other-pkg@1.0.0: {}",
      "  shared@1.0.0: {}",
      "",
      "snapshots:",
      "",
      "  knip@6.56.0: {}",
      '  "my-pkg@1.0.0":',
      "    optional: false",
      "    dependencies:",
      "      shared: 1.0.0",
      "  other-pkg@1.0.0:",
      "    dependencies:",
      "      shared: 1.0.0",
      "  shared@1.0.0: {}",
      "",
    ].join("\n");
    const projected = projectPnpmLockfile(raw);
    expect(projected).not.toBe(raw);
    expect(projected.startsWith('lockfileVersion: "9.0"\n')).toBe(true);
    expect(projected).not.toContain("---");
    expect(projected).not.toContain("knip");
    expect(projected.split("\npackages:\n")[0]).not.toContain("    dependencies:");
    expect(projected).toContain('"my-pkg@1.0.0"');
    expect(projected).toContain("shared@1.0.0");

    const singleMarkerAfterFirstDoc = [
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    packageManagerDependencies:",
      "      pnpm:",
      "        specifier: 12.29.0",
      "        version: 12.29.0",
      "---",
      buildLockfileFixture({ includeFirstDoc: false }),
    ].join("\n");
    const projAfterFirst = projectPnpmLockfile(singleMarkerAfterFirstDoc);
    expect(projAfterFirst).not.toBe(singleMarkerAfterFirstDoc);
    expect(projAfterFirst).toContain("packageManagerDependencies:");
    expect(projAfterFirst).not.toContain("knip@");

    const escapedQuote = buildLockfileFixture({ includeFirstDoc: false })
      .replace("      vitest:", "      'vit''est':")
      .replace("  vitest@5.1.2:", "  'vit''est@5.1.2':")
      .replace(
        "  vitest@5.1.2(vite@8.3.7(jiti@2.7.0)(yaml@2.9.1)):",
        "  'vit''est@5.1.2(vite@8.3.7(jiti@2.7.0)(yaml@2.9.1))':",
      );
    const projEscaped = projectPnpmLockfile(escapedQuote);
    expect(projEscaped).not.toBe(escapedQuote);
    expect(projEscaped).toContain("'vit''est@5.1.2'");
  });

  test("handles empty packages/snapshots, double-quoted values, trailing spaces, extra spaces, empty group syntax, 1-char package names, and cyclic dependencies", () => {
    const emptyMaps = [
      "lockfileVersion: '9.0'   ",
      "settings: {}   ",
      "importers:",
      "  .:",
      "    configDependencies:{}",
      "    devDependencies:",
      "      knip:",
      "        specifier:  6.56.0  ",
      "        version: 6.56.0   ",
      "packages: {}   ",
      "snapshots: {}   ",
      "",
    ].join("\n");
    const emptyProj = projectPnpmLockfile(emptyMaps);
    expect(emptyProj).not.toBe(emptyMaps);
    expect(emptyProj).not.toContain("knip");
    expect(emptyProj).toContain("configDependencies:{}");
    expect(emptyProj).toContain("packages: {}");
    expect(emptyProj).toContain("snapshots: {}");

    const cyclicWithDoubleQuotes = [
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    devDependencies:",
      "      knip:",
      "        specifier: ''",
      "        version: 6.56.0",
      "      a:",
      "        specifier: bad'",
      "        version: 1.0.0",
      '      "pkg-a":',
      '        specifier: bad"',
      "        version: 1.0.0   ",
      "packages:",
      "  knip@6.56.0: {}   ",
      "  a@1.0.0: {}",
      "  '@s/z@1.0.0': {}   ",
      '  "pkg-a@1.0.0": {}   ',
      '  "pkg-b@1.0.0": {}',
      "snapshots:",
      "  knip@6.56.0: {}",
      "  a@1.0.0:",
      "    dependencies:",
      "      '@s/z': 1.0.0",
      "  '@s/z@1.0.0': {}   ",
      '  "pkg-a@1.0.0":',
      "    optional:  true",
      "    dependencies:",
      '      "pkg-b": 1.0.0   ',
      '  "pkg-b@1.0.0":',
      "    dependencies:",
      '      "pkg-a": "1.0.0"',
      "",
    ].join("\n");
    const cyclicProj = projectPnpmLockfile(cyclicWithDoubleQuotes);
    expect(cyclicProj).not.toBe(cyclicWithDoubleQuotes);
    expect(cyclicProj).not.toContain("knip");
    expect(cyclicProj).toContain("a@1.0.0");
    expect(cyclicProj).toContain("'@s/z@1.0.0'");
    expect(cyclicProj).toContain('"pkg-a@1.0.0"');
    expect(cyclicProj).toContain('"pkg-b@1.0.0"');
  });

  test.each<[string, string]>([
    ["CRLF line endings", buildLockfileFixture().replace(/\n/gu, "\r\n")],
    [
      "two markers not starting at line 0",
      `lockfileVersion: '9.0'\n---\n${buildLockfileFixture({ includeFirstDoc: false })}\n---\n`,
    ],
    ["indented line before top-level section", `  orphan: true\n${buildLockfileFixture({ includeFirstDoc: false })}`],
    ["top-level key starting with digit", `1bad: true\n${buildLockfileFixture({ includeFirstDoc: false })}`],
    [
      "top-level key without space after colon",
      buildLockfileFixture({ includeFirstDoc: false }).replace("lockfileVersion: '9.0'", "lockfileVersion:'9.0'"),
    ],
    [
      "single-quote length 1 lockfileVersion",
      buildLockfileFixture({ includeFirstDoc: false }).replace("lockfileVersion: '9.0'", "lockfileVersion: '"),
    ],
    [
      "empty single-quoted lockfileVersion",
      buildLockfileFixture({ includeFirstDoc: false }).replace("lockfileVersion: '9.0'", "lockfileVersion: ''"),
    ],
    [
      "unterminated single-quoted lockfileVersion",
      buildLockfileFixture({ includeFirstDoc: false }).replace("lockfileVersion: '9.0'", "lockfileVersion: '9.0"),
    ],
    [
      "unterminated double-quoted lockfileVersion",
      buildLockfileFixture({ includeFirstDoc: false }).replace("lockfileVersion: '9.0'", 'lockfileVersion: "9.0'),
    ],
    ["duplicate lockfileVersion", `lockfileVersion: '9.0'\n${buildLockfileFixture({ includeFirstDoc: false })}`],
    [
      "lockfileVersion with indented body",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "lockfileVersion: '9.0'",
        "lockfileVersion: '9.0'\n  child: 1",
      ),
    ],
    [
      "settings with invalid inline value",
      buildLockfileFixture({ includeFirstDoc: false }).replace("settings:", "settings: nope"),
    ],
    [
      "settings: {} with indented body",
      buildLockfileFixture({ includeFirstDoc: false }).replace("settings:", "settings: {}"),
    ],
    [
      "settings with odd indent",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  autoInstallPeers: true", "   autoInstallPeers: true"),
    ],
    [
      "settings with non-kv line",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  autoInstallPeers: true", "  bareline"),
    ],
    [
      "importers with inline value",
      buildLockfileFixture({ includeFirstDoc: false }).replace("importers:", "importers: {}"),
    ],
    ["duplicate importers section", `${buildLockfileFixture({ includeFirstDoc: false })}\nimporters:\n  .:\n`],
    [
      "missing only importers section",
      buildLockfileFixture({ includeFirstDoc: false }).replace(/\nimporters:[\s\S]*?\npackages:\n/u, "\npackages:\n"),
    ],
    [
      "missing only packages section",
      buildLockfileFixture({ includeFirstDoc: false }).replace(/\npackages:[\s\S]*?\nsnapshots:\n/u, "\nsnapshots:\n"),
    ],
    [
      "importer header with trailing value",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  .:", "  .: {}"),
    ],
    ["importer header without colon", buildLockfileFixture({ includeFirstDoc: false }).replace("  .:", "  bare")],
    [
      "importer line before header",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  .:", "    dependencies:\n  .:"),
    ],
    [
      "importer empty group with trailing text",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  .:", "  .:\n    configDependencies: {} extra"),
    ],
    [
      "importer group without colon",
      buildLockfileFixture({ includeFirstDoc: false }).replace("    devDependencies:", "    bareGroup"),
    ],
    [
      "importer dep without group",
      buildLockfileFixture({ includeFirstDoc: false }).replace("    devDependencies:", "      orphan:"),
    ],
    [
      "importer dep without colon",
      buildLockfileFixture({ includeFirstDoc: false }).replace("      vitest:", "      bareDep"),
    ],
    [
      "importer dep with trailing value",
      buildLockfileFixture({ includeFirstDoc: false }).replace("      vitest:", "      vitest: 5.1.2"),
    ],
    [
      "importer dep missing version at end",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "        version: 5.1.2(vite@8.3.7(jiti@2.7.0)(yaml@2.9.1))\n",
        "",
      ),
    ],
    [
      "importer dep missing version before next dep",
      buildLockfileFixture({ includeFirstDoc: false }).replace("        version: 12.0.0\n", ""),
    ],
    [
      "importer dep missing version before next group",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "        version: 5.1.2(vite@8.3.7(jiti@2.7.0)(yaml@2.9.1))\n",
        "    dependencies: {}\n",
      ),
    ],
    [
      "importer empty quoted version",
      buildLockfileFixture({ includeFirstDoc: false }).replace("        version: 12.0.0", "        version: ''"),
    ],
    [
      "importer field without space after colon",
      buildLockfileFixture({ includeFirstDoc: false }).replace("        version: 12.0.0", "        version:12.0.0"),
    ],
    [
      "importer field with spaces only",
      buildLockfileFixture({ includeFirstDoc: false }).replace("        version: 12.0.0", "        version:   "),
    ],
    [
      "importer field without dep",
      buildLockfileFixture({ includeFirstDoc: false }).replace("      c8:", "        version: 1.0.0"),
    ],
    [
      "importer unknown 8-space field",
      buildLockfileFixture({ includeFirstDoc: false }).replace("        specifier: 5.1.2", "        extra: 5.1.2"),
    ],
    [
      "importer bad quoted version",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "        specifier: 5.1.2",
        '        specifier: "bad\\q"',
      ),
    ],
    [
      "importer invalid single-quoted version",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "        specifier: 5.1.2",
        "        specifier: 'bad'quote'",
      ),
    ],
    [
      "importer unquoted hash in value",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "        specifier: 5.1.2",
        "        specifier: 5.1.2 # comment",
      ),
    ],
    [
      "importer odd indent",
      buildLockfileFixture({ includeFirstDoc: false }).replace("        specifier: 5.1.2", "       specifier: 5.1.2"),
    ],
    [
      "packages with bad inline value",
      buildLockfileFixture({ includeFirstDoc: false }).replace("packages:", "packages: bad"),
    ],
    [
      "packages: {} with indented entries",
      buildLockfileFixture({ includeFirstDoc: false }).replace("packages:", "packages: {}"),
    ],
    ["duplicate packages section", `${buildLockfileFixture({ includeFirstDoc: false })}\npackages: {}\n`],
    [
      "package header without colon",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  yaml@2.9.1:", "  barePkg"),
    ],
    [
      "package header with invalid inline value",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  yaml@2.9.1:", "  yaml@2.9.1: bad"),
    ],
    [
      "package child before first entry",
      buildLockfileFixture({ includeFirstDoc: false }).replace("packages:\n", "packages:\n    resolution: {}\n"),
    ],
    [
      "duplicate package entry",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  yaml@2.9.1:", "  jiti@2.7.0:"),
    ],
    [
      "package key missing version @",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  yaml@2.9.1:", "  yaml:"),
    ],
    ["package key trailing @", buildLockfileFixture({ includeFirstDoc: false }).replace("  yaml@2.9.1:", "  yaml@:")],
    [
      "package single-quoted key without space before value",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "  '@oxc-project/types@0.126.0':",
        "  '@oxc-project/types@0.126.0':bad",
      ),
    ],
    [
      "package child after closed entry",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "  yaml@2.9.1:\n    resolution: {integrity: sha512-yaml-v1}",
        "  yaml@2.9.1: {}\n    resolution: {integrity: sha512-yaml-v1}",
      ),
    ],
    [
      "package child with 10 spaces",
      buildLockfileFixture({ includeFirstDoc: false }).replace("        optional: true", "          optional: true"),
    ],
    [
      "snapshots with bad inline value",
      buildLockfileFixture({ includeFirstDoc: false }).replace("snapshots:", "snapshots: bad"),
    ],
    [
      "snapshots: {} with indented entries",
      buildLockfileFixture({ includeFirstDoc: false }).replace("snapshots:", "snapshots: {}"),
    ],
    ["duplicate snapshots section", `${buildLockfileFixture({ includeFirstDoc: false })}\nsnapshots: {}\n`],
    [
      "snapshot header without colon",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  yaml@2.9.1: {}", "  bareSnap"),
    ],
    [
      "snapshot header with invalid inline value",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  yaml@2.9.1: {}", "  yaml@2.9.1: bad"),
    ],
    [
      "snapshot child before first entry",
      buildLockfileFixture({ includeFirstDoc: false }).replace("snapshots:\n", "snapshots:\n    optional: true\n"),
    ],
    [
      "duplicate snapshot entry",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  yaml@2.9.1: {}", "  jiti@2.7.0: {}"),
    ],
    [
      "snapshot key missing @",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  yaml@2.9.1: {}", "  yaml: {}"),
    ],
    [
      "snapshot child after closed entry",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "  yaml@2.9.1: {}",
        "  yaml@2.9.1: {}\n    optional: true",
      ),
    ],
    [
      "snapshot invalid optional value",
      buildLockfileFixture({ includeFirstDoc: false }).replace("\n    optional: true", "\n    optional: maybe"),
    ],
    [
      "snapshot optional with trailing token",
      buildLockfileFixture({ includeFirstDoc: false }).replace("\n    optional: true", "\n    optional: true extra"),
    ],
    [
      "snapshot 4-space section without colon",
      buildLockfileFixture({ includeFirstDoc: false }).replace("    dependencies:", "    bareSub"),
    ],
    [
      "snapshot dependencies with inline value",
      buildLockfileFixture({ includeFirstDoc: false }).replace("    dependencies:", "    dependencies: bad"),
    ],
    [
      "snapshot 6-space peer item without sub-section",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "\n    optional: true",
        "\n    optional: true\n      - '@types/node'",
      ),
    ],
    [
      "snapshot dep missing value",
      buildLockfileFixture({ includeFirstDoc: false }).replace("      rolldown: 1.0.0", "      rolldown:"),
    ],
    [
      "snapshot dep without space after colon",
      buildLockfileFixture({ includeFirstDoc: false }).replace("      rolldown: 1.0.0", "      rolldown:1.0.0"),
    ],
    [
      "snapshot peer bad list item",
      buildLockfileFixture({ includeFirstDoc: false }).replace("      - '@types/node'", "      not-a-list"),
    ],
    [
      "snapshot peer empty list item",
      buildLockfileFixture({ includeFirstDoc: false }).replace("      - '@types/node'", "      - "),
    ],
    [
      "snapshot 5-space dependency line",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "  test-exclude@7.0.0: {}",
        "  test-exclude@7.0.0:\n    dependencies:\n     test-exclude: 7.0.0",
      ),
    ],
    [
      "snapshot 8-space line",
      buildLockfileFixture({ includeFirstDoc: false }).replace("      rolldown: 1.0.0", "        rolldown: 1.0.0"),
    ],
    ["missing packages section", buildLockfileFixture({ includeFirstDoc: false }).split("\npackages:\n")[0]],
    ["missing snapshots section", buildLockfileFixture({ includeFirstDoc: false }).split("\nsnapshots:\n")[0]],
    [
      "double-quoted bad key escape",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  yaml@2.9.1:", '  "yaml\\x@2.9.1":'),
    ],
    [
      "double-quoted key without space before value",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  yaml@2.9.1:", '  "yaml@2.9.1":bad'),
    ],
    ["CR isolated in first YAML document", buildLockfileFixture().replace("pnpm@12.29.0: {}", "pnpm@12.29.0: {}\r")],
    [
      "top-level importers without space before trailing garbage",
      buildLockfileFixture({ includeFirstDoc: false }).replace("importers:", "importers:bad"),
    ],
    [
      "single-quoted key with leading colon prefix",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  test-exclude@7.0.0:", "  :'test-exclude@7.0.0':"),
    ],
    [
      "double-quoted key with leading colon prefix",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  test-exclude@7.0.0:", '  :"test-exclude@7.0.0":'),
    ],
    [
      "unreached package unquoted key without space before value",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  test-exclude@7.0.0:", "  test-exclude@7.0.0:bad"),
    ],
    [
      "importer 4-space line with embedded empty group pattern",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  .:", "  .:\n    bad    configDependencies: {}"),
    ],
    [
      "importer 10-space line containing valid 8-space field pattern",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "        version: 12.0.0",
        "        version: 12.0.0\n          specifier: 12.0.0",
      ),
    ],
    [
      "importer 8-space field after empty group flushes active dep",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "        version: 5.1.2(vite@8.3.7(jiti@2.7.0)(yaml@2.9.1))",
        "        version: 5.1.2(vite@8.3.7(jiti@2.7.0)(yaml@2.9.1))\n    configDependencies: {}\n        specifier: 9.9.9",
      ),
    ],
    [
      "importer group header before version field fails flush immediately",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "        version: 5.1.2(vite@8.3.7(jiti@2.7.0)(yaml@2.9.1))",
        "    dependencies:\n        version: 5.1.2(vite@8.3.7(jiti@2.7.0)(yaml@2.9.1))",
      ),
    ],
    [
      "package 8-space list item containing 6-space peer pattern",
      buildLockfileFixture({ includeFirstDoc: false }).replace("    hasBin: true", "    hasBin: true\n        - bad"),
    ],
    [
      "snapshot 4-space line containing embedded optional boolean pattern",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "  test-exclude@7.0.0: {}",
        "  test-exclude@7.0.0:\n    foo    optional: true",
      ),
    ],
    [
      "two non-zero markers before valid doc",
      `lockfileVersion: '9.0'\n---\nlockfileVersion: '9.0'\n---\n${buildLockfileFixture({ includeFirstDoc: false })}`,
    ],
    [
      "specifier length-1 single quote",
      buildLockfileFixture({ includeFirstDoc: false }).replace("        specifier: 5.1.2", "        specifier: '"),
    ],
    [
      "specifier unterminated single quote",
      buildLockfileFixture({ includeFirstDoc: false }).replace("        specifier: 5.1.2", "        specifier: 'bad"),
    ],
    [
      "specifier unterminated double quote",
      buildLockfileFixture({ includeFirstDoc: false }).replace("        specifier: 5.1.2", '        specifier: "bad'),
    ],
    [
      "importer header with trailing value before valid header",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  .:", "  .: {}\n  .:"),
    ],
    [
      "importer dep with trailing value before valid dep",
      buildLockfileFixture({ includeFirstDoc: false }).replace("      c8:", "      bad: 1.0.0\n      c8:"),
    ],
    [
      "importer dep missing version before non-empty next group",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "        version: 5.1.2(vite@8.3.7(jiti@2.7.0)(yaml@2.9.1))\n",
        "    dependencies:\n      picomatch:\n        specifier: 4.0.0\n        version: 4.0.0\n",
      ),
    ],
    [
      "unreached package key missing @",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  test-exclude@7.0.0:", "  test-exclude:"),
    ],
    [
      "unreached package key trailing @",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  test-exclude@7.0.0:", "  test-exclude@:"),
    ],
    [
      "unreached duplicate package entry",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "  test-exclude@7.0.0:\n    resolution: {integrity: sha512-test-exclude-v1}",
        "  test-exclude@7.0.0: {}\n  test-exclude@7.0.0: {}",
      ),
    ],
    [
      "unreached snapshot key missing @",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  test-exclude@7.0.0: {}", "  test-exclude: {}"),
    ],
    [
      "unreached snapshot key trailing @",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  test-exclude@7.0.0: {}", "  test-exclude@: {}"),
    ],
    [
      "unreached snapshot invalid inline value",
      buildLockfileFixture({ includeFirstDoc: false }).replace("  test-exclude@7.0.0: {}", "  test-exclude@7.0.0: bad"),
    ],
    [
      "unreached duplicate snapshot entry",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "  test-exclude@7.0.0: {}",
        "  test-exclude@7.0.0: {}\n  test-exclude@7.0.0: {}",
      ),
    ],
    [
      "snapshot unknown 4-space subkey with empty value",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "  test-exclude@7.0.0: {}",
        "  test-exclude@7.0.0:\n    unknownSub:",
      ),
    ],
    [
      "missing snapshot target when package entry exists",
      buildLockfileFixture({ includeFirstDoc: false, missingDepTarget: true }).replace(
        "  '@oxc-project/types@0.126.0':",
        "  '@oxc-project/types@9.9.9': {}\n  '@oxc-project/types@0.126.0':",
      ),
    ],
    [
      "settings with invalid inline value and empty body",
      buildLockfileFixture({ includeFirstDoc: false }).replace(
        "settings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false",
        "settings: bad",
      ),
    ],
    [
      "duplicate valid packages section",
      (() => {
        const raw = buildLockfileFixture({ includeFirstDoc: false });
        const pkgBlock = raw.slice(raw.indexOf("packages:\n"), raw.indexOf("\nsnapshots:\n"));
        return `${raw}\n${pkgBlock}\n`;
      })(),
    ],
    [
      "duplicate valid snapshots section",
      (() => {
        const raw = buildLockfileFixture({ includeFirstDoc: false });
        const snapBlock = raw.slice(raw.indexOf("snapshots:\n"));
        return `${raw}\n${snapBlock}\n`;
      })(),
    ],
  ])("fails closed verbatim on malformed layout: %s", (_label, raw) => {
    expect(projectPnpmLockfile(raw)).toBe(raw);
  });
});

function multiImporterLockfile(): string {
  return [
    "lockfileVersion: '9.0'",
    "",
    "importers:",
    "",
    "  .:",
    "    devDependencies:",
    "      knip:",
    "        specifier: 6.56.0",
    "        version: 6.56.0",
    "      vitest:",
    "        specifier: 5.1.2",
    "        version: 5.1.2(vite@8.3.7)",
    "",
    "  frontend:",
    "    dependencies:",
    "      '@vitejs/plugin-vue':",
    "        specifier: 5.2.4",
    "        version: 5.2.4(vite@8.3.7)(vue@3.5.0)",
    "    devDependencies:",
    "      vitest:",
    "        specifier: 5.1.2",
    "        version: 5.1.2(vite@8.3.7)",
    "",
  ].join("\n");
}

describe("readPnpmImporterEvidence", () => {
  test("returns normalized importer evidence from groups while projection stays verbatim for multiple importers", () => {
    const raw = multiImporterLockfile();
    expect(projectPnpmLockfile(raw)).toBe(raw);
    expect(readPnpmImporterEvidence(raw)).toEqual([
      {
        path: ".",
        dependencies: [
          { name: "knip", specifier: "6.56.0", version: "6.56.0" },
          { name: "vitest", specifier: "5.1.2", version: "5.1.2(vite@8.3.7)" },
        ],
      },
      {
        path: "frontend",
        dependencies: [
          {
            name: "@vitejs/plugin-vue",
            specifier: "5.2.4",
            version: "5.2.4(vite@8.3.7)(vue@3.5.0)",
          },
          { name: "vitest", specifier: "5.1.2", version: "5.1.2(vite@8.3.7)" },
        ],
      },
    ]);
  });

  test("accepts single-document lockfiles and quoted importer headers", () => {
    const raw = [
      "lockfileVersion: '9.0'",
      "",
      "importers:",
      "",
      "  'packages/app':",
      "    devDependencies:",
      "      vitest:",
      '        specifier: "5.1.2"',
      "        version: '5.1.2(vite@8.3.7)'",
      "",
    ].join("\n");
    expect(readPnpmImporterEvidence(raw)).toEqual([
      {
        path: "packages/app",
        dependencies: [{ name: "vitest", specifier: "5.1.2", version: "5.1.2(vite@8.3.7)" }],
      },
    ]);
  });

  test.each<[string, string]>([
    ["empty importers section", "lockfileVersion: '9.0'\nimporters:\n"],
    ["missing importers section", "lockfileVersion: '9.0'\n"],
    [
      "missing lockfileVersion",
      "importers:\n  .:\n    devDependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
    ],
    [
      "duplicate lockfileVersion",
      "lockfileVersion: '9.0'\nlockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
    ],
    [
      "wrong lockfile version",
      "lockfileVersion: '6.0'\nimporters:\n  .:\n    devDependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
    ],
    ["block importers value", "lockfileVersion: '9.0'\nimporters: {}\n"],
    ["empty importer entry", "lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies: {}\n"],
    ["importer header with no entries", "lockfileVersion: '9.0'\nimporters:\n  .:\n"],
    [
      "duplicate importer path",
      "lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n  .:\n    devDependencies:\n      vite:\n        specifier: 8.3.7\n        version: 8.3.7\n",
    ],
    [
      "duplicate dependency name",
      "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    dependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
    ],
    [
      "missing specifier",
      "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    dependencies:\n      vitest:\n        version: 5.1.2\n",
    ],
    [
      "missing version",
      "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    dependencies:\n      vitest:\n        specifier: 5.1.2\n",
    ],
    [
      "duplicate specifier field",
      "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    dependencies:\n      vitest:\n        specifier: 5.1.2\n        specifier: 5.1.2\n        version: 5.1.2\n",
    ],
    [
      "unquoted comment in scalar",
      "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    dependencies:\n      vitest:\n        specifier: 5.1.2 # pin\n        version: 5.1.2\n",
    ],
    [
      "non-normalized importer path",
      "lockfileVersion: '9.0'\nimporters:\n  ./frontend:\n    dependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
    ],
    [
      "parent importer path",
      "lockfileVersion: '9.0'\nimporters:\n  ../frontend:\n    dependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
    ],
    [
      "absolute importer path",
      "lockfileVersion: '9.0'\nimporters:\n  /frontend:\n    dependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
    ],
    [
      "trailing slash importer path",
      "lockfileVersion: '9.0'\nimporters:\n  frontend/:\n    dependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
    ],
    [
      "malformed indentation",
      "lockfileVersion: '9.0'\nimporters:\n  frontend:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
    ],
    [
      "CRLF line endings",
      "lockfileVersion: '9.0'\r\nimporters:\r\n  frontend:\r\n    dependencies:\r\n      vitest:\r\n        specifier: 5.1.2\r\n        version: 5.1.2\r\n",
    ],
    [
      "three yaml documents",
      "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    dependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n---\nlockfileVersion: '9.0'\n---\nlockfileVersion: '9.0'\n",
    ],
    [
      "document end marker",
      "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    dependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n...\n",
    ],
    [
      "duplicate importers section",
      "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\nimporters:\n  frontend:\n    dependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
    ],
    [
      "lockfileVersion with body",
      "lockfileVersion: '9.0'\n  bad: true\nimporters:\n  .:\n    dependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
    ],
    [
      "unknown top-level line",
      "# comment\nlockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
    ],
    [
      "importer body starts without a header",
      "lockfileVersion: '9.0'\nimporters:\n    dependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
    ],
    [
      "duplicate version field",
      "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    dependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n        version: 5.1.2\n",
    ],
    [
      "empty quoted scalar",
      "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    dependencies:\n      vitest:\n        specifier: ''\n        version: 5.1.2\n",
    ],
    [
      "backslash importer path",
      "lockfileVersion: '9.0'\nimporters:\n  front\\end:\n    dependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
    ],
    [
      "importer header with trailing content",
      "lockfileVersion: '9.0'\nimporters:\n  frontend: {}\n    dependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
    ],
  ])("rejects %s", (_label, raw) => {
    expect(readPnpmImporterEvidence(raw)).toBeUndefined();
  });

  test("ignores surrounding lockfile sections and rejects an importers section carrying a value", () => {
    const raw = [
      "lockfileVersion: '9.0'",
      "",
      "settings:",
      "  autoInstallPeers: true",
      "",
      "importers:",
      "",
      "  frontend:",
      "    dependencies:",
      "      vitest:",
      "        specifier: 5.1.2",
      "        version: 5.1.2",
      "",
    ].join("\n");
    expect(readPnpmImporterEvidence(raw)).toEqual([
      { path: "frontend", dependencies: [{ name: "vitest", specifier: "5.1.2", version: "5.1.2" }] },
    ]);
    const withValue = [
      "lockfileVersion: '9.0'",
      "importers: {}",
      "  frontend:",
      "    dependencies:",
      "      vitest:",
      "        specifier: 5.1.2",
      "        version: 5.1.2",
      "",
    ].join("\n");
    expect(readPnpmImporterEvidence(withValue)).toBeUndefined();
  });

  test("accepts a first document before the target document and exact or peer-suffixed resolved versions", () => {
    const raw = [
      "---",
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    dependencies:",
      "      attached:",
      "        specifier: 1.0.0",
      "        version: 1.0.0",
      "---",
      "lockfileVersion: '9.0'",
      "",
      "importers:",
      "",
      "  frontend:",
      "    dependencies:",
      "      exact:",
      "        specifier: 1.0.0",
      "        version: 1.0.0",
      "      peer:",
      "        specifier: 2.0.0",
      "        version: 2.0.0(vite@8.3.7)",
      "",
    ].join("\n");
    expect(readPnpmImporterEvidence(raw)).toEqual([
      {
        path: "frontend",
        dependencies: [
          { name: "exact", specifier: "1.0.0", version: "1.0.0" },
          { name: "peer", specifier: "2.0.0", version: "2.0.0(vite@8.3.7)" },
        ],
      },
    ]);
  });
});
