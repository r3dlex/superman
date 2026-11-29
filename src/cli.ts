/** Answers the CLI's arguments with an exit code from spec §5.2 and the text of both streams. */
export function run(args: readonly string[]): { code: 0 | 1 | 2; stdout: string; stderr: string } {
  if (args.length === 1 && args[0] === "--version") {
    return { code: 0, stdout: "superman 0.0.0\n", stderr: "" };
  }
  return { code: 2, stdout: "", stderr: "usage: superman --version\n" };
}
