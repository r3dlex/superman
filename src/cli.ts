/** Answers the CLI's arguments as an exit code and the bytes of both streams. */
export function run(args: readonly string[]): { code: number; stdout: string; stderr: string } {
  if (args.length === 1 && args[0] === "--version") {
    return { code: 0, stdout: "superman 0.0.0\n", stderr: "" };
  }
  return { code: 2, stdout: "", stderr: "usage: superman --version\n" };
}
