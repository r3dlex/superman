import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { scanYamlComments } from "../src/core/syntax/yamlScanner.ts";
import { classifyWazaRunEvidence, validateWazaLiveWorkflow } from "../src/gates/wazaLive.ts";
import type { CiProfile } from "../src/templates/ci.ts";
import * as ciTemplates from "../src/templates/ci.ts";
import { lockTemplate } from "../src/templates/lock.ts";
import { DENO_VERSION } from "../src/templates/runtime.ts";
import { loadRuleModuleFromSource, type RuleViolation, runRuleSetOnFiles } from "./support/ruleRunner.ts";

type CiWazaLiveProfile = Record<string, unknown>;
type WazaLiveCiExports = {
  ciProfileErrors: (raw: unknown, lockTools?: Record<string, string>) => string[];
  ciTemplate: (profile: CiProfile) => string;
  requiredChecks: (profile: CiProfile) => { workflow: string; job: string; app: string }[];
  WAZA_LIVE_WORKFLOW: string;
  wazaLiveProfileErrors: (raw: unknown, lockTools?: Record<string, string>) => string[];
  wazaLiveTemplate: (profile: CiWazaLiveProfile, lockTools?: Record<string, string>) => string;
};

function readWazaLiveExports(mod: object): WazaLiveCiExports {
  return mod as WazaLiveCiExports;
}

const { ciProfileErrors, ciTemplate, requiredChecks, WAZA_LIVE_WORKFLOW, wazaLiveProfileErrors, wazaLiveTemplate } =
  readWazaLiveExports(ciTemplates);

const WAZA_PIN = "0.42.5";

const LOCK_TOOLS: Record<string, string> = {
  ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools,
  deno: DENO_VERSION,
  waza: WAZA_PIN,
};

function makeWazaLiveProfile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    os: "linux",
    arch: "x64",
    runsOn: ["self-hosted", "Linux", "X64", "acme-waza-live"],
    runnerGroup: "acme-org/waza-live",
    access: "protected-live-eval",
    nativeInventory: {
      recordedAt: "2026-12-20",
      host: "waza-eval-x64",
      tools: { deno: DENO_VERSION, waza: WAZA_PIN },
    },
    tools: { deno: DENO_VERSION, waza: WAZA_PIN },
    runtimeForm: "compiled",
    operatorSeparation: {
      credentialSeparationVerified: true,
      protectedWriterStorageVerified: true,
      persistentHostLimitsRecorded: true,
    },
    environment: "superman-waza-live",
    workflowDispatch: true,
    scheduleCron: "15 5 * * 0",
    actions: {
      checkout: "a".repeat(40),
      uploadArtifact: "b".repeat(40),
    },
    evalSuites: ["evals/ship/eval.yaml", "evals/adr-rule/eval.yml"],
    credentialSecrets: ["AZURE_OPENAI_API_KEY", "OPENAI_API_KEY"],
    ...overrides,
  };
}

function makeCiProfileWithWazaLive(): Record<string, unknown> {
  const baseRunner = {
    os: "linux",
    arch: "x64",
    runsOn: ["self-hosted", "Linux", "X64", "acme-ci"],
    runnerGroup: "acme-org/ci",
    access: "public-pr-read-only",
    nativeInventory: { recordedAt: "2026-12-20", host: "runner-x64", tools: LOCK_TOOLS },
    tools: { ...LOCK_TOOLS },
  };
  return {
    version: 1,
    repository: "acme/widgets",
    scheduleCron: "17 3 * * *",
    actions: {
      checkout: "a".repeat(40),
      uploadArtifact: "b".repeat(40),
      downloadArtifact: "c".repeat(40),
    },
    profiles: [
      { ...baseRunner, id: "macos-arm64", check: "gates (macos-15)", os: "macos", arch: "arm64" },
      { ...baseRunner, id: "linux-x64", check: "gates (ubuntu-24.04)" },
      { ...baseRunner, id: "linux-arm64", check: "gates (ubuntu-24.04-arm)", arch: "arm64" },
    ],
    cacheWriter: {
      os: "linux",
      arch: "x64",
      runsOn: ["self-hosted", "Linux", "X64", "acme-writer"],
      runnerGroup: "acme-org/writers",
      access: "main-restricted-writer",
      nativeInventory: { recordedAt: "2026-12-20", host: "writer-x64", tools: { deno: DENO_VERSION } },
      tools: { deno: DENO_VERSION },
      runtimeForm: "compiled",
      operatorSeparation: {
        credentialSeparationVerified: true,
        protectedWriterStorageVerified: true,
        persistentHostLimitsRecorded: true,
      },
      environment: "superman-cache-write",
      downloadArtifact: "d".repeat(40),
    },
    wikiLint: {
      os: "linux",
      arch: "arm64",
      runsOn: ["self-hosted", "Linux", "ARM64", "acme-wiki"],
      runnerGroup: "acme-org/wiki-lint",
      access: "restricted-wiki",
      nativeInventory: { recordedAt: "2026-12-20", host: "wiki-arm64", tools: { deno: DENO_VERSION } },
      tools: { deno: DENO_VERSION },
      runtimeForm: "source",
      operatorSeparation: {
        credentialSeparationVerified: true,
        protectedWriterStorageVerified: true,
        persistentHostLimitsRecorded: true,
      },
      environment: "superman-wiki-lint",
      scheduleCron: "30 4 * * 1",
    },
    wazaLive: makeWazaLiveProfile(),
  };
}

async function runSup008(files: Record<string, string>): Promise<{ rule: string; violation: RuleViolation }[]> {
  const code = readFileSync(resolve(".archgate/adrs/SUP-008-tests-through-superman.rules.ts"), "utf8");
  return runRuleSetOnFiles(loadRuleModuleFromSource(code), files);
}

describe("protected live waza run workflow contract", () => {
  test("renders manual/scheduled protected live workflow with exact pin token check, explicit --executor mock, zero YAML comments, and SUP-008 compliance", async () => {
    expect(WAZA_LIVE_WORKFLOW).toBe(".github/workflows/waza-live.yml");
    const liveProfile = makeWazaLiveProfile();
    expect(wazaLiveProfileErrors(liveProfile, LOCK_TOOLS)).toEqual([]);

    const dailyProfile = makeWazaLiveProfile({ scheduleCron: "15 5 * * *" });
    expect(wazaLiveProfileErrors(dailyProfile, LOCK_TOOLS)).toEqual([]);

    const renderedLive = wazaLiveTemplate(liveProfile as unknown as CiWazaLiveProfile, LOCK_TOOLS);
    expect(scanYamlComments(renderedLive)).toEqual([]);
    expect(renderedLive).toContain(
      "    if: github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.executor != 'mock')\n",
    );

    const dispatchOnly = wazaLiveTemplate(
      makeWazaLiveProfile({
        scheduleCron: undefined,
        actions: { checkout: "a".repeat(40) },
      }) as unknown as CiWazaLiveProfile,
    );
    expect(dispatchOnly).toContain("workflow_dispatch:");
    expect(dispatchOnly).not.toContain("schedule:");
    expect(dispatchOnly).toContain("    if: github.event_name == 'workflow_dispatch' && inputs.executor != 'mock'\n");
    expect(dispatchOnly).toContain("actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9");
    expect(validateWazaLiveWorkflow({ yamlText: dispatchOnly })).toEqual({ ok: true, errors: [] });

    const scheduleOnly = wazaLiveTemplate(
      makeWazaLiveProfile({ workflowDispatch: false }) as unknown as CiWazaLiveProfile,
    );
    expect(scheduleOnly).not.toContain("workflow_dispatch:");
    expect(scheduleOnly).not.toContain("waza-mock:");
    expect(scheduleOnly).toContain("schedule:");
    expect(scheduleOnly).toContain(
      "    if: github.event_name == 'schedule' && github.event.schedule == '15 5 * * 0'\n",
    );
    expect(validateWazaLiveWorkflow({ yamlText: scheduleOnly })).toEqual({ ok: true, errors: [] });

    const scheduleUndefinedDispatch = wazaLiveTemplate({
      ...makeWazaLiveProfile(),
      workflowDispatch: undefined,
      scheduleCron: "15 5 * * *",
    } as unknown as CiWazaLiveProfile);
    expect(validateWazaLiveWorkflow({ yamlText: scheduleUndefinedDispatch })).toEqual({ ok: true, errors: [] });

    const minimalValidProfile = makeWazaLiveProfile();
    delete minimalValidProfile.nativeInventory;
    minimalValidProfile.image = { digest: `sha256:${"a".repeat(64)}`, provenance: "https://example.com/attestation" };
    minimalValidProfile.credentialSecrets = ["A", "OPENAI_API_KEY"];
    expect(wazaLiveProfileErrors(minimalValidProfile, LOCK_TOOLS)).toEqual([]);

    const emptyInvToolsProfile = makeWazaLiveProfile();
    delete ((emptyInvToolsProfile.nativeInventory as Record<string, unknown>).tools as Record<string, unknown>).waza;
    expect(wazaLiveProfileErrors(emptyInvToolsProfile, LOCK_TOOLS)).toEqual([]);

    const missingPinProfile = makeWazaLiveProfile();
    delete missingPinProfile.tools;
    const missingPinErrs = wazaLiveProfileErrors(missingPinProfile, LOCK_TOOLS).join("\n");
    expect(missingPinErrs).toContain("ci profile: wazaLive: exact waza pin is required");
    expect(missingPinErrs).not.toContain("is not the reviewed");

    const invalidPinProfile = makeWazaLiveProfile();
    (invalidPinProfile.tools as Record<string, unknown>).waza = "0.42.5$bad";
    const invalidPinErrs = wazaLiveProfileErrors(invalidPinProfile, LOCK_TOOLS).join("\n");
    expect(invalidPinErrs).toContain("ci profile: wazaLive: exact waza pin is required");
    expect(invalidPinErrs).not.toContain("is not the reviewed");

    expect(() =>
      wazaLiveTemplate({
        ...makeWazaLiveProfile(),
        runnerGroup: "acme-org/default",
      } as unknown as CiWazaLiveProfile),
    ).toThrow(/runnerGroup/);
    expect(() =>
      wazaLiveTemplate({
        ...makeWazaLiveProfile(),
        actions: undefined,
      } as unknown as CiWazaLiveProfile),
    ).toThrow(/actions\.checkout/);

    const ciProfile = makeCiProfileWithWazaLive();
    expect(ciProfileErrors(ciProfile, LOCK_TOOLS)).toEqual([]);
    const renderedCi = ciTemplate(ciProfile as unknown as CiProfile);
    expect(scanYamlComments(renderedCi)).toEqual([]);

    const ciProfileWithoutWazaActions = makeCiProfileWithWazaLive();
    delete (ciProfileWithoutWazaActions.wazaLive as Record<string, unknown>).actions;
    expect(ciProfileErrors(ciProfileWithoutWazaActions, LOCK_TOOLS)).toEqual([]);

    const ciProfileWithBadWazaActions = makeCiProfileWithWazaLive();
    (ciProfileWithBadWazaActions.wazaLive as Record<string, unknown>).actions = { checkout: "bad" };
    expect(ciProfileErrors(ciProfileWithBadWazaActions, LOCK_TOOLS).join("\n")).toContain("actions.checkout");

    const ciProfileWithBadWazaSuites = makeCiProfileWithWazaLive();
    (ciProfileWithBadWazaSuites.wazaLive as Record<string, unknown>).evalSuites = [];
    expect(ciProfileErrors(ciProfileWithBadWazaSuites, LOCK_TOOLS).join("\n")).toContain("evalSuites");

    const ciOnlyWazaLiveMissingRunnerGroup = makeCiProfileWithWazaLive();
    delete ciOnlyWazaLiveMissingRunnerGroup.cacheWriter;
    delete ciOnlyWazaLiveMissingRunnerGroup.wikiLint;
    delete (ciOnlyWazaLiveMissingRunnerGroup.profiles as Record<string, unknown>[])[0].runnerGroup;
    expect(() => ciTemplate(ciOnlyWazaLiveMissingRunnerGroup as unknown as CiProfile)).toThrow("invalid runnerGroup");

    expect(
      await runSup008({
        ".github/workflows/superman.yml": renderedCi,
        [WAZA_LIVE_WORKFLOW]: renderedLive,
      }),
    ).toEqual([]);

    const checks = requiredChecks(ciProfile as unknown as CiProfile);
    expect(checks.some((c) => c.workflow === WAZA_LIVE_WORKFLOW || c.job.includes("waza"))).toBe(false);

    expect(renderedCi).not.toContain("waza-live");
    expect(renderedCi).not.toContain("AZURE_OPENAI_API_KEY");
    expect(renderedCi).not.toContain("OPENAI_API_KEY");
    expect(renderedCi).not.toContain("superman-waza-live");

    expect(renderedLive).toContain("workflow_dispatch:");
    expect(renderedLive).toContain("schedule:");
    expect(renderedLive).not.toContain("pull_request");
    expect(renderedLive).not.toContain("push:");
    expect(renderedLive).toContain('environment: "superman-waza-live"');
    expect(renderedLive).not.toContain('*"$SUPERMAN_WAZA_VERSION"*');
    expect(renderedLive).toContain('if [ "$clean" = "$SUPERMAN_WAZA_VERSION" ]; then matched=1; break; fi');

    const contractRes = validateWazaLiveWorkflow({
      yamlText: renderedLive,
      requiredChecks: checks,
      workflowPath: WAZA_LIVE_WORKFLOW,
    });
    expect(contractRes).toEqual({ ok: true, errors: [] });

    const mockSection = renderedLive.slice(renderedLive.indexOf("  waza-mock:"), renderedLive.indexOf("  waza-live:"));
    const liveSection = renderedLive.slice(renderedLive.indexOf("  waza-live:"));
    expect(mockSection).not.toContain("secrets.");
    expect(mockSection).not.toContain("environment:");
    expect(mockSection).toContain("superman-waza-mock-");
    expect(mockSection).toContain(
      'waza run --executor mock "evals/ship/eval.yaml" -o .superman-ci/waza-mock/suite-0.json',
    );
    expect(liveSection).toContain('environment: "superman-waza-live"');
    expect(liveSection).toContain("secrets.AZURE_OPENAI_API_KEY");
    expect(liveSection).toContain("secrets.OPENAI_API_KEY");
    expect(liveSection).toContain("superman-waza-live-");
    expect(liveSection).toContain('waza run "evals/ship/eval.yaml" -o .superman-ci/waza-live/suite-0.json');
    expect(liveSection).not.toContain("--executor mock");
  });

  test.each<[string, (p: Record<string, unknown>) => void, string]>([
    ["non-object profile", () => {}, "wazaLive must be an object"],
    [
      "missing both workflowDispatch and scheduleCron",
      (p) => {
        p.workflowDispatch = false;
        delete p.scheduleCron;
      },
      "manual workflowDispatch or scheduleCron",
    ],
    [
      "non-boolean workflowDispatch",
      (p) => {
        p.workflowDispatch = "yes";
      },
      "workflowDispatch must be a boolean",
    ],
    [
      "forbidden pullRequest trigger",
      (p) => {
        p.pullRequest = true;
      },
      "pull_request",
    ],
    [
      "forbidden pull_request trigger",
      (p) => {
        p.pull_request = true;
      },
      "pull_request",
    ],
    [
      "forbidden pullRequestTarget trigger",
      (p) => {
        p.pullRequestTarget = true;
      },
      "pull_request",
    ],
    [
      "forbidden pull_request_target trigger",
      (p) => {
        p.pull_request_target = true;
      },
      "pull_request",
    ],
    [
      "forbidden push trigger",
      (p) => {
        p.push = true;
      },
      "push",
    ],
    [
      "forbidden mergeBlocking flag",
      (p) => {
        p.mergeBlocking = true;
      },
      "merge-blocking",
    ],
    [
      "forbidden requiredCheck flag",
      (p) => {
        p.requiredCheck = true;
      },
      "merge-blocking",
    ],
    [
      "missing protected environment",
      (p) => {
        p.environment = "";
      },
      "environment",
    ],
    [
      "unsafe characters in protected environment",
      (p) => {
        p.environment = "Bad Env";
      },
      "environment",
    ],
    [
      "reusing superman-cache-write environment",
      (p) => {
        p.environment = "superman-cache-write";
      },
      "environment",
    ],
    [
      "missing waza tool pin",
      (p) => {
        delete (p.tools as Record<string, unknown>).waza;
      },
      "exact waza pin is required",
    ],
    [
      "unsafe waza tool pin",
      (p) => {
        (p.tools as Record<string, unknown>).waza = "0.42.5$bad";
      },
      "exact waza pin is required",
    ],
    [
      "waza pin disagrees with nativeInventory",
      (p) => {
        ((p.nativeInventory as Record<string, unknown>).tools as Record<string, unknown>).waza = "0.40.0";
      },
      "disagrees with nativeInventory",
    ],
    [
      "unreviewed waza pin vs lock",
      (p) => {
        (p.tools as Record<string, unknown>).waza = "0.41.0";
        ((p.nativeInventory as Record<string, unknown>).tools as Record<string, unknown>).waza = "0.41.0";
      },
      `waza 0.41.0 is not the reviewed ${WAZA_PIN}`,
    ],
    [
      "missing actions object when requireActions is true",
      (p) => {
        delete p.actions;
      },
      "actions.checkout",
    ],
    [
      "invalid actions.checkout SHA",
      (p) => {
        p.actions = { checkout: "main" };
      },
      "actions.checkout",
    ],
    [
      "invalid actions.uploadArtifact SHA",
      (p) => {
        p.actions = { checkout: "a".repeat(40), uploadArtifact: "v4" };
      },
      "actions.uploadArtifact",
    ],
    [
      "empty evalSuites",
      (p) => {
        p.evalSuites = [];
      },
      "evalSuites",
    ],
    [
      "unsafe traversal in evalSuites",
      (p) => {
        p.evalSuites = ["../outside/eval.yaml"];
      },
      "evalSuites",
    ],
    [
      "unsafe leading char in evalSuites segment",
      (p) => {
        p.evalSuites = ["evals/$bad/eval.yaml"];
      },
      "evalSuites",
    ],
    [
      "unsafe trailing char in evalSuites segment",
      (p) => {
        p.evalSuites = ["evals/bad$/eval.yaml"];
      },
      "evalSuites",
    ],
    [
      "leading hyphen CLI flag in evalSuites",
      (p) => {
        p.evalSuites = ["-v.yaml"];
      },
      "evalSuites",
    ],
    [
      "dot segment in evalSuites",
      (p) => {
        p.evalSuites = ["./eval.yaml"];
      },
      "evalSuites",
    ],
    [
      "non-yaml extension in evalSuites",
      (p) => {
        p.evalSuites = ["evals/ship/eval.json"];
      },
      "evalSuites",
    ],
    [
      "duplicate entry in evalSuites",
      (p) => {
        p.evalSuites = ["evals/ship/eval.yaml", "evals/ship/eval.yaml"];
      },
      "duplicate evalSuites",
    ],
    [
      "empty credentialSecrets",
      (p) => {
        p.credentialSecrets = [];
      },
      "credentialSecrets",
    ],
    [
      "uppercase prefix with trailing invalid char in credentialSecrets",
      (p) => {
        p.credentialSecrets = ["BAD-SECRET"];
      },
      "credentialSecrets",
    ],
    [
      "lowercase/hyphen in credentialSecrets",
      (p) => {
        p.credentialSecrets = ["bad-secret"];
      },
      "credentialSecrets",
    ],
    [
      "leading digit in credentialSecrets",
      (p) => {
        p.credentialSecrets = ["1BAD_KEY"];
      },
      "credentialSecrets",
    ],
    [
      "forbidden GITHUB_TOKEN in credentialSecrets",
      (p) => {
        p.credentialSecrets = ["GITHUB_TOKEN"];
      },
      "credentialSecrets",
    ],
    [
      "forbidden GH_TOKEN in credentialSecrets",
      (p) => {
        p.credentialSecrets = ["GH_TOKEN"];
      },
      "credentialSecrets",
    ],
    [
      "forbidden NPM_TOKEN in credentialSecrets",
      (p) => {
        p.credentialSecrets = ["NPM_TOKEN"];
      },
      "credentialSecrets",
    ],
    [
      "forbidden NODE_AUTH_TOKEN in credentialSecrets",
      (p) => {
        p.credentialSecrets = ["NODE_AUTH_TOKEN"];
      },
      "credentialSecrets",
    ],
    [
      "forbidden SUPERMAN_APP_PRIVATE_KEY in credentialSecrets",
      (p) => {
        p.credentialSecrets = ["SUPERMAN_APP_PRIVATE_KEY"];
      },
      "credentialSecrets",
    ],
    [
      "forbidden cache-writer secret in credentialSecrets",
      (p) => {
        p.credentialSecrets = ["SUPERMAN_REMOTE_CACHE_SIGNING_KEY"];
      },
      "credentialSecrets",
    ],
    [
      "forbidden custom SUPERMAN_ secret in credentialSecrets",
      (p) => {
        p.credentialSecrets = ["SUPERMAN_INTERNAL_KEY"];
      },
      "credentialSecrets",
    ],
    [
      "duplicate entry in credentialSecrets",
      (p) => {
        p.credentialSecrets = ["OPENAI_API_KEY", "OPENAI_API_KEY"];
      },
      "duplicate credentialSecrets",
    ],
    [
      "invalid scheduleCron",
      (p) => {
        p.scheduleCron = "every-hour";
      },
      "scheduleCron",
    ],
    [
      "hosted runner label",
      (p) => {
        p.runsOn = ["self-hosted", "ubuntu-latest"];
      },
      "hosted label",
    ],
    [
      "default runnerGroup",
      (p) => {
        p.runnerGroup = "acme-org/default";
      },
      "default runnerGroup",
    ],
  ])("wazaLiveProfileErrors refuses %s", (label, mutate, expected) => {
    if (label === "non-object profile") {
      expect(wazaLiveProfileErrors(null, LOCK_TOOLS).join("\n")).toContain(expected);
      return;
    }
    const candidate = makeWazaLiveProfile();
    mutate(candidate);
    expect(wazaLiveProfileErrors(candidate, LOCK_TOOLS).join("\n")).toContain(expected);
    expect(() => wazaLiveTemplate(candidate as unknown as CiWazaLiveProfile, LOCK_TOOLS)).toThrow();
  });

  test("ciProfileErrors refuses wazaLive route or environment collisions with PR profiles, cacheWriter, or wikiLint", () => {
    const collidePr = makeCiProfileWithWazaLive();
    (collidePr.wazaLive as Record<string, unknown>).runnerGroup = "acme-org/ci";
    expect(ciProfileErrors(collidePr, LOCK_TOOLS).join("\n")).toContain(
      "wazaLive: route must be isolated from untrusted project execution profiles",
    );

    const collideWriter = makeCiProfileWithWazaLive();
    (collideWriter.wazaLive as Record<string, unknown>).runnerGroup = "acme-org/writers";
    expect(ciProfileErrors(collideWriter, LOCK_TOOLS).join("\n")).toContain(
      "wazaLive: route must be isolated from cacheWriter",
    );

    const collideWiki = makeCiProfileWithWazaLive();
    (collideWiki.wazaLive as Record<string, unknown>).runnerGroup = "acme-org/wiki-lint";
    expect(ciProfileErrors(collideWiki, LOCK_TOOLS).join("\n")).toContain(
      "wazaLive: route must be isolated from wikiLint",
    );

    const collideWikiEnv = makeCiProfileWithWazaLive();
    (collideWikiEnv.wazaLive as Record<string, unknown>).environment = "superman-wiki-lint";
    expect(ciProfileErrors(collideWikiEnv, LOCK_TOOLS).join("\n")).toContain(
      "wazaLive: environment must be isolated from wikiLint",
    );
  });

  test("validateWazaLiveWorkflow enforces unconditional live protected environment, top-level/step secret detection, harness-runtime & merge-blocking prohibitions, and inherited mock-job isolation", () => {
    const validYaml = wazaLiveTemplate(makeWazaLiveProfile() as unknown as CiWazaLiveProfile);

    const envObjectForm = validYaml.replace(
      '    environment: "superman-waza-live"\n',
      '    environment:\n      name: "superman-waza-live"\n',
    );
    expect(validateWazaLiveWorkflow({ yamlText: envObjectForm })).toEqual({ ok: true, errors: [] });

    const nonSecretWordOnMock = validYaml.replace(
      '      SUPERMAN_WAZA_EXECUTION_MODE: "mock"\n',
      `      SUPERMAN_WAZA_EXECUTION_MODE: "mock"\n      HARNESS_NOTE: "${"$"}{{ env.my_secrets_dir }}"\n`,
    );
    expect(validateWazaLiveWorkflow({ yamlText: nonSecretWordOnMock })).toEqual({ ok: true, errors: [] });

    const sameModeSharedArtifact = [
      "name: waza-live",
      "on:",
      "  schedule:",
      '    - cron: "15 5 * * 0"',
      "jobs:",
      "  waza-live-a:",
      '    environment: "superman-waza-live"',
      "    runs-on: [self-hosted, Linux, X64, acme-waza-live]",
      "    steps:",
      "      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
      "        with:",
      '          name: "shared-live-artifact"',
      "  waza-live-b:",
      '    environment: "superman-waza-live"',
      "    runs-on: [self-hosted, Linux, X64, acme-waza-live]",
      "    steps:",
      "      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
      "        with:",
      '          name: "shared-live-artifact"',
      "",
    ].join("\n");
    expect(validateWazaLiveWorkflow({ yamlText: sameModeSharedArtifact })).toEqual({ ok: true, errors: [] });

    for (const check of [
      { workflow: WAZA_LIVE_WORKFLOW, job: "custom-eval", app: "github-actions" },
      { workflow: ".github/workflows/other.yml", job: "WAZA-LIVE", app: "github-actions" },
      { workflow: ".github/workflows/other.yml", job: "WAZA-MOCK", app: "github-actions" },
    ]) {
      const res = validateWazaLiveWorkflow({
        yamlText: validYaml,
        requiredChecks: [check],
        workflowPath: WAZA_LIVE_WORKFLOW,
      });
      expect(res.ok).toBe(false);
      expect(res.errors.join("\n")).toContain("required merge check");
    }

    const customPathRes = validateWazaLiveWorkflow({
      yamlText: validYaml,
      requiredChecks: [{ workflow: ".github/workflows/custom-waza.yml", job: "eval-job", app: "github-actions" }],
      workflowPath: ".github/workflows/custom-waza.yml",
    });
    expect(customPathRes.ok).toBe(false);
    expect(customPathRes.errors.join("\n")).toContain("required merge check");

    const malformedRes = validateWazaLiveWorkflow({ yamlText: "[\n" });
    expect(malformedRes.ok).toBe(false);
    expect(malformedRes.errors).toContain("live waza run workflow YAML is malformed");

    const stepEdgeCasesWorkflow = [
      "name: waza-live",
      "on:",
      "  schedule:",
      '    - cron: "15 5 * * 0"',
      "jobs:",
      "  Waza-Mock-Smoke:",
      "    runs-on: [self-hosted, Linux, X64, acme-waza-live]",
      "    steps:",
      "      - null",
      "      - uses: actions/download-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
      "        with:",
      '          name: "shared-live-only-artifact"',
      "      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
      "      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
      "        with: {}",
      "  waza-live:",
      '    environment: "superman-waza-live"',
      "    runs-on: [self-hosted, Linux, X64, acme-waza-live]",
      "    steps:",
      "      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
      "      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
      "        with:",
      '          name: "shared-live-only-artifact"',
      "",
    ].join("\n");
    expect(validateWazaLiveWorkflow({ yamlText: stepEdgeCasesWorkflow })).toEqual({ ok: true, errors: [] });

    const mockByJobNameOnlyWithSecrets = [
      "name: waza-live",
      "on:",
      "  schedule:",
      '    - cron: "15 5 * * 0"',
      "jobs:",
      "  Waza-Mock-Smoke:",
      "    secrets: inherit",
      "    runs-on: [self-hosted, Linux, X64, acme-waza-live]",
      "    steps:",
      '      - run: echo "hi"',
      "",
    ].join("\n");
    expect(validateWazaLiveWorkflow({ yamlText: mockByJobNameOnlyWithSecrets }).errors).toContain(
      "job Waza-Mock-Smoke: mock waza run job must not receive model or provider secrets",
    );
    expect(validateWazaLiveWorkflow({ yamlText: "name: x\njobs:\n  a:\n    runs-on: self-hosted\n" }).errors).toContain(
      "live waza run workflow must declare workflow_dispatch or schedule triggers",
    );
    expect(validateWazaLiveWorkflow({ yamlText: "name: x\non:\n  schedule:\njobs: {}\n" }).errors).toContain(
      "live waza run workflow must declare at least one job",
    );
    expect(validateWazaLiveWorkflow({ yamlText: "name: x\non:\n  schedule:\njobs:\n  bad: 123\n" }).errors).toContain(
      "live waza run workflow job bad must be an object",
    );

    const withPrTrigger = validYaml.replace("on:\n", "on:\n  pull_request:\n");
    expect(validateWazaLiveWorkflow({ yamlText: withPrTrigger }).errors.join("\n")).toContain("pull_request");

    const topLevelSecret = validYaml.replace(
      "permissions:\n",
      `env:\n  GLOBAL_KEY: "${"$"}{{ secrets.OPENAI_API_KEY }}"\npermissions:\n`,
    );
    expect(validateWazaLiveWorkflow({ yamlText: topLevelSecret }).errors).toContain(
      "live waza run workflow must not expose secrets in workflow-level env",
    );

    const topLevelBlocking = validYaml.replace(
      "permissions:\n",
      'env:\n  SUPERMAN_WAZA_MERGE_BLOCKING: " true "\npermissions:\n',
    );
    expect(validateWazaLiveWorkflow({ yamlText: topLevelBlocking }).errors).toContain(
      "live waza run workflow must not claim merge-blocking authority",
    );

    const topLevelHarness = validYaml.replace(
      "permissions:\n",
      "env:\n  SUPERMAN_WAZA_HARNESS_RUNTIME_EVIDENCE: true\npermissions:\n",
    );
    expect(validateWazaLiveWorkflow({ yamlText: topLevelHarness }).errors).toContain(
      "live waza run workflow must not claim live Harness runtime evidence",
    );

    const jobLevelBlocking = validYaml.replace(
      '      SUPERMAN_WAZA_MERGE_BLOCKING: "false"\n',
      '      SUPERMAN_WAZA_MERGE_BLOCKING: " true "\n',
    );
    expect(validateWazaLiveWorkflow({ yamlText: jobLevelBlocking }).errors.join("\n")).toContain(
      "must not claim merge-blocking authority",
    );

    const jobLevelHarness = validYaml.replace(
      '      SUPERMAN_WAZA_HARNESS_RUNTIME_EVIDENCE: "false"\n',
      '      SUPERMAN_WAZA_HARNESS_RUNTIME_EVIDENCE: " true "\n',
    );
    expect(validateWazaLiveWorkflow({ yamlText: jobLevelHarness }).errors).toContain(
      "job waza-live: waza run job must not claim live Harness runtime evidence",
    );

    const topLevelInheritedMockAgent = validYaml
      .replace("permissions:\n", 'env:\n  SUPERMAN_WAZA_AGENT_EVIDENCE: "true"\npermissions:\n')
      .replace('      SUPERMAN_WAZA_AGENT_EVIDENCE: "false"\n', "");
    expect(validateWazaLiveWorkflow({ yamlText: topLevelInheritedMockAgent }).errors).toContain(
      "job waza-mock: mock waza run job must not claim agent execution evidence",
    );

    const liveNoSecretsNoEnv = [
      "name: waza-live",
      "on:",
      "  schedule:",
      '    - cron: "15 5 * * 0"',
      "jobs:",
      "  waza-live:",
      "    runs-on: [self-hosted, Linux, X64, acme-waza-live]",
      "    steps:",
      '      - run: waza run "evals/ship/eval.yaml"',
      "",
    ].join("\n");
    expect(validateWazaLiveWorkflow({ yamlText: liveNoSecretsNoEnv }).errors).toContain(
      "job waza-live: live waza run job must declare a protected environment",
    );

    for (const secretExpr of [
      `${"$"}{{secrets}}`,
      `${"$"}{{ secrets.OPENAI_API_KEY }}`,
      `${"$"}{{ SECRETS['OPENAI_API_KEY'] }}`,
      `${"$"}{{ toJSON(secrets) }}`,
      `${"$"}{{\nsecrets.OPENAI_API_KEY\n}}`,
    ]) {
      const secretInMockSteps = validYaml.replace(
        '      - name: "Run Waza mock wiring check"\n',
        `      - name: "Leak in step"\n        env:\n          LEAKED: |\n            ${secretExpr.replaceAll("\n", "\n            ")}\n        run: echo "check"\n      - name: "Run Waza mock wiring check"\n`,
      );
      expect(validateWazaLiveWorkflow({ yamlText: secretInMockSteps }).errors.join("\n")).toContain(
        "mock waza run job must not receive model or provider secrets",
      );
    }

    const jobSecretsInheritInMock = validYaml.replace("  waza-mock:\n", "  Waza-Mock:\n    secrets: inherit\n");
    expect(validateWazaLiveWorkflow({ yamlText: jobSecretsInheritInMock }).errors.join("\n")).toContain(
      "mock waza run job must not receive model or provider secrets",
    );

    for (const badAgentVal of ["true", '" true "']) {
      const mockClaimsAgent = validYaml
        .replace("  waza-mock:\n", "  wiring-check:\n")
        .replace('      SUPERMAN_WAZA_EXECUTION_MODE: "mock"\n', '      SUPERMAN_WAZA_EXECUTION_MODE: "MOCK"\n')
        .replace(
          '      SUPERMAN_WAZA_AGENT_EVIDENCE: "false"\n',
          `      SUPERMAN_WAZA_AGENT_EVIDENCE: ${badAgentVal}\n`,
        );
      expect(validateWazaLiveWorkflow({ yamlText: mockClaimsAgent }).errors.join("\n")).toContain(
        "must not claim agent execution evidence",
      );
    }

    const sharedArtifact = validYaml.replace("superman-waza-mock-", "superman-waza-live-");
    expect(validateWazaLiveWorkflow({ yamlText: sharedArtifact }).errors.join("\n")).toContain(
      "cannot mix mock and live waza run results",
    );

    const mixedCaseUploadArtifact = validYaml
      .replace("actions/upload-artifact@", "Actions/Upload-Artifact@")
      .replace("superman-waza-mock-", "superman-waza-live-");
    expect(validateWazaLiveWorkflow({ yamlText: mixedCaseUploadArtifact }).errors.join("\n")).toContain(
      "cannot mix mock and live waza run results",
    );

    const inheritedTopMockModeWithLiveOverride = [
      "name: waza-live",
      "on:",
      "  schedule:",
      '    - cron: "15 5 * * 0"',
      "env:",
      '  SUPERMAN_WAZA_EXECUTION_MODE: " mock "',
      "jobs:",
      "  wiring-smoke:",
      "    runs-on: [self-hosted, Linux, X64, acme-waza-live]",
      "    steps:",
      '      - run: echo "ok"',
      "  live-eval:",
      '    environment: "superman-waza-live"',
      "    env:",
      '      SUPERMAN_WAZA_EXECUTION_MODE: "live"',
      "    runs-on: [self-hosted, Linux, X64, acme-waza-live]",
      "    steps:",
      '      - run: echo "live"',
      "",
    ].join("\n");
    expect(validateWazaLiveWorkflow({ yamlText: inheritedTopMockModeWithLiveOverride })).toEqual({
      ok: true,
      errors: [],
    });

    const inheritedTopMockModeLeaksSecrets = [
      "name: waza-live",
      "on:",
      "  schedule:",
      '    - cron: "15 5 * * 0"',
      "env:",
      '  SUPERMAN_WAZA_EXECUTION_MODE: " mock "',
      "jobs:",
      "  wiring-smoke:",
      "    secrets: inherit",
      "    runs-on: [self-hosted, Linux, X64, acme-waza-live]",
      "    steps:",
      '      - run: echo "leak"',
      "",
    ].join("\n");
    expect(validateWazaLiveWorkflow({ yamlText: inheritedTopMockModeLeaksSecrets }).errors).toContain(
      "job wiring-smoke: mock waza run job must not receive model or provider secrets",
    );

    const stepEnvBlockingWithoutJobEnv = [
      "name: waza-live",
      "on:",
      "  schedule:",
      '    - cron: "15 5 * * 0"',
      "jobs:",
      "  waza-live:",
      '    environment: "superman-waza-live"',
      "    runs-on: [self-hosted, Linux, X64, acme-waza-live]",
      "    steps:",
      "      - env:",
      '          SUPERMAN_WAZA_MERGE_BLOCKING: " true "',
      '        run: echo "bad"',
      "",
    ].join("\n");
    expect(validateWazaLiveWorkflow({ yamlText: stepEnvBlockingWithoutJobEnv }).errors).toContain(
      "job waza-live: waza run job must not claim merge-blocking authority",
    );

    const stepEnvHarnessOverride = validYaml.replace(
      '      - name: "Run protected live Waza evaluation"\n        env:\n',
      '      - name: "Run protected live Waza evaluation"\n        env:\n          SUPERMAN_WAZA_HARNESS_RUNTIME_EVIDENCE: " true "\n',
    );
    expect(validateWazaLiveWorkflow({ yamlText: stepEnvHarnessOverride }).errors).toContain(
      "job waza-live: waza run job must not claim live Harness runtime evidence",
    );

    const stepEnvMockAgentOverride = validYaml.replace(
      '      - name: "Run Waza mock wiring check"\n',
      '      - name: "Run Waza mock wiring check"\n        env:\n          SUPERMAN_WAZA_AGENT_EVIDENCE: " true "\n',
    );
    expect(validateWazaLiveWorkflow({ yamlText: stepEnvMockAgentOverride }).errors).toContain(
      "job waza-mock: mock waza run job must not claim agent execution evidence",
    );

    const stepEnvMockModeOnSecretJob = validYaml.replace(
      '      - name: "Run protected live Waza evaluation"\n        env:\n',
      '      - name: "Run protected live Waza evaluation"\n        env:\n          SUPERMAN_WAZA_EXECUTION_MODE: " mock "\n',
    );
    const stepMockErrs = validateWazaLiveWorkflow({ yamlText: stepEnvMockModeOnSecretJob }).errors;
    expect(stepMockErrs).toContain("job waza-live: mock waza run job must not receive model or provider secrets");
    expect(stepMockErrs).toContain("job waza-live: mock waza run job must not claim agent execution evidence");

    const stepEnvMockCollidesWithLiveArtifact = [
      "name: waza-live",
      "on:",
      "  schedule:",
      '    - cron: "15 5 * * 0"',
      "jobs:",
      "  live-a:",
      '    environment: "superman-waza-live"',
      "    runs-on: [self-hosted, Linux, X64, acme-waza-live]",
      "    steps:",
      "      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
      "        with:",
      '          name: "shared-eval-report"',
      "  step-mock-b:",
      "    runs-on: [self-hosted, Linux, X64, acme-waza-live]",
      "    steps:",
      "      - env:",
      '          SUPERMAN_WAZA_EXECUTION_MODE: "mock"',
      '        run: echo "mock"',
      "      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
      "        with:",
      '          name: "shared-eval-report"',
      "",
    ].join("\n");
    expect(validateWazaLiveWorkflow({ yamlText: stepEnvMockCollidesWithLiveArtifact }).errors).toContain(
      "artifact shared-eval-report cannot mix mock and live waza run results",
    );
  });
});

describe("distinct mock-run vs live model-backed waza run evidence classification", () => {
  test("classifies mock runs distinctly across case-insensitive executor fields and refuses presenting mock runs as agent execution evidence", () => {
    const mockReport = {
      suite: "ship-eval",
      executor: "Mock",
      passed: true,
      tasks: [{ name: "ship-preconditions", status: "pass", executor: "MOCK" }],
    };

    const mockClassified = classifyWazaRunEvidence({ report: mockReport });
    expect(mockClassified).toEqual({
      ok: true,
      executionMode: "mock",
      executor: "mock",
      evidenceClass: "mock-wiring-only",
      countsAsAgentEvidence: false,
      countsAsHarnessRuntimeEvidence: false,
      mergeBlocking: false,
      evaluatedTasks: 1,
    });

    const executionModeMock = classifyWazaRunEvidence({
      report: {
        suite: "ship-eval",
        executor: "openai",
        executionMode: "MOCK",
        passed: true,
        tasks: [{ id: "t1", status: "pass" }],
      },
    });
    expect(executionModeMock).toMatchObject({ ok: true, executionMode: "mock", countsAsAgentEvidence: false });

    const topEvalExecutorMock = classifyWazaRunEvidence({
      report: {
        suite: "ship-eval",
        executor: "openai",
        passed: true,
        tasks: [{ id: "t1", status: "pass" }],
      },
      evalConfig: { executor: "Mock" },
    });
    expect(topEvalExecutorMock).toMatchObject({ ok: true, executionMode: "mock", countsAsAgentEvidence: false });

    for (const paddedMockReport of [
      { suite: "ship-eval", executor: " mock ", passed: true, tasks: [{ id: "t1", status: "pass" }] },
      {
        suite: "ship-eval",
        executor: "openai",
        executionMode: " MOCK ",
        passed: true,
        tasks: [{ id: "t1", status: "pass" }],
      },
      {
        suite: "ship-eval",
        executor: "openai",
        passed: true,
        tasks: [{ id: "t1", status: "pass", executor: " mock " }],
      },
    ]) {
      expect(classifyWazaRunEvidence({ report: paddedMockReport })).toMatchObject({
        ok: true,
        executionMode: "mock",
        countsAsAgentEvidence: false,
      });
    }
    expect(
      classifyWazaRunEvidence({
        report: { suite: "ship-eval", executor: "openai", passed: true, tasks: [{ id: "t1", status: "pass" }] },
        evalConfig: { executor: " mock " },
      }),
    ).toMatchObject({ ok: true, executionMode: "mock", countsAsAgentEvidence: false });

    for (const badInput of [
      { report: mockReport, claimedAgentEvidence: true },
      { report: { ...mockReport, countsAsAgentEvidence: true } },
      { report: { ...mockReport, countsAsAgentEvidence: " true " } },
      { report: { ...mockReport, evidenceClass: "LIVE-MODEL-EVALUATION" } },
      { report: { ...mockReport, evidenceClass: " live-model-evaluation " } },
      { report: { ...mockReport, evidenceClass: "Agent-Execution" } },
      { report: { ...mockReport, evidenceClass: " agent-execution " } },
      {
        report: {
          suite: "ship-eval",
          executor: "copilot-sdk",
          countsAsAgentEvidence: true,
          passed: true,
          tasks: [{ id: "ship-preconditions", status: "pass" }],
        },
        evalConfig: { config: { executor: "MOCK" } },
      },
      {
        report: {
          suite: "ship-eval",
          executor: "openai",
          passed: true,
          tasks: [
            { id: "t1", status: "pass", executor: "openai" },
            { id: "t2", status: "pass", executor: "Mock" },
          ],
        },
        claimedAgentEvidence: true,
      },
    ]) {
      const res = classifyWazaRunEvidence(badInput);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toContain("mock waza run results cannot be reported as agent execution evidence");
    }
  });

  test("classifies live model runs as non-blocking model evaluation evidence and rejects malformed, failing, harness-claiming, or blocking reports", () => {
    const liveClassified = classifyWazaRunEvidence({
      report: {
        suite: "ship-eval",
        executor: "azure-openai",
        passed: true,
        tasks: [
          { id: "ship-preconditions", status: "pass" },
          { id: "ship-gates", status: "pass" },
        ],
      },
      claimedAgentEvidence: true,
    });
    expect(liveClassified).toEqual({
      ok: true,
      executionMode: "live",
      executor: "azure-openai",
      evidenceClass: "live-model-evaluation",
      countsAsAgentEvidence: true,
      countsAsHarnessRuntimeEvidence: false,
      mergeBlocking: false,
      evaluatedTasks: 2,
    });

    expect(classifyWazaRunEvidence({ report: null })).toEqual({
      ok: false,
      reason: "waza run report must be a JSON object",
    });
    expect(classifyWazaRunEvidence({ report: { passed: true, tasks: [{ id: "t1", status: "pass" }] } })).toEqual({
      ok: false,
      reason: "waza run report is missing executor identity",
    });
    expect(
      classifyWazaRunEvidence({ report: { executor: "openai", passed: false, tasks: [{ id: "t1", status: "pass" }] } }),
    ).toEqual({
      ok: false,
      reason: "waza run report did not pass",
    });
    expect(classifyWazaRunEvidence({ report: { executor: "openai", passed: true, tasks: "not-array" } })).toEqual({
      ok: false,
      reason: "waza run report evaluated zero tasks",
    });
    expect(classifyWazaRunEvidence({ report: { executor: "openai", passed: true, tasks: [] } })).toEqual({
      ok: false,
      reason: "waza run report evaluated zero tasks",
    });
    expect(classifyWazaRunEvidence({ report: { executor: "openai", passed: true, tasks: [null] } })).toEqual({
      ok: false,
      reason: "waza run report contains a failing or malformed task entry",
    });
    expect(
      classifyWazaRunEvidence({ report: { executor: "openai", passed: true, tasks: [{ status: "pass" }] } }),
    ).toEqual({
      ok: false,
      reason: "waza run report contains a failing or malformed task entry",
    });
    expect(
      classifyWazaRunEvidence({
        report: { executor: "openai", passed: true, tasks: [{ id: "t1", status: "fail" }] },
      }),
    ).toEqual({
      ok: false,
      reason: "waza run report contains a failing or malformed task entry",
    });
    expect(
      classifyWazaRunEvidence({
        report: { executor: "openai", mergeBlocking: " true ", passed: true, tasks: [{ id: "t1", status: "pass" }] },
      }),
    ).toEqual({
      ok: false,
      reason: "waza run evaluations cannot carry merge-blocking authority",
    });
    expect(
      classifyWazaRunEvidence({
        report: {
          executor: "openai",
          countsAsHarnessRuntimeEvidence: " true ",
          passed: true,
          tasks: [{ id: "t1", status: "pass" }],
        },
      }),
    ).toEqual({
      ok: false,
      reason: "waza run evaluations cannot claim live Harness runtime evidence",
    });
  });
});
