export type CommentDirective = {
  language: string;
  pattern: string;
  regex: RegExp;
  position: "top" | "any";
  allowTrailingText: boolean;
  reason: string;
};

export function matchesDirectivePattern(regex: RegExp, rawComment: string, allowTrailingText: boolean): boolean {
  const match = regex.exec(rawComment);
  if (match?.index !== 0) return false;
  if (allowTrailingText) return true;
  return rawComment.slice(match[0].length).trim() === "";
}

function stripBlockClose(rawComment: string): string {
  if (rawComment.startsWith("/*") && rawComment.endsWith("*/")) return rawComment.slice(0, -2);
  if (rawComment.startsWith("{-#") && rawComment.endsWith("#-}")) return rawComment.slice(0, -3);
  if (rawComment.startsWith("{-") && rawComment.endsWith("-}")) return rawComment.slice(0, -2);
  return rawComment;
}

export function isInlineSuppression(rawComment: string): boolean {
  const inlineSuppressionRe = new RegExp(
    [
      "(?:^|[^\\w@-])(?:",
      [
        "biome[-_]ignore(?:-all|-start|-end)?\\b",
        "@?ts-(?:expect-error|ignore|nocheck)\\b",
        "eslint-disable(?:-next-line|-line)?\\b",
        "deno-(?:coverage|lint|fmt)-ignore(?:-file|-start|-stop)?\\b",
        "prettier-ignore\\b",
        "stryker\\s+(?:disable|restore)\\b",
        "(?:c8|v8|istanbul)\\s+ignore\\b",
        "node:coverage\\b",
        "trivy:ignore:[^\\s:]",
        "archgate-ignore(?:-file)?\\b",
        "credo:disable\\b",
        "sobelow_skip\\b",
        "coveralls-ignore\\b",
        "noqa\\b",
        "flake8:\\s*noqa\\b",
        "ruff:\\s*(?:noqa|ignore|disable)\\b",
        "type:\\s*ignore\\b",
        "pyright:\\s*ignore\\b",
        "pylint:\\s*disable\\b",
        "pragma:\\s*no\\s+(?:cover|mutate)\\b",
        "nosec\\b",
        "fmt:\\s*(?:off|skip)\\b",
        "isort:\\s*skip\\b",
        "resharper\\s+disable\\b",
        "csharpier-ignore\\b",
        "nosonar\\b",
        "hlint\\s+ignore\\b",
        "ormolu_disable\\b",
        "fourmolu_disable\\b",
      ].join("|"),
      ")",
    ].join(""),
    "iu",
  );
  return inlineSuppressionRe.test(stripBlockClose(rawComment).replaceAll("\u0085", " "));
}

export function isAllowedCommentDirective(
  rawComment: string,
  language: string,
  atTop: boolean,
  directives: readonly CommentDirective[],
): boolean {
  if (isInlineSuppression(rawComment)) return false;
  for (const directive of directives) {
    if (directive.language !== language) continue;
    if (directive.position === "top" && !atTop) continue;
    if (matchesDirectivePattern(directive.regex, rawComment, directive.allowTrailingText)) return true;
  }
  return false;
}

export function filterProseComments<T extends { text: string; beforeCode: boolean }>(
  comments: readonly T[],
  language: string,
  directives: readonly CommentDirective[],
): T[] {
  const prose: T[] = [];
  let atTop = true;
  for (const comment of comments) {
    if (!comment.beforeCode) atTop = false;
    if (isAllowedCommentDirective(comment.text, language, atTop, directives)) continue;
    atTop = false;
    prose.push(comment);
  }
  return prose;
}
