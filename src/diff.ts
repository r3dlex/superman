/**
 * A small unified diff for `init`'s refuse/diff path. It does not need to be
 * a minimal edit script: one hunk around the common prefix and suffix shows
 * the caller exactly which bytes a `--force` would replace.
 */
export function unifiedDiff(file: string, before: string, after: string): string {
  if (before === after) return "";
  const left = before.split("\n");
  const right = after.split("\n");
  let prefix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < left.length - prefix &&
    suffix < right.length - prefix &&
    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) {
    suffix++;
  }
  const contextBefore = left.slice(Math.max(0, prefix - 3), prefix);
  const contextAfter = left.slice(left.length - suffix, left.length - suffix + 3);
  const removed = left.slice(prefix, left.length - suffix);
  const added = right.slice(prefix, right.length - suffix);
  const lines = [
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -${prefix + 1},${removed.length} +${prefix + 1},${added.length} @@`,
    ...contextBefore.map((line) => ` ${line}`),
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    ...contextAfter.map((line) => ` ${line}`),
  ];
  return `${lines.join("\n")}\n`;
}
