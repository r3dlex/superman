import type { CommentSourceCanary } from "../config.ts";

export const PYTHON_COMMENT_SOURCE_VERSION = "3.15.3";

export const PYTHON_TOKENIZE_ADAPTER = String.raw`import json
import sys
import tokenize


def comments_of(path):
    found = []
    with open(path, "rb") as handle:
        for token in tokenize.tokenize(handle.readline):
            if token.type != tokenize.COMMENT:
                continue
            line, column = token.start
            if line == 1 and column == 0 and token.string.startswith("#!"):
                continue
            found.append({"path": path, "line": line, "column": column + 1, "text": token.string})
    return found


def main(paths):
    comments = [comment for path in paths for comment in comments_of(path)]
    sys.stdout.write(json.dumps({"version": 1, "files": paths, "comments": comments}))


if __name__ == "__main__":
    arguments = sys.argv[1:]
    if "--" in arguments:
        arguments = arguments[arguments.index("--") + 1 :]
    main(arguments)`;

const CANARY_PATH = "canary.py";

const CANARY_CONTENT = `#!/usr/bin/env python3
"""Canary docstring holds # but is no comment."""
# canary own line
value = "# not a comment"
x = 1  # canary trailing
`;

export type PythonCommentSource = {
  kind: "external";
  command: string[];
  canary: CommentSourceCanary;
};

function pythonCommentSourceCanary(): CommentSourceCanary {
  return {
    path: CANARY_PATH,
    content: CANARY_CONTENT,
    comments: [
      { line: 3, column: 1, text: "# canary own line" },
      { line: 5, column: 8, text: "# canary trailing" },
    ],
  };
}

export function pythonCommentSource(): PythonCommentSource {
  return {
    kind: "external",
    command: ["python3", "-c", PYTHON_TOKENIZE_ADAPTER],
    canary: pythonCommentSourceCanary(),
  };
}
