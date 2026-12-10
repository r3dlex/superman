// Token-aware static module import-graph auditor for release compilation.
// Reuses the bounded TypeScript/JavaScript lexer in `src/gates/mutationScope.ts`
// (full regex, comment, string, and nested template-literal tracking) so only
// allowlisted `node:` built-ins and regular `.ts` files strictly inside
// `<sourceRoot>/src/` (excluding `*.test.ts`) are reachable.
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { mapBrackets, type SourceToken, scanTokens } from "../gates/mutationScope.ts";
import { inspectDirectoryRoot, walkRegularFiles } from "../skills-policy.ts";
import { assertSafeRelPath, failPolicy, hasControlChars } from "./common.ts";

const FORBIDDEN_SCHEMES = ["npm:", "jsr:", "http://", "https://", "file:", "data:", "blob:", "bun:", "deno:"] as const;
const ALLOWED_NODE_BUILTINS = new Set(["node:crypto", "node:fs", "node:os", "node:path", "node:url", "node:zlib"]);
const TRIPLE_SLASH_REF = /\/\/\/\s*<reference\b/iu;

function tokenText(tokens: readonly SourceToken[], index: number): string {
  return tokens[index]?.text ?? "";
}

function isProp(prev: SourceToken | undefined): boolean {
  return prev?.kind === "punct" && prev.text === ".";
}

function isQuotedString(tok: SourceToken | undefined): tok is SourceToken {
  const text = tok?.text;
  return text === '"' || text === "'";
}

function literalText(source: string, tok: SourceToken): string {
  return source.slice(tok.start + 1, tok.end - 1);
}

function assertNoTripleSlashRef(source: string, tokens: readonly SourceToken[], relFile: string): void {
  let cursor = 0;
  for (const tok of [...tokens, { kind: "punct" as const, text: "", start: source.length, end: source.length }]) {
    if (TRIPLE_SLASH_REF.test(source.slice(cursor, tok.start))) {
      failPolicy(`triple-slash reference directive is forbidden in ${relFile}`);
    }
    cursor = tok.end;
  }
}

function findImportOrExportFrom(
  source: string,
  tokens: readonly SourceToken[],
  index: number,
  relFile: string,
): string | undefined {
  let braceDepth = 0;
  for (const [offset, tok] of tokens.slice(index + 1).entries()) {
    const j = index + 1 + offset;
    if (tok.text === "{") {
      braceDepth += 1;
      continue;
    }
    if (tok.text === "}") {
      braceDepth -= 1;
      continue;
    }
    if (braceDepth > 0) continue;
    if (tok.text === ";") return undefined;
    if (tok.text === "from") {
      const next = tokens[j + 1];
      if (!isQuotedString(next)) failPolicy(`non-literal module specifier after 'from' in ${relFile}`);
      return literalText(source, next);
    }
  }
  return undefined;
}

function extractSpecifiers(source: string, relFile: string): string[] {
  const tokens = scanTokens(source);
  if (!tokens) failPolicy(`unterminated or malformed syntax in ${relFile}`);
  assertNoTripleSlashRef(source, tokens, relFile);
  const brackets = mapBrackets(tokens);
  const specs: string[] = [];

  for (const [i, tok] of tokens.entries()) {
    const nextText = tokenText(tokens, i + 1);
    if (tok.text === "\\" && nextText.startsWith("u")) {
      failPolicy(`unicode-escaped identifier is forbidden in ${relFile}`);
    }
    const prev = tokens[i - 1];

    if (tok.text === "createRequire" || (tok.text === "require" && !isProp(prev) && nextText === "(")) {
      failPolicy(`require / createRequire is forbidden in ${relFile}`);
    }
    if (tok.text === "declare" && nextText === "module") {
      failPolicy(`declare module is forbidden in ${relFile}`);
    }
    if (tok.text === "import" && !isProp(prev)) {
      if (
        `${nextText}${tokenText(tokens, i + 2)}${tokenText(tokens, i + 3)}${tokenText(tokens, i + 4)}` ===
        ".meta.resolve"
      ) {
        failPolicy(`import.meta.resolve is forbidden in ${relFile}`);
      }
      if (nextText === "(") {
        const closeIndex = brackets.closing.get(i + 1) as number;
        const inner = tokens.slice(i + 2, closeIndex);
        if (inner.length !== 1 || !isQuotedString(inner[0])) {
          failPolicy(`dynamic non-literal import is forbidden in ${relFile}`);
        }
        specs.push(literalText(source, inner[0]));
        continue;
      }
      const next = tokens[i + 1];
      if (isQuotedString(next)) {
        specs.push(literalText(source, next));
        continue;
      }
      if (nextText !== ".") {
        const spec = findImportOrExportFrom(source, tokens, i, relFile);
        if (spec !== undefined) specs.push(spec);
      }
      continue;
    }
    if (tok.text === "export" && !isProp(prev)) {
      const isReexport =
        nextText === "*" ||
        nextText === "{" ||
        (nextText === "type" && (tokenText(tokens, i + 2) === "*" || tokenText(tokens, i + 2) === "{"));
      if (isReexport) {
        const spec = findImportOrExportFrom(source, tokens, i, relFile);
        if (spec !== undefined) specs.push(spec);
      }
    }
  }
  return specs;
}

function resolveAllowedImport(
  resolvedRoot: string,
  currentRel: string,
  specifier: string,
  regularSrcFiles: ReadonlySet<string>,
): string | undefined {
  if (specifier.startsWith("#")) {
    failPolicy(`forbidden bare or non-relative import in ${currentRel}: ${specifier}`);
  }
  if (
    !specifier ||
    specifier.includes("\\") ||
    specifier.includes("?") ||
    specifier.includes("#") ||
    hasControlChars(specifier)
  ) {
    failPolicy(`unsafe import specifier in ${currentRel}: ${specifier}`);
  }
  const lower = specifier.toLowerCase();
  if (lower.startsWith("node:")) {
    if (!ALLOWED_NODE_BUILTINS.has(specifier)) {
      failPolicy(`forbidden node: built-in in ${currentRel}: ${specifier}`);
    }
    return undefined;
  }
  if (FORBIDDEN_SCHEMES.some((scheme) => lower.startsWith(scheme))) {
    failPolicy(`forbidden remote or package import in ${currentRel}: ${specifier}`);
  }
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
    failPolicy(`forbidden bare or non-relative import in ${currentRel}: ${specifier}`);
  }
  const targetAbs = resolve(dirname(join(resolvedRoot, currentRel)), specifier);
  const targetRel = relative(resolvedRoot, targetAbs).replaceAll("\\", "/");
  if (
    !targetRel.startsWith("src/") ||
    !targetRel.endsWith(".ts") ||
    targetRel.endsWith(".test.ts") ||
    targetRel.includes("..")
  ) {
    failPolicy(`import escapes allowlisted src/*.ts boundary in ${currentRel}: ${specifier} -> ${targetRel}`);
  }
  if (!regularSrcFiles.has(targetRel)) {
    failPolicy(`imported module is missing or not a regular file in ${currentRel}: ${targetRel}`);
  }
  return targetRel;
}

export function auditCompileImportGraph(sourceRoot: string, entrypoint: string): string[] {
  assertSafeRelPath(entrypoint, "compile entrypoint");
  const resolvedRoot = resolve(sourceRoot);
  const srcDirState = inspectDirectoryRoot(join(resolvedRoot, "src"), "src");
  if (srcDirState.state !== "directory") {
    failPolicy(srcDirState.state === "invalid" ? srcDirState.issue : "compile source is missing src/ directory");
  }
  const walked = walkRegularFiles(join(resolvedRoot, "src"), "src", "compile import audit");
  if (walked.issues.length) failPolicy(walked.issues.join("\n"));
  const regularSrcFiles = new Set(walked.files);
  if (!regularSrcFiles.has(entrypoint)) {
    failPolicy(`compile entrypoint is not a regular file under src/: ${entrypoint}`);
  }

  const visited = new Set<string>([entrypoint]);
  const queue: string[] = [entrypoint];
  for (const _step of walked.files) {
    const current = queue.shift();
    if (!current) break;
    const source = readFileSync(join(resolvedRoot, current), "utf8");
    for (const specifier of extractSpecifiers(source, current)) {
      const next = resolveAllowedImport(resolvedRoot, current, specifier, regularSrcFiles);
      if (next && !visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return [...visited].sort();
}
