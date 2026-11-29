/** Answers the CLI's arguments with an exit code from spec §5.2 and the text of both streams. */
import { formatConfigError, loadConfig } from "./config.ts";

export type RunOptions = { cwd?: string };
export type RunResult = { code: 0 | 1 | 2; stdout: string; stderr: string };

const USAGE = "usage: superman --version | doctor\n";

function doctor(cwd: string): RunResult {
  try {
    const { errors } = loadConfig(cwd);
    if (errors.length) return { code: 2, stdout: "", stderr: `${errors.map(formatConfigError).join("\n")}\n` };
    return { code: 0, stdout: "doctor: config ok\n", stderr: "" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { code: 2, stdout: "", stderr: `superman: ${message}\n` };
  }
}

export function run(args: readonly string[], options: RunOptions = {}): RunResult {
  if (args.length === 1 && args[0] === "--version") {
    return { code: 0, stdout: "superman 0.0.0\n", stderr: "" };
  }
  if (args.length === 1 && args[0] === "doctor") return doctor(options.cwd ?? ".");
  return { code: 2, stdout: "", stderr: USAGE };
}
