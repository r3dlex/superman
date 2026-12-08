// The product's only spawn seam. `Deno.Command` is the sole product spawn API
// (spec §5.10, SUP-002); this module resolves the host once and every caller
// passes an argv array, an explicit cwd and an explicit child environment.
// Tests pass a fake host, so no unit test starts a process or needs Deno.
import { resolve } from "node:path";

const DEFAULT_MAX_BYTES = 1024 * 1024;

export type ExecOptions = {
  cwd?: string;
  env?: Record<string, string | undefined>;
  input?: string;
  timeoutMs?: number;
  maxBytes?: number;
  killSignal?: "SIGTERM" | "SIGKILL";
  /** Accepted only to refuse it: the seam never uses a shell. */
  shell?: boolean;
};

export type ExecResult = {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  error?: { code: "ENOENT" | "ENOBUFS" | "ETIMEDOUT"; message: string };
  pid?: number;
};

type CommandOptions = {
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  clearEnv?: boolean;
  stdin: "null" | "piped";
  stdout: "piped";
  stderr: "piped";
  detached: boolean;
};

type Child = {
  pid: number;
  stdin?: WritableStream<Uint8Array>;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  status: Promise<{ code: number; signal: string | null }>;
  kill(signal: string): void;
};

type Command = { spawn(): Child };

export type ExecHost = {
  Command: new (program: string, options: CommandOptions) => Command;
  kill(pid: number, signal: string): void;
  cwd(): string;
  mainModule?: string;
  execPath?: () => string;
  build?: { standalone?: boolean };
};

export type HostRuntimeIdentity = {
  mainModule?: string;
  execPath?: string;
  standalone?: boolean;
};

export const NODE_DENO_GLOBAL_PROBE = "typeof Deno";

function productHost(): ExecHost {
  return (globalThis as unknown as { Deno: ExecHost }).Deno;
}

/**
 * The actual operational runtime version. The lookup belongs to this seam so
 * no other product module resolves the host; callers compare the value with
 * the reviewed inventory.
 */
export function hostRuntimeVersion(): string | undefined {
  const host = (globalThis as unknown as { Deno?: { version?: { deno?: string } } }).Deno;
  return host?.version?.deno;
}

export function hostRuntimeIdentity(host: ExecHost = productHost()): HostRuntimeIdentity {
  const mainModule = typeof host?.mainModule === "string" ? host.mainModule : undefined;
  const rawExecPath = typeof host?.execPath === "function" ? host.execPath() : undefined;
  const execPath = typeof rawExecPath === "string" ? rawExecPath : undefined;
  const standalone = typeof host?.build?.standalone === "boolean" ? host.build.standalone : undefined;
  return { mainModule, execPath, standalone };
}

function childEnvironment(env: Record<string, string | undefined> | undefined): Record<string, string> | undefined {
  if (!env) return undefined;
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) result[key] = value;
  return result;
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && (error.name === "NotFound" || (error as { code?: string }).code === "ENOENT");
}

async function read(stream: ReadableStream<Uint8Array>, limit: number, overflow: () => void): Promise<string> {
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > limit) {
      overflow();
      break;
    }
    chunks.push(decoder.decode(chunk, { stream: true }));
  }
  chunks.push(decoder.decode());
  return chunks.join("");
}

async function writeInput(stream: WritableStream<Uint8Array> | undefined, input: Uint8Array): Promise<void> {
  if (!stream) return;
  const writer = stream.getWriter();
  try {
    if (input.byteLength > 0) await writer.write(input);
    await writer.close();
  } catch {
    // The child exited or closed stdin early; its status carries the outcome.
  } finally {
    writer.releaseLock();
  }
}

async function run(
  argv: readonly string[],
  options: ExecOptions,
  host: ExecHost,
  detached: boolean,
): Promise<ExecResult> {
  if (!argv.length || argv.some((entry) => typeof entry !== "string" || !entry)) {
    throw new Error("exec needs a non-empty argv array of non-empty strings");
  }
  if (options.shell) throw new Error("a shell spawn is refused; pass an argv array");
  const environment = childEnvironment(options.env);
  const limit = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const inputBytes = options.input === undefined ? undefined : new TextEncoder().encode(options.input);
  if (inputBytes !== undefined && inputBytes.byteLength > limit) {
    throw new Error(`exec input exceeds maxBytes (${String(limit)})`);
  }
  const killSignal = options.killSignal ?? "SIGTERM";
  const cwd = options.cwd === undefined ? undefined : resolve(options.cwd);
  let child: Child;
  try {
    child = new host.Command(argv[0], {
      args: argv.slice(1),
      cwd,
      env: environment,
      clearEnv: environment !== undefined,
      stdin: inputBytes === undefined ? "null" : "piped",
      stdout: "piped",
      stderr: "piped",
      detached,
    }).spawn();
  } catch (error) {
    if (!isNotFound(error)) throw error;
    return {
      status: null,
      signal: null,
      stdout: "",
      stderr: "",
      error: { code: "ENOENT", message: `spawn ${argv[0]} ENOENT` },
    };
  }
  let timedOut = false;
  let overflowed = false;
  const kill = () => {
    if (detached && child.pid > 0) {
      try {
        host.kill(-child.pid, killSignal);
      } catch {
        // Process group may already have exited; child.kill below still runs.
      }
    }
    try {
      child.kill(killSignal);
    } catch {
      // The child already exited; its status carries the outcome.
    }
  };
  const timer = options.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        kill();
      }, options.timeoutMs)
    : undefined;
  const [, stdout, stderr, status] = await Promise.all([
    inputBytes === undefined ? Promise.resolve() : writeInput(child.stdin, inputBytes),
    read(child.stdout, limit, () => {
      overflowed = true;
      kill();
    }),
    read(child.stderr, limit, () => {
      if (!overflowed) {
        overflowed = true;
        kill();
      }
    }),
    child.status,
  ]);
  if (timer) clearTimeout(timer);
  const result: ExecResult = {
    status: status.signal ? null : status.code,
    signal: status.signal,
    stdout,
    stderr,
    pid: child.pid,
  };
  if (timedOut) {
    result.error = { code: "ETIMEDOUT", message: `spawn ${argv[0]} ETIMEDOUT` };
    result.status = null;
    result.signal = killSignal;
  } else if (overflowed) {
    result.error = { code: "ENOBUFS", message: `spawn ${argv[0]} ENOBUFS` };
  }
  return result;
}

export async function exec(
  argv: readonly string[],
  options: ExecOptions = {},
  host: ExecHost = productHost(),
): Promise<ExecResult> {
  return run(argv, options, host, false);
}

export async function execText(
  argv: readonly string[],
  options: ExecOptions = {},
  host: ExecHost = productHost(),
): Promise<string> {
  const result = await exec(argv, options, host);
  if (result.error) throw new Error(result.error.message);
  if (result.status !== 0) {
    throw new Error(`command failed (${String(result.status)}): ${argv.join(" ")}\n${result.stderr}`);
  }
  return result.stdout;
}

export async function runOwned(
  argv: readonly string[],
  options: ExecOptions = {},
  host: ExecHost = productHost(),
): Promise<ExecResult> {
  const result = await run(argv, { ...options, killSignal: options.killSignal ?? "SIGKILL" }, host, true);
  const pid = result.pid ?? 0;
  if (pid > 0) {
    try {
      host.kill(-pid, "SIGKILL");
    } catch (error) {
      const err = error as { code?: string; name?: string };
      if (err.code !== "ESRCH" && err.code !== "EPERM" && err.name !== "PermissionDenied" && !isNotFound(error)) {
        throw error;
      }
    }
  }
  return result;
}
