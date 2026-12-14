import { fileURLToPath } from "node:url";
import type { CommentSourceCanary, CommentSourceConfig } from "../config.ts";

const CSHARP_COMMENT_SOURCE_PROJECT = "./csharp-comment-source/CommentSource.csproj";
const CSHARP_COMMENT_SOURCE_ARTIFACTS = ".comment-source-build";

const CSHARP_CANARY_LINES = [
  "#! /usr/bin/env dotnet",
  "// canary own line",
  "/// canary documentation",
  "/* canary block */",
  "#region canary region // not a canary comment",
  "class Canary",
  "{",
  '    string regular = "// not a canary comment";',
  '    string verbatim = @"// not a canary comment";',
  '    string interpolated = $"{1 + 1} // not a canary comment";',
  '    string raw = """',
  "        // not a canary comment",
  '        """;',
  "    int Value => 1; // canary after code",
  "}",
  "#endregion",
  "",
];

export const CSHARP_COMMENT_SOURCE_CANARY: CommentSourceCanary = {
  path: "canary.cs",
  content: CSHARP_CANARY_LINES.join("\n"),
  comments: [
    { line: 2, column: 1, text: "// canary own line" },
    { line: 3, column: 1, text: "/// canary documentation" },
    { line: 4, column: 1, text: "/* canary block */" },
    { line: 14, column: 21, text: "// canary after code" },
  ],
};

export function csharpCommentSourceProject(): string {
  return fileURLToPath(new URL(CSHARP_COMMENT_SOURCE_PROJECT, import.meta.url));
}

export function csharpCommentSourceCommand(dotnet: string = "dotnet"): string[] {
  return [
    dotnet,
    "run",
    "--project",
    csharpCommentSourceProject(),
    "--artifacts-path",
    CSHARP_COMMENT_SOURCE_ARTIFACTS,
  ];
}

export function csharpCommentSource(dotnet: string = "dotnet"): CommentSourceConfig {
  return { kind: "external", command: csharpCommentSourceCommand(dotnet), canary: CSHARP_COMMENT_SOURCE_CANARY };
}
