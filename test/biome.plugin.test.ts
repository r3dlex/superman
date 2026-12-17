import { expect, test } from "vitest";
import type {
  BiomeCommentPiece,
  BiomeDiagnosticSeverity,
  BiomePluginRuntime,
  BiomeSyntaxElement,
  BiomeSyntaxToken,
} from "../src/biome/no-comments.ts";

type RecordedDiagnostic = {
  element: BiomeCommentPiece;
  severity: BiomeDiagnosticSeverity;
  message: string;
};

async function importPluginModule() {
  try {
    return await import("../src/biome/no-comments.ts");
  } catch (error) {
    expect.fail(`Failed to load src/biome/no-comments.ts: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function makeToken(
  leading: readonly BiomeCommentPiece[] = [],
  trailing: readonly BiomeCommentPiece[] = [],
): BiomeSyntaxToken {
  return {
    leadingComments: () => leading,
    trailingComments: () => trailing,
  };
}

function makeFakeRuntime(): {
  runtime: BiomePluginRuntime;
  queriedKinds: string[][];
  diagnostics: RecordedDiagnostic[];
} {
  const queriedKinds: string[][] = [];
  const diagnostics: RecordedDiagnostic[] = [];
  const runtime: BiomePluginRuntime = {
    ast(...kinds: readonly string[]) {
      queriedKinds.push([...kinds]);
      return { kinds };
    },
    defineRule<TRule>(rule: TRule): TRule {
      return rule;
    },
    registerDiagnostic(element: BiomeCommentPiece, severity: BiomeDiagnosticSeverity, message: string) {
      diagnostics.push({ element, severity, message });
    },
  };
  return { runtime, queriedKinds, diagnostics };
}

test("NO_COMMENTS_MESSAGE includes rule identity and every comment-policy destination", async () => {
  const { NO_COMMENTS_MESSAGE } = await importPluginModule();
  expect(NO_COMMENTS_MESSAGE).toContain("no-comments");
  expect(NO_COMMENTS_MESSAGE).toContain("name or type");
  expect(NO_COMMENTS_MESSAGE).toContain("behavior test");
  expect(NO_COMMENTS_MESSAGE).toContain("GLOSSARY.md");
  expect(NO_COMMENTS_MESSAGE).toContain("why ADR");
  expect(NO_COMMENTS_MESSAGE).toContain("docs/adr/");
  expect(NO_COMMENTS_MESSAGE).toContain("workaround ADR");
  expect(NO_COMMENTS_MESSAGE).toContain(".archgate/adrs/WRK-*.md");
});

test("COMMENT_ROOT_KINDS covers modules, scripts, and TypeScript declaration modules", async () => {
  const { COMMENT_ROOT_KINDS } = await importPluginModule();
  expect(COMMENT_ROOT_KINDS).toEqual(["JS_MODULE", "JS_SCRIPT", "TS_DECLARATION_MODULE"]);
});

test("reportTokenComments registers leading and trailing comments at information severity", async () => {
  const { NO_COMMENTS_MESSAGE, reportTokenComments } = await importPluginModule();
  const first = { id: "leading-1" };
  const second = { id: "leading-2" };
  const third = { id: "trailing-1" };
  const recorded: RecordedDiagnostic[] = [];
  const register = (element: BiomeCommentPiece, severity: BiomeDiagnosticSeverity, message: string) => {
    recorded.push({ element, severity, message });
  };

  reportTokenComments(makeToken([first, second], [third]), register);
  reportTokenComments(makeToken(), register);

  expect(recorded).toEqual([
    { element: first, severity: "information", message: NO_COMMENTS_MESSAGE },
    { element: second, severity: "information", message: NO_COMMENTS_MESSAGE },
    { element: third, severity: "information", message: NO_COMMENTS_MESSAGE },
  ]);
});

test("reportSubtreeComments walks nested syntax nodes in document order and reports leaf token comments only", async () => {
  const { reportSubtreeComments } = await importPluginModule();
  const first = { id: "first" };
  const second = { id: "second" };
  const third = { id: "third" };
  const recorded: RecordedDiagnostic[] = [];
  const register = (element: BiomeCommentPiece, severity: BiomeDiagnosticSeverity, message: string) => {
    recorded.push({ element, severity, message });
  };

  const root: BiomeSyntaxElement = {
    childrenWithTokens: () => [
      {
        childrenWithTokens: () => [makeToken([first]), makeToken([], [second])],
      },
      makeToken([third]),
    ],
  };

  reportSubtreeComments(root, register);

  expect(recorded.map((entry) => entry.element)).toEqual([first, second, third]);
});

test("createNoCommentsRule queries all three root kinds and reports subtree comments through the runtime", async () => {
  const { createNoCommentsRule, NO_COMMENTS_MESSAGE } = await importPluginModule();
  const fake = makeFakeRuntime();
  const comment = { id: "doc" };
  const rule = createNoCommentsRule(fake.runtime);

  expect(fake.queriedKinds).toEqual([["JS_MODULE", "JS_SCRIPT", "TS_DECLARATION_MODULE"]]);
  expect(rule.query).toEqual({ kinds: ["JS_MODULE", "JS_SCRIPT", "TS_DECLARATION_MODULE"] });

  rule.run({
    childrenWithTokens: () => [makeToken([comment])],
  });

  expect(fake.diagnostics).toEqual([{ element: comment, severity: "information", message: NO_COMMENTS_MESSAGE }]);
});

test("loadBiomePluginRuntime requests @biomejs/runtime/plugin and returns null when unavailable", async () => {
  const { loadBiomePluginRuntime } = await importPluginModule();
  const fake = makeFakeRuntime();
  const requested: string[] = [];

  const loaded = await loadBiomePluginRuntime(async (specifier: string) => {
    requested.push(specifier);
    return fake.runtime;
  });
  expect(requested).toEqual(["@biomejs/runtime/plugin"]);
  expect(loaded).toBe(fake.runtime);

  const rejected = await loadBiomePluginRuntime(async () => {
    throw new Error("module not found");
  });
  expect(rejected).toBeNull();

  const outsideBiome = await loadBiomePluginRuntime();
  expect(outsideBiome).toBeNull();
});

test("buildPluginRule returns undefined for a null runtime and builds the rule for a loaded runtime", async () => {
  const { buildPluginRule } = await importPluginModule();
  expect(buildPluginRule(null)).toBeUndefined();
  const fake = makeFakeRuntime();
  const built = buildPluginRule(fake.runtime);
  expect(built).toBeDefined();
  expect(fake.queriedKinds).toEqual([["JS_MODULE", "JS_SCRIPT", "TS_DECLARATION_MODULE"]]);
});

test("noComments top-level export is undefined when imported outside Biome's plugin host", async () => {
  const { noComments } = await importPluginModule();
  expect(noComments).toBeUndefined();
});
