import { posix } from "node:path";
import { hasUnsafePathSyntax, VAULT_CANDIDATES_DIR, VAULT_RAW_DIR } from "../vault.ts";
import type { MarkdownLink } from "./types.ts";

export type ResolvedLinkTarget =
  | { kind: "external" }
  | { kind: "internal"; targetFile: string; fragment?: string }
  | { kind: "invalid"; code: string; message: string; fix: string };

function isExternalUrl(rawTarget: string): boolean {
  return /^(?:https?|mailto|tel|ftp):/iu.test(rawTarget);
}

function hasDisallowedScheme(rawTarget: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(rawTarget);
}

function decodePercent(raw: string): { ok: true; value: string } | { ok: false } {
  try {
    return { ok: true, value: decodeURIComponent(raw) };
  } catch {
    return { ok: false };
  }
}

function resolveSegments(initial: readonly string[], relativeTarget: string): string | undefined {
  const segments = [...initial];
  for (const part of relativeTarget.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return undefined;
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  return segments.join("/");
}

function resolveRelativeWithinRepo(sourceFile: string, relativeTarget: string): string | undefined {
  return resolveSegments(posix.dirname(sourceFile).split("/"), relativeTarget);
}

function isAllowedInternalDestination(sourceFile: string, targetFile: string): boolean {
  if (targetFile.startsWith("wiki/") || targetFile.startsWith(`${VAULT_RAW_DIR}/`)) return true;
  if (sourceFile.startsWith(`${VAULT_CANDIDATES_DIR}/`) && targetFile.startsWith(`${VAULT_CANDIDATES_DIR}/`)) {
    return true;
  }
  return false;
}

function resolveWikilink(sourceFile: string, rawTarget: string): ResolvedLinkTarget {
  const trimmed = rawTarget.trim();
  let beforeAlias = trimmed;
  const pipeIdx = trimmed.indexOf("|");
  if (pipeIdx !== -1) {
    const alias = trimmed.slice(pipeIdx + 1);
    if (!alias) {
      return {
        kind: "invalid",
        code: "invalid-wikilink",
        message: `wikilink "[[${rawTarget}]]" has an empty display alias`,
        fix: "provide a non-empty display alias after '|' or remove '|'",
      };
    }
    beforeAlias = trimmed.slice(0, pipeIdx).trim();
  }

  let targetPart = beforeAlias;
  let fragment: string | undefined;
  const hashIdx = beforeAlias.indexOf("#");
  if (hashIdx !== -1) {
    fragment = beforeAlias.slice(hashIdx + 1).trim();
    if (!fragment) {
      return {
        kind: "invalid",
        code: "invalid-wikilink",
        message: `wikilink "[[${rawTarget}]]" has an empty heading fragment`,
        fix: "provide a heading slug after '#' or remove '#'",
      };
    }
    targetPart = beforeAlias.slice(0, hashIdx).trim();
  }

  if (targetPart === "") {
    return fragment
      ? { kind: "internal", targetFile: sourceFile, fragment }
      : {
          kind: "invalid",
          code: "invalid-wikilink",
          message: `wikilink "[[${rawTarget}]]" is missing a target page ID`,
          fix: "specify an exact wiki-root-relative page ID",
        };
  }

  if (targetPart !== targetPart.normalize("NFC") || hasUnsafePathSyntax(targetPart)) {
    return {
      kind: "invalid",
      code: "path-escape",
      message: `wikilink "[[${rawTarget}]]" must use an exact NFC wiki-root-relative ID without traversal`,
      fix: "replace with an exact wiki-root-relative ID such as [[subdir/page]] without leading slash or '..'",
    };
  }

  const normalizedId = targetPart.endsWith(".md") ? targetPart : `${targetPart}.md`;
  return {
    kind: "internal",
    targetFile: `wiki/${normalizedId}`,
    ...(fragment ? { fragment } : {}),
  };
}

export function resolveWikiLinkTarget(sourceFile: string, link: MarkdownLink): ResolvedLinkTarget {
  if (link.kind === "wikilink") return resolveWikilink(sourceFile, link.rawTarget);
  const raw = link.rawTarget.trim();
  if (!raw) {
    return {
      kind: "invalid",
      code: "broken-link",
      message: "empty Markdown link destination",
      fix: "specify a valid internal target path, heading fragment, or external URL",
    };
  }
  if (isExternalUrl(raw)) return { kind: "external" };
  if (hasDisallowedScheme(raw)) {
    return {
      kind: "invalid",
      code: "path-escape",
      message: `link "${raw}" uses a disallowed URI scheme outside governed roots`,
      fix: "link to a governed wiki/raw file path or an http(s)/mailto external URL",
    };
  }

  const hashIdx = raw.indexOf("#");
  const rawPath = hashIdx === -1 ? raw : raw.slice(0, hashIdx);
  const rawFragment = hashIdx === -1 ? undefined : raw.slice(hashIdx + 1);
  if (rawFragment === "") {
    return {
      kind: "invalid",
      code: "broken-fragment",
      message: `link "${raw}" has an empty fragment after '#'`,
      fix: "specify a heading slug after '#' or remove the trailing '#'",
    };
  }

  const decodedPathRes = decodePercent(rawPath);
  if (!decodedPathRes.ok) {
    return {
      kind: "invalid",
      code: "broken-link",
      message: `link "${raw}" contains malformed percent-encoding`,
      fix: "fix percent-encoding in the link destination",
    };
  }
  const decodedPath = decodedPathRes.value;
  let decodedFragment: string | undefined;
  if (rawFragment !== undefined) {
    const decodedFragmentRes = decodePercent(rawFragment);
    if (!decodedFragmentRes.ok) {
      return {
        kind: "invalid",
        code: "broken-fragment",
        message: `link "${raw}" contains malformed percent-encoding in fragment`,
        fix: "fix percent-encoding in the fragment identifier",
      };
    }
    decodedFragment = decodedFragmentRes.value;
  }

  if (decodedPath === "") {
    return {
      kind: "internal",
      targetFile: sourceFile,
      fragment: decodedFragment,
    };
  }

  let targetFile: string | undefined;
  if (decodedPath.startsWith("/")) {
    const inner = resolveSegments([], decodedPath);
    if (!inner) {
      return {
        kind: "invalid",
        code: "path-escape",
        message: `bundle-root link "${raw}" escapes wiki/`,
        fix: "target a file inside wiki/ with a valid bundle-root path",
      };
    }
    targetFile = `wiki/${inner}`;
  } else {
    targetFile = resolveRelativeWithinRepo(sourceFile, decodedPath);
  }

  if (!targetFile || hasUnsafePathSyntax(targetFile) || !isAllowedInternalDestination(sourceFile, targetFile)) {
    return {
      kind: "invalid",
      code: "path-escape",
      message: `internal link "${raw}" escapes governed knowledge roots`,
      fix: "link only to files within wiki/ or .superman/vault/raw/ (or use an external URL)",
    };
  }

  return {
    kind: "internal",
    targetFile,
    ...(decodedFragment !== undefined ? { fragment: decodedFragment } : {}),
  };
}

export function matchesHeadingFragment(fragment: string, slugs: ReadonlySet<string>): boolean {
  return slugs.has(fragment.normalize("NFC").toLowerCase());
}
