import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

import type { ExecHost } from "../../src/exec.ts";

/** A PATH lookup with the same bare-name rule the Deno host applies. */
function resolveExecutable(program: string, path: string): string | undefined {
  if (program.includes("/")) return existsSync(program) ? program : undefined;
  for (const directory of path.split(":")) {
    if (directory && existsSync(join(directory, program))) return join(directory, program);
  }
  return undefined;
}

/**
 * The environment a child gets when the product spawns it without an explicit
 * one: the caller's, with the fixture's own `node_modules/.bin` first, as
 * src/toolEnv.ts puts it first for a reviewed tool. Every gate fixture
 * installs its fake tools there; without this a test that exercises an
 * inherited environment would run the host's real tool. TSRS_FAST stays the
 * caller's, so a product spawn that forgot its explicit environment is still
 * visible to the TSRS_FAST test.
 *
 * It does not import src/toolEnv.ts: G9 replays the candidate's tests and
 * support files against the base, and a support file must load there.
 * test/toolEnv.test.ts pins that this PATH rule is toolEnvironment's.
 */
export function inheritedEnvironment(cwd: string): Record<string, string | undefined> {
  const path = process.env.PATH ?? "";
  const local = join(cwd, "node_modules", ".bin");
  return { ...process.env, PATH: path ? `${local}:${path}` : local };
}

/**
 * The real host: `node:child_process` behind the product's `ExecHost` seam.
 * Vitest runs on Node, so the test supplies the same `Deno.Command` shape the
 * product resolves under Deno; the seam itself is unchanged (an argv array
 * with an explicit cwd and child environment). Only tests use it; it records
 * argv strings when a `record` array is passed.
 */
export function nodeHost(record?: string[]): ExecHost {
  const spawnedPids = new Set<number>();
  const detachedPids = new Set<number>();
  type Options = {
    args: string[];
    cwd?: string;
    env?: Record<string, string>;
    clearEnv?: boolean;
    stdin?: "null" | "piped";
    detached?: boolean;
  };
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
      const env = this.options.clearEnv ? this.options.env : inheritedEnvironment(cwd);
      const pipedStdin = this.options.stdin === "piped";
      const spawnBase = { cwd: this.options.cwd, env, detached: this.options.detached ?? false };
      const child = pipedStdin
        ? spawn(this.program, this.options.args, { ...spawnBase, stdio: ["pipe", "pipe", "pipe"] })
        : spawn(this.program, this.options.args, { ...spawnBase, stdio: ["ignore", "pipe", "pipe"] });
      const detached = Boolean(this.options.detached);
      const childPid = child.pid;
      if (childPid !== undefined && childPid > 0) {
        spawnedPids.add(childPid);
        if (detached) detachedPids.add(childPid);
      }
      if (child.stdin) child.stdin.on("error", () => {});
      const status = new Promise<{ code: number; signal: string | null }>((resolve) => {
        child.on("close", (code, signal) => {
          if (!detached && childPid !== undefined) spawnedPids.delete(childPid);
          resolve({ code: code ?? 0, signal });
        });
      });
      return {
        pid: child.pid ?? -1,
        ...(pipedStdin && child.stdin ? { stdin: Writable.toWeb(child.stdin) as WritableStream<Uint8Array> } : {}),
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
      const allowed = Number.isInteger(pid) && pid !== 0 && (pid < 0 ? detachedPids.has(-pid) : spawnedPids.has(pid));
      if (!allowed) {
        throw new RangeError(`nodeHost refused to signal unowned pid ${String(pid)} (${signal})`);
      }
      process.kill(pid, signal as NodeJS.Signals);
    },
    cwd: () => process.cwd(),
  };
}

/** One command as the host saw it. */
export type Call = { program: string; args: string[]; cwd?: string; env?: Record<string, string>; stdin?: string };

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
    private readonly piped: boolean;
    constructor(
      program: string,
      options: { args: string[]; cwd?: string; env?: Record<string, string>; stdin?: "null" | "piped" },
    ) {
      this.call = { program, args: options.args, cwd: options.cwd, env: options.env };
      this.piped = options.stdin === "piped";
      calls.push(this.call);
    }
    spawn() {
      const row = table.find(([matches]) => matches(this.call));
      const answer = row ? row[1] : { status: 1 };
      const reply = typeof answer === "function" ? answer(this.call) : answer;
      if (reply.throwNotFound) {
        throw Object.assign(new Error(`spawn ${this.call.program} ENOENT`), { name: "NotFound" });
      }
      const chunks: string[] = [];
      const decoder = new TextDecoder();
      const call = this.call;
      const stdin = this.piped
        ? new WritableStream<Uint8Array>({
            write(chunk: Uint8Array) {
              chunks.push(decoder.decode(chunk, { stream: true }));
            },
            close() {
              chunks.push(decoder.decode());
              call.stdin = chunks.join("");
            },
          })
        : undefined;
      return {
        pid: 1,
        ...(stdin ? { stdin } : {}),
        stdout: textStream(reply.stdout ?? ""),
        stderr: textStream(reply.stderr ?? ""),
        status: Promise.resolve({ code: reply.status ?? 0, signal: null }),
        kill() {},
      };
    }
  }
  return { host: { Command: Command as unknown as ExecHost["Command"], kill() {}, cwd: () => cwd }, calls };
}
