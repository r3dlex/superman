import type { CommentsGateConfig } from "../config.ts";

export function commentGateConfig(): CommentsGateConfig {
  return {
    enabled: true,
    sources: {
      typescript: { kind: "builtin" },
      javascript: { kind: "builtin" },
      yaml: { kind: "builtin" },
      json: { kind: "builtin" },
    },
  };
}

export function commentBaselineTemplate(): string {
  const referenceDirective = {
    language: "typescript",
    pattern:
      "^///\\s*<reference(?:\\s+(?:path|types|lib|no-default-lib|resolution-mode)\\s*=\\s*(?:\"[^\"\\r\\n]*\"|'[^'\\r\\n]*'))+\\s*/>\\s*$",
    position: "top",
    allowTrailingText: false,
    reason: "Archgate rule file type reference required by pinned Archgate 0.63.0",
  };
  return `${JSON.stringify({ version: 1, exclude: [], directives: [referenceDirective], counts: {} }, null, 2)}\n`;
}
