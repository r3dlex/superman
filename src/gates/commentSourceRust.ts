import type { CommentSourceCanary, CommentSourceConfig } from "../config.ts";

export const RUST_COMMENT_SOURCE_VERSION = "1.100.1";

export const RUST_COMMENT_SOURCE_CANARY: CommentSourceCanary = {
  path: "canary.rs",
  content: `#!/usr/bin/env rustc
//! canary inner doc
/*! canary inner doc block */
// canary own line
/// canary doc line
/** canary doc block */
/* canary block /* canary nested */ */
fn canary<'a>(value: &'a str) -> &'a str {
    let text = "// not a canary comment";
    let raw = r#"// not a canary comment"#;
    let character = '/';
    value /* canary inline */ // canary trailing
}
`,
  comments: [
    { line: 2, column: 1, text: "//! canary inner doc" },
    { line: 3, column: 1, text: "/*! canary inner doc block */" },
    { line: 4, column: 1, text: "// canary own line" },
    { line: 5, column: 1, text: "/// canary doc line" },
    { line: 6, column: 1, text: "/** canary doc block */" },
    { line: 7, column: 1, text: "/* canary block /* canary nested */ */" },
    { line: 12, column: 11, text: "/* canary inline */" },
    { line: 12, column: 31, text: "// canary trailing" },
  ],
};

export const RUST_COMMENT_SOURCE_SCRIPT = String.raw`const fs = require("node:fs");

function findExecutable(name) {
  const separator = process.platform === "win32" ? ";" : ":";
  const suffix = process.platform === "win32" ? ".exe" : "";
  for (const directory of String(process.env.PATH || "").split(separator)) {
    if (!directory) continue;
    const candidate = directory + "/" + name + suffix;
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {}
  }
  return undefined;
}

function lexRustComments(content) {
  const comments = [];
  let index = 0;
  let line = 1;
  let column = 1;
  let length = content.length;

  if (content.charCodeAt(0) === 0xfeff) {
    content = content.slice(1);
    length = content.length;
  }

  function isDocComment(start) {
    if (content.startsWith("//!", start)) return true;
    if (content.startsWith("///", start) && !content.startsWith("////", start)) return true;
    if (content.startsWith("/*!", start)) return true;
    return content.startsWith("/**", start) && !content.startsWith("/**/", start) && !content.startsWith("/***", start);
  }

  function skipTrivia(start) {
    let cursor = start;
    while (cursor < length) {
      if (content[cursor] === " " || content[cursor] === "\t" || content[cursor] === "\n" || content[cursor] === "\r") {
        cursor += 1;
      } else if (content.startsWith("//", cursor)) {
        if (isDocComment(cursor)) break;
        const newline = content.indexOf("\n", cursor + 2);
        if (newline < 0) return length;
        cursor = newline + 1;
      } else if (content.startsWith("/*", cursor)) {
        if (isDocComment(cursor)) break;
        let depth = 1;
        cursor += 2;
        while (cursor < length && depth > 0) {
          if (content.startsWith("/*", cursor)) {
            depth += 1;
            cursor += 2;
          } else if (content.startsWith("*/", cursor)) {
            depth -= 1;
            cursor += 2;
          } else {
            cursor += 1;
          }
        }
        if (depth !== 0) return length;
      } else {
        break;
      }
    }
    return cursor;
  }

  function advanceTo(end) {
    while (index < end) {
      if (content[index] === "\n") {
        line += 1;
        column = 1;
        index += 1;
      } else {
        const code = content.charCodeAt(index);
        const wide = code >= 0xd800 && code <= 0xdbff && index + 1 < end;
        index += wide ? 2 : 1;
        column += 1;
      }
    }
  }

  function fail(what) {
    throw new Error("unterminated " + what + " at line " + line);
  }

  function record(end) {
    comments.push({ line, column, text: content.slice(index, end) });
    advanceTo(end);
  }

  function rawEnd(hashStart) {
    let cursor = hashStart;
    while (content[cursor] === "#") cursor += 1;
    if (content[cursor] !== '"') return -1;
    const closing = '"' + "#".repeat(cursor - hashStart);
    const end = content.indexOf(closing, cursor + 1);
    return end < 0 ? -1 : end + closing.length;
  }

  function quotedEnd(quoteIndex) {
    let cursor = quoteIndex + 1;
    while (cursor < length) {
      const char = content[cursor];
      if (char === "\\") {
        cursor += content[cursor + 1] === "\r" && content[cursor + 2] === "\n" ? 3 : 2;
      } else if (char === '"') {
        return cursor + 1;
      } else {
        cursor += 1;
      }
    }
    return -1;
  }

  function charOrLifetimeEnd() {
    const rest = content.slice(index);
    const character = /^b?'(\\[^'\n]*|[^'\\\n])'/u.exec(rest);
    if (character) return index + character[0].length;
    const lifetime = /^'[A-Za-z_][A-Za-z0-9_]*/u.exec(rest);
    return index + (lifetime ? lifetime[0].length : 1);
  }

  function blockCommentEnd() {
    let depth = 1;
    let cursor = index + 2;
    while (cursor < length) {
      if (content.startsWith("/*", cursor)) {
        depth += 1;
        cursor += 2;
      } else if (content.startsWith("*/", cursor)) {
        depth -= 1;
        cursor += 2;
        if (depth === 0) return cursor;
      } else {
        cursor += 1;
      }
    }
    return -1;
  }

  if (content.startsWith("#!") && content[skipTrivia(2)] !== "[") {
    const newline = content.indexOf("\n");
    advanceTo(newline < 0 ? length : newline + 1);
  }

  while (index < length) {
    const rest = content.slice(index);
    const raw = /^(?:b|c)?r(#*)"/u.exec(rest);
    if (content.startsWith("//", index)) {
      const newline = content.indexOf("\n", index);
      const end = newline < 0 ? length : newline;
      record(end > index && content[end - 1] === "\r" ? end - 1 : end);
    } else if (content.startsWith("/*", index)) {
      const end = blockCommentEnd();
      if (end < 0) fail("block comment");
      record(end);
    } else if (raw) {
      const end = rawEnd(index + (raw[0].startsWith("r") ? 1 : 2));
      if (end < 0) fail("raw string");
      advanceTo(end);
    } else if (/^(?:b|c)?"/u.test(rest)) {
      const end = quotedEnd(index + (content[index] === '"' ? 0 : 1));
      if (end < 0) fail("string");
      advanceTo(end);
    } else if (/^b?'/u.test(rest)) {
      advanceTo(charOrLifetimeEnd());
    } else if (/^[A-Za-z_]/u.test(rest)) {
      const identifier = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(rest);
      advanceTo(index + identifier[0].length);
    } else {
      const code = content.charCodeAt(index);
      const wide = code >= 0xd800 && code <= 0xdbff && index + 1 < length;
      advanceTo(index + (wide ? 2 : 1));
    }
  }
  return comments;
}

function main() {
  if (!findExecutable("rustc")) {
    process.stderr.write("rustc\n");
    process.exit(127);
  }
  const args = process.argv.slice(1);
  const separator = args.indexOf("--");
  const paths = separator < 0 ? args : args.slice(separator + 1);
  const files = [];
  const comments = [];
  for (const path of paths) {
    let content;
    try {
      content = fs.readFileSync(path, "utf8");
    } catch (error) {
      process.stderr.write(path + ": " + error.message + "\n");
      process.exit(1);
    }
    files.push(path);
    let found;
    try {
      found = lexRustComments(content);
    } catch (error) {
      process.stderr.write(path + ": " + error.message + "\n");
      process.exit(1);
    }
    for (const comment of found) comments.push({ path, line: comment.line, column: comment.column, text: comment.text });
  }
  process.stdout.write(JSON.stringify({ version: 1, files, comments }));
}

main();`;

export function rustCommentSourceCommand(node: string = "node"): string[] {
  return [node, "-e", RUST_COMMENT_SOURCE_SCRIPT];
}

export function rustCommentSource(node: string = "node"): CommentSourceConfig {
  return { kind: "external", command: rustCommentSourceCommand(node), canary: RUST_COMMENT_SOURCE_CANARY };
}
