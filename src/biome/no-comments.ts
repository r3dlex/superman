export type BiomeCommentPiece = object;

type BiomeSyntaxNode = {
  childrenWithTokens: () => readonly BiomeSyntaxElement[];
};

export type BiomeSyntaxToken = {
  leadingComments: () => readonly BiomeCommentPiece[];
  trailingComments: () => readonly BiomeCommentPiece[];
};

export type BiomeSyntaxElement = BiomeSyntaxNode | BiomeSyntaxToken;

export type BiomeDiagnosticSeverity = "hint" | "information" | "warning" | "error" | "fatal";

export type BiomePluginRuntime = {
  ast: (...kinds: readonly string[]) => unknown;
  defineRule: <TRule>(rule: TRule) => TRule;
  registerDiagnostic: (element: BiomeCommentPiece, severity: BiomeDiagnosticSeverity, message: string) => void;
};

export const NO_COMMENTS_MESSAGE =
  "no-comments: Avoid prose comments. Put meaning in a name or type, a behavior test, GLOSSARY.md, a why ADR (docs/adr/), or a workaround ADR (.archgate/adrs/WRK-*.md).";

export const COMMENT_ROOT_KINDS = ["JS_MODULE", "JS_SCRIPT", "TS_DECLARATION_MODULE"] as const;

export function reportTokenComments(
  token: BiomeSyntaxToken,
  registerDiagnostic: BiomePluginRuntime["registerDiagnostic"],
): void {
  for (const comment of token.leadingComments()) {
    registerDiagnostic(comment, "information", NO_COMMENTS_MESSAGE);
  }
  for (const comment of token.trailingComments()) {
    registerDiagnostic(comment, "information", NO_COMMENTS_MESSAGE);
  }
}

export function reportSubtreeComments(
  root: BiomeSyntaxElement,
  registerDiagnostic: BiomePluginRuntime["registerDiagnostic"],
): void {
  if ("childrenWithTokens" in root) {
    for (const child of root.childrenWithTokens()) {
      reportSubtreeComments(child, registerDiagnostic);
    }
  } else {
    reportTokenComments(root, registerDiagnostic);
  }
}

export function createNoCommentsRule(runtime: BiomePluginRuntime) {
  return runtime.defineRule({
    query: runtime.ast(...COMMENT_ROOT_KINDS),
    run(node: BiomeSyntaxElement) {
      reportSubtreeComments(node, runtime.registerDiagnostic);
    },
  });
}

export async function loadBiomePluginRuntime(
  importer: (specifier: string) => Promise<unknown> = (specifier) => import(specifier),
): Promise<BiomePluginRuntime | null> {
  try {
    return (await importer(["@biomejs", "runtime", "plugin"].join("/"))) as BiomePluginRuntime;
  } catch {
    return null;
  }
}

export function buildPluginRule(runtime: BiomePluginRuntime | null) {
  return runtime !== null ? createNoCommentsRule(runtime) : undefined;
}

export const noComments = buildPluginRule(await loadBiomePluginRuntime());
