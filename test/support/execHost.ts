import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";

import type { ExecHost } from "../../src/exec.ts";
import { toolEnvironment } from "../../src/toolEnv.ts";

/** A PATH lookup with the same bare-name rule the Deno host applies. */
function resolveExecutable(program: string, path: string): string | undefined {
  if (program.includes("/")) return existsSync(program) ? program : undefined;
  for (const directory of path.split(":")) {
    if (directory && existsSync(join(directory, program))) return join(directory, program);
  }
  return undefined;
}

/**
 * The real host: `node:child_process` behind the product's `ExecHost` seam.
 * Vitest runs on Node, so the test supplies the same `Deno.Command` shape the
 * product resolves under Deno; the seam itself is unchanged (an argv array
 * with an explicit cwd and child environment). Only tests use it; it records
 * argv strings when a `record` array is passed.
 */
export function nodeHost(record?: string[]): ExecHost {
  type Options = { args: string[]; cwd?: string; env?: Record<string, string>; clearEnv?: boolean; detached?: boolean };
  class Command {
    constructor(
      private readonly program: string,
      private readonly options: Options,
    ) {}
    spawn() {
      record?.push([this.program, ...this.options.args].join(" "));
      if (!resolveExecutable(this.program, this.options.env?.PATH ?? process.env.PATH ?? "")) {
        throw Object.assign(new Error(`spawn ${this.program} ENOENT`), { name: "NotFound" });
      }
      const cwd = this.options.cwd ?? process.cwd();
      // A child that inherits the caller's environment still resolves the
      // fixture's own binaries first: every gate fixture installs its fake
      // tools in `node_modules/.bin`, exactly as the product's tool
      // environment does. Without this a test that exercises an inherited
      // environment would run the host's real tool instead of the fixture.
      // The PATH rule is the product's own (src/toolEnv.ts); TSRS_FAST is
      // put back so an inherited environment stays exactly the caller's and a
      // product spawn that forgot its explicit environment is still visible.
      const env = this.options.clearEnv
        ? this.options.env
        : { ...toolEnvironment(cwd, process.env), TSRS_FAST: process.env.TSRS_FAST };
      const child = spawn(this.program, this.options.args, {
        cwd: this.options.cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: this.options.detached ?? false,
      });
      const status = new Promise<{ code: number; signal: string | null }>((resolve) => {
        child.on("close", (code, signal) => resolve({ code: code ?? 0, signal }));
      });
      return {
        pid: child.pid ?? -1,
        stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
        stderr: Readable.toWeb(child.stderr) as ReadableStream<Uint8Array>,
        status,
        kill(signal: string) {
          child.kill(signal as NodeJS.Signals);
        },
      };
    }
  }
  return {
    Command: Command as unknown as ExecHost["Command"],
    kill(pid: number, signal: string) {
      process.kill(pid, signal as NodeJS.Signals);
    },
    cwd: () => process.cwd(),
  };
}

/** One command as the host saw it. */
export type Call = { program: string; args: string[]; cwd?: string; env?: Record<string, string> };

/** What a command answers: its output and exit status, or a missing executable. */
export type Reply = { stdout?: string; stderr?: string; status?: number | null; throwNotFound?: boolean };

/** A table row: the first row whose test matches a command answers it. */
export type Row = readonly [(call: Call) => boolean, Reply | ((call: Call) => Reply)];

function textStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (text) controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

/**
 * A host that runs no process: each command is answered from `table`, and a
 * command no row matches exits 1. Every call is recorded in `calls`.
 */
export function responderHost(table: readonly Row[], cwd = process.cwd()): { host: ExecHost; calls: Call[] } {
  const calls: Call[] = [];
  class Command {
    private readonly call: Call;
    constructor(program: string, options: { args: string[]; cwd?: string; env?: Record<string, string> }) {
      this.call = { program, args: options.args, cwd: options.cwd, env: options.env };
      calls.push(this.call);
    }
    spawn() {
      const row = table.find(([matches]) => matches(this.call));
      const answer = row ? row[1] : { status: 1 };
      const reply = typeof answer === "function" ? answer(this.call) : answer;
      if (reply.throwNotFound) {
        throw Object.assign(new Error(`spawn ${this.call.program} ENOENT`), { name: "NotFound" });
      }
      return {
        pid: 1,
        stdout: textStream(reply.stdout ?? ""),
        stderr: textStream(reply.stderr ?? ""),
        status: Promise.resolve({ code: reply.status ?? 0, signal: null }),
        kill() {},
      };
    }
  }
  return { host: { Command: Command as unknown as ExecHost["Command"], kill() {}, cwd: () => cwd }, calls };
}
