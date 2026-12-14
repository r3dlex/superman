export type CommentLanguageName =
  | "typescript"
  | "javascript"
  | "yaml"
  | "json"
  | "elixir"
  | "python"
  | "csharp"
  | "rust"
  | "haskell";

type CommentLanguageDefinition = {
  name: CommentLanguageName;
  extensions: readonly string[];
};

const COMMENT_LANGUAGE_DEFINITIONS: readonly CommentLanguageDefinition[] = [
  { name: "typescript", extensions: [".ts", ".tsx", ".mts", ".cts"] },
  { name: "javascript", extensions: [".js", ".jsx", ".mjs", ".cjs"] },
  { name: "yaml", extensions: [".yaml", ".yml"] },
  { name: "json", extensions: [".json", ".jsonc"] },
  { name: "elixir", extensions: [".ex", ".exs"] },
  { name: "python", extensions: [".py", ".pyi", ".pyw"] },
  { name: "csharp", extensions: [".cs"] },
  { name: "rust", extensions: [".rs"] },
  { name: "haskell", extensions: [".hs", ".lhs", ".hs-boot"] },
];

const BUILTIN_COMMENT_LANGUAGES: readonly CommentLanguageName[] = ["typescript", "javascript", "yaml", "json"];

export function commentLanguageForPath(filePath: string): CommentLanguageName | undefined {
  const lower = filePath.toLowerCase();
  for (const definition of COMMENT_LANGUAGE_DEFINITIONS) {
    for (const extension of definition.extensions) {
      if (lower.endsWith(extension)) return definition.name;
    }
  }
  return undefined;
}

export function isBuiltinCommentLanguage(language: CommentLanguageName): boolean {
  return BUILTIN_COMMENT_LANGUAGES.includes(language);
}
