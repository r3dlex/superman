import { resolve } from "node:path";

const DEFAULT_MAX_BYTES = 1024 * 1024;
export const SNAPSHOT_BLOB_MAX_BYTES = 33_554_432;
export const SNAPSHOT_BLOB_TIMEOUT_MS = 300_000;
export const SNAPSHOT_STDERR_MAX_BYTES = 1024 * 1024;

export type ExecOptions = {
  cwd?: string;
  env?: Record<string, string | undefined>;
  input?: string;
  timeoutMs?: number;
  maxBytes?: number;
  killSignal?: "SIGTERM" | "SIGKILL";
  stopOnStdoutLine?: (line: string) => boolean;
  shell?: boolean;
};

export type ExecErrorCode = "ENOENT" | "ENOBUFS" | "ETIMEDOUT" | "ECANCELED";

export type ExecResult = {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  error?: { code: ExecErrorCode; message: string };
  stoppedEarly?: boolean;
  pid?: number;
};

export type ByteExecOptions = Omit<ExecOptions, "input" | "stopOnStdoutLine"> & {
  stderrMaxBytes?: number;
  onStdoutChunk: (chunk: Uint8Array) => void | Promise<void>;
};

export type ByteExecResult = Omit<ExecResult, "stdout" | "stoppedEarly">;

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

const STOP_EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
const KILL_AFTER_MS = 3_000;
const GIVE_UP_AFTER_MS = 1_000;
const END_AFTER_MS = 1_000;
type StopSignal = keyof typeof STOP_EXIT_CODES;

export type Stop = { signal: StopSignal; exitCode: number };

export type StopHost = ExecHost & { addSignalListener(signal: StopSignal, listener: () => void): void };

export type HostRuntimeIdentity = {
  mainModule?: string;
  execPath?: string;
  standalone?: boolean;
  denoVersion?: string;
};

export type HostRuntimeVersions = {
  deno?: string;
  v8?: string;
  typescript?: string;
};

export const NODE_DENO_GLOBAL_PROBE = "typeof Deno";

const ALL_DENO_PERMISSIONS = ["read", "write", "env", "run", "net", "ffi", "sys"] as const;
type DenoPermissions = { querySync(desc: { name: string }): { state?: string } };

export function hostRuntimeAllowAll(): boolean | undefined {
  let granted: boolean | undefined;
  try {
    const perms = (globalThis as unknown as { Deno: { permissions: DenoPermissions } }).Deno.permissions;
    granted = ALL_DENO_PERMISSIONS.every((name) => perms.querySync({ name })?.state === "granted");
  } catch {}
  return granted;
}

function productHost(): ExecHost {
  return (globalThis as unknown as { Deno: ExecHost }).Deno;
}

export function hostRuntimeVersions(): HostRuntimeVersions {
  const host = (globalThis as unknown as { Deno?: { version?: { deno?: string; v8?: string; typescript?: string } } })
    .Deno;
  const version = host?.version;
  if (!version) return {};
  return {
    ...(typeof version.deno === "string" ? { deno: version.deno } : {}),
    ...(typeof version.v8 === "string" ? { v8: version.v8 } : {}),
    ...(typeof version.typescript === "string" ? { typescript: version.typescript } : {}),
  };
}

export function hostRuntimeVersion(): string | undefined {
  return hostRuntimeVersions().deno;
}

export function hostRuntimeIdentity(host: ExecHost = productHost()): HostRuntimeIdentity {
  const mainModule = typeof host?.mainModule === "string" ? host.mainModule : undefined;
  const rawExecPath = typeof host?.execPath === "function" ? host.execPath() : undefined;
  const execPath = typeof rawExecPath === "string" ? rawExecPath : undefined;
  const standalone = typeof host?.build?.standalone === "boolean" ? host.build.standalone : undefined;
  const rawDenoVersion = (host as { version?: { deno?: unknown } } | undefined)?.version?.deno;
  const denoVersion = typeof rawDenoVersion === "string" ? rawDenoVersion : undefined;
  return { mainModule, execPath, standalone, denoVersion };
}

const STRIPPED_CHILD_ENV_PREFIX = /^(?:GIT_|GITHUB_|GH_|RUNNER_|SUPERMAN_)/u;
const PRESERVED_CHILD_ENV_KEYS = new Set(["SUPERMAN_DENO_BIN", "SUPERMAN_NODE_BIN"]);
const STRIPPED_CHILD_ENV_KEYS = new Set(["HEAD_SHA", "BASE_SHA", "HEAD_REF", "BASE_REF"]);

export function sanitizeChildToolEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (
      !PRESERVED_CHILD_ENV_KEYS.has(key) &&
      (STRIPPED_CHILD_ENV_PREFIX.test(key) || STRIPPED_CHILD_ENV_KEYS.has(key))
    ) {
      continue;
    }
    clean[key] = value;
  }
  return {
    ...clean,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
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

async function read(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  overflow: () => void,
  stop?: { shouldStopLine: (line: string) => boolean; onStop: () => void },
): Promise<string> {
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let size = 0;
  const pendingParts: string[] = [];
  outer: for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > limit) {
      overflow();
      break;
    }
    const text = decoder.decode(chunk, { stream: true });
    chunks.push(text);
    if (stop) {
      const parts = text.split("\n");
      const tail = parts.pop() as string;
      for (const seg of parts) {
        pendingParts.push(seg);
        const rawLine = pendingParts.join("");
        pendingParts.length = 0;
        if (stop.shouldStopLine(rawLine.replace(/\r$/u, ""))) {
          stop.onStop();
          break outer;
        }
      }
      pendingParts.push(tail);
    }
  }
  chunks.push(decoder.decode());
  return chunks.join("");
}

async function readBytes(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  overflow: () => void,
  sink: (chunk: Uint8Array) => void | Promise<void>,
  fail: (error: unknown) => void,
): Promise<string> {
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > limit) {
      overflow();
      break;
    }
    try {
      await sink(chunk);
    } catch (error) {
      fail(error);
      break;
    }
  }
  return "";
}

async function writeInput(stream: WritableStream<Uint8Array> | undefined, input: Uint8Array): Promise<void> {
  if (!stream) return;
  const writer = stream.getWriter();
  try {
    if (input.byteLength > 0) await writer.write(input);
    await writer.close();
  } catch {
  } finally {
    writer.releaseLock();
  }
}

type OpenCall = { child: Child; detached: boolean; giveUp: () => void };

const openCalls = new Set<OpenCall>();
let stop: Stop | undefined;
let endOnceNoCallIsOpen = (): void => {};

function signalOpenCalls(host: ExecHost, signal: "SIGTERM" | "SIGKILL"): void {
  for (const { child, detached } of openCalls) {
    try {
      if (detached) host.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {}
  }
}

function killOpenCalls(host: ExecHost): void {
  signalOpenCalls(host, "SIGKILL");
  setTimeout(() => {
    for (const call of openCalls) call.giveUp();
  }, GIVE_UP_AFTER_MS);
}

export function listenForStop(host: StopHost, end: (by: Stop) => void): void {
  for (const signal of Object.keys(STOP_EXIT_CODES) as StopSignal[]) {
    host.addSignalListener(signal, () => {
      if (stop) {
        killOpenCalls(host);
        return;
      }
      const by: Stop = { signal, exitCode: STOP_EXIT_CODES[signal] };
      stop = by;
      endOnceNoCallIsOpen = () => {
        if (openCalls.size === 0) setTimeout(() => end(by), END_AFTER_MS);
      };
      signalOpenCalls(host, "SIGTERM");
      setTimeout(() => killOpenCalls(host), KILL_AFTER_MS);
      endOnceNoCallIsOpen();
    });
  }
}

export function requestedStop(): Stop | undefined {
  return stop;
}

function canceled(by: Stop, program: string, pid?: number): ExecResult {
  const message = `spawn ${program} ECANCELED: superman was stopped by ${by.signal}`;
  return { status: null, signal: null, stdout: "", stderr: "", pid, error: { code: "ECANCELED", message } };
}

type ByteRun = {
  onStdoutChunk: (chunk: Uint8Array) => void | Promise<void>;
  stderrMaxBytes?: number;
};

async function run(
  argv: readonly string[],
  options: ExecOptions,
  host: ExecHost,
  detached: boolean,
  byte?: ByteRun,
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
  if (stop) return canceled(stop, argv[0]);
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
  const givenUp = Promise.withResolvers<undefined>();
  const call: OpenCall = { child, detached, giveUp: () => givenUp.resolve(undefined) };
  openCalls.add(call);
  let timedOut = false;
  let overflowed = false;
  let stoppedEarly = false;
  let byteFailed = false;
  let byteError: unknown;
  const kill = () => {
    if (detached && child.pid > 0) {
      try {
        host.kill(-child.pid, killSignal);
      } catch {}
    }
    try {
      child.kill(killSignal);
    } catch {}
  };
  const timer = options.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        kill();
      }, options.timeoutMs)
    : undefined;
  const stdoutStop = options.stopOnStdoutLine
    ? {
        shouldStopLine: options.stopOnStdoutLine,
        onStop: () => {
          stoppedEarly = true;
          kill();
        },
      }
    : undefined;
  const stdoutOverflow = () => {
    overflowed = true;
    kill();
  };
  const outcome = Promise.all([
    inputBytes === undefined ? Promise.resolve() : writeInput(child.stdin, inputBytes),
    byte
      ? readBytes(child.stdout, limit, stdoutOverflow, byte.onStdoutChunk, (error) => {
          byteFailed = true;
          byteError = error;
          kill();
        })
      : read(child.stdout, limit, stdoutOverflow, stdoutStop),
    read(child.stderr, byte?.stderrMaxBytes ?? limit, () => {
      if (!overflowed) {
        overflowed = true;
        kill();
      }
    }),
    child.status,
  ]);
  const ended = await Promise.race([outcome, givenUp.promise]).finally(() => {
    openCalls.delete(call);
    endOnceNoCallIsOpen();
  });
  if (timer) clearTimeout(timer);
  if (stop) return canceled(stop, argv[0], child.pid);
  if (byteFailed) throw byteError;
  const [, stdout, stderr, status] = ended as Awaited<typeof outcome>;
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
  } else if (stoppedEarly) {
    result.stoppedEarly = true;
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

export async function execBytes(
  argv: readonly string[],
  options: ByteExecOptions,
  host: ExecHost = productHost(),
): Promise<ByteExecResult> {
  const { onStdoutChunk, stderrMaxBytes, ...execOptions } = options;
  const result = await run(argv, execOptions, host, false, { onStdoutChunk, stderrMaxBytes });
  return {
    status: result.status,
    signal: result.signal,
    stderr: result.stderr,
    error: result.error,
    pid: result.pid,
  };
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
