import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { type ExecHost, exec, execText, hostRuntimeIdentity, hostRuntimeVersion, runOwned } from "../src/exec.ts";

type FakeCall = { program: string; options: Record<string, unknown> };
type FakeChildSpec = {
  stdout?: string;
  stderr?: string;
  code?: number;
  signal?: string | null;
  pid?: number;
  afterMs?: number;
};
type FakeHost = {
  host: ExecHost;
  calls: FakeCall[];
  kills: { pid: number; signal: string }[];
  childKills: string[];
};

function stream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (text) controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function fakeHost(factory: (call: FakeCall) => FakeChildSpec, options: { killError?: unknown } = {}): FakeHost {
  const calls: FakeCall[] = [];
  const kills: { pid: number; signal: string }[] = [];
  const childKills: string[] = [];

  class FakeCommand {
    private readonly call: FakeCall;

    constructor(program: string, commandOptions: Record<string, unknown>) {
      this.call = { program, options: commandOptions };
      calls.push(this.call);
    }

    spawn() {
      const spec = factory(this.call);
      let settle: (value: { code: number; signal: string | null }) => void = () => {};
      const status = new Promise<{ code: number; signal: string | null }>((resolve) => {
        settle = resolve;
      });
      if (spec.afterMs === undefined) {
        settle({ code: spec.code ?? 0, signal: spec.signal ?? null });
      } else {
        setTimeout(() => settle({ code: spec.code ?? 0, signal: spec.signal ?? null }), spec.afterMs);
      }
      return {
        pid: spec.pid ?? 123,
        stdout: stream(spec.stdout ?? ""),
        stderr: stream(spec.stderr ?? ""),
        status,
        kill(signal: string) {
          childKills.push(signal);
          settle({ code: spec.code ?? 0, signal: spec.signal ?? signal });
        },
      };
    }
  }

  return {
    host: {
      Command: FakeCommand as unknown as ExecHost["Command"],
      kill(pid: number, signal: string) {
        if (options.killError) throw options.killError;
        kills.push({ pid, signal });
      },
      cwd: () => "/fake/cwd",
    },
    calls,
    kills,
    childKills,
  };
}

test("an argv, cwd and child environment are explicit and no shell is used", async () => {
  const fake = fakeHost(() => ({ stdout: "ok\n" }));
  const result = await exec(
    ["pnpm", "exec", "tsrs", "--noEmit"],
    { cwd: "/repo", env: { PATH: "/bin", TSRS_FAST: undefined } },
    fake.host,
  );
  expect(result).toMatchObject({ status: 0, signal: null, stdout: "ok\n", stderr: "" });
  expect(fake.calls).toHaveLength(1);
  expect(fake.calls[0].program).toBe("pnpm");
  expect(fake.calls[0].options).toMatchObject({
    args: ["exec", "tsrs", "--noEmit"],
    cwd: "/repo",
    env: { PATH: "/bin" },
    clearEnv: true,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    detached: false,
  });
  expect(fake.calls[0].options).not.toHaveProperty("shell");
  expect(fake.calls[0].options.env).toStrictEqual({ PATH: "/bin" });
  expect(Object.hasOwn(fake.calls[0].options.env as Record<string, unknown>, "TSRS_FAST")).toBe(false);
});

test("without an explicit environment the child inherits and nothing is cleared", async () => {
  const fake = fakeHost(() => ({ stdout: "ok\n" }));
  await exec(["pnpm", "--version"], {}, fake.host);
  expect(fake.calls[0].options).toMatchObject({ clearEnv: false });
  expect(fake.calls[0].options.env).toBeUndefined();
  expect(fake.calls[0].options.cwd).toBeUndefined();
});

test("a shell option and an empty argv are refused", async () => {
  const fake = fakeHost(() => ({}));
  await expect(exec(["pnpm"], { shell: true }, fake.host)).rejects.toThrow("a shell spawn is refused");
  await expect(exec([], {}, fake.host)).rejects.toThrow("non-empty argv");
  await expect(exec(["pnpm", ""], {}, fake.host)).rejects.toThrow("non-empty argv");
  expect(fake.calls).toHaveLength(0);
});

test("a missing executable is ENOENT, not a thrown host error", async () => {
  for (const thrown of [
    Object.assign(new Error("not found"), { name: "NotFound" }),
    Object.assign(new Error("enoent"), { code: "ENOENT" }),
  ]) {
    const host: ExecHost = {
      Command: class {
        constructor() {
          throw thrown;
        }
      } as unknown as ExecHost["Command"],
      kill() {},
      cwd: () => "/fake",
    };
    await expect(exec(["absent"], {}, host)).resolves.toMatchObject({
      status: null,
      error: { code: "ENOENT" },
    });
  }
});

test("output is bounded per stream and the child is killed", async () => {
  const exact = fakeHost(() => ({ stdout: "x".repeat(8) }));
  await expect(exec(["tool"], { maxBytes: 8 }, exact.host)).resolves.toMatchObject({
    status: 0,
    stdout: "x".repeat(8),
  });
  expect(exact.childKills).toEqual([]);
  const fake = fakeHost(() => ({ stdout: "x".repeat(64), stderr: "y".repeat(64), signal: "SIGTERM" }));
  const result = await exec(["tool"], { maxBytes: 8 }, fake.host);
  expect(result.error).toMatchObject({ code: "ENOBUFS" });
  expect(fake.childKills).toEqual(["SIGTERM"]);
});

test("a timeout kills the child and reports ETIMEDOUT", async () => {
  const fake = fakeHost(() => ({ afterMs: 20 }));
  const result = await exec(["slow"], { timeoutMs: 5 }, fake.host);
  expect(result).toMatchObject({ status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } });
  expect(fake.childKills).toEqual(["SIGTERM"]);
});

test("execText returns stdout only on a zero exit", async () => {
  const ok = fakeHost(() => ({ stdout: "value\n" }));
  await expect(execText(["git", "rev-parse", "HEAD"], {}, ok.host)).resolves.toBe("value\n");
  const bad = fakeHost(() => ({ code: 2, stderr: "no\n" }));
  await expect(execText(["git", "show"], {}, bad.host)).rejects.toThrow("command failed (2)");
});

test("runOwned kills the whole process group and tolerates ESRCH", async () => {
  const owned = fakeHost(() => ({ afterMs: 20, pid: 456 }));
  await runOwned(["deno", "run"], { timeoutMs: 5 }, owned.host);
  expect(owned.calls[0].options.detached).toBe(true);
  expect(owned.childKills).toEqual(["SIGKILL"]);
  expect(owned.kills).toContainEqual({ pid: -456, signal: "SIGKILL" });
  const custom = fakeHost(() => ({ afterMs: 20, pid: 457 }));
  await runOwned(["deno", "run"], { timeoutMs: 5, killSignal: "SIGTERM" }, custom.host);
  expect(custom.childKills).toEqual(["SIGTERM"]);
  const gone = fakeHost(() => ({ pid: 789 }), {
    killError: Object.assign(new Error("already gone"), { code: "ESRCH" }),
  });
  await expect(runOwned(["deno", "run"], {}, gone.host)).resolves.toMatchObject({ status: 0 });
  const missing = fakeHost(() => ({ pid: 791 }), {
    killError: Object.assign(new Error("missing"), { name: "NotFound" }),
  });
  await expect(runOwned(["deno", "run"], {}, missing.host)).resolves.toMatchObject({ status: 0 });
});

test("concurrent calls keep their own streams and environments", async () => {
  const fake = fakeHost((call) => ({ stdout: `${String(call.program)}\n` }));
  const [left, right] = await Promise.all([
    exec(["left"], { env: { SIDE: "left" } }, fake.host),
    exec(["right"], { env: { SIDE: "right" } }, fake.host),
  ]);
  expect(left.stdout).toBe("left\n");
  expect(right.stdout).toBe("right\n");
  expect(fake.calls.map((call) => call.options.env)).toEqual([{ SIDE: "left" }, { SIDE: "right" }]);
});

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.isFile() && entry.name.endsWith(".ts") ? [path] : [];
  });
}

/**
 * The one allowance: src/templates/runtime.ts renders the hook body, whose
 * text names the runtime's spawn API. Inside that file only, string literals
 * are generated text, so they are blanked before the runtime-name checks; its
 * code, comments and imports are still checked like every other file's.
 */
const GENERATED_TEXT = "templates/runtime.ts";
const STRING_LITERAL = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/gu;

function spawnHostFindings(name: string, source: string): string[] {
  const findings: string[] = [];
  if (/node:child_process|child_process/u.test(source)) findings.push(`${name} imports node:child_process`);
  const text = name === GENERATED_TEXT ? source.replace(STRING_LITERAL, '""') : source;
  if (name === "exec.ts") return findings;
  if (/\bDeno\.(?:Command|run|spawn)\b/u.test(text)) findings.push(`${name} names a Deno spawn API`);
  if (name === "main.ts") return findings;
  if (/\bDeno\b/u.test(text)) findings.push(`${name} resolves the Deno host outside the entry/seam`);
  return findings;
}

test("only the exec seam may resolve a product spawn host", () => {
  const root = new URL("../src", import.meta.url).pathname;
  for (const file of sources(root)) {
    const name = file.slice(root.length + 1);
    expect(spawnHostFindings(name, readFileSync(file, "utf8")), name).toEqual([]);
  }
});

test("the generated-text allowance covers runtime.ts string literals and nothing else", () => {
  const literal = 'const body = [\'const s = await new Deno.Command("x").spawn().status;\', "Deno.exit(0);"];\n';
  expect(spawnHostFindings("templates/runtime.ts", literal)).toEqual([]);
  expect(spawnHostFindings("templates/runtime.ts", "const s = new Deno.Command('x');\n")).toEqual([
    "templates/runtime.ts names a Deno spawn API",
    "templates/runtime.ts resolves the Deno host outside the entry/seam",
  ]);
  expect(spawnHostFindings("templates/runtime.ts", "// Deno\nconst x = 1;\n")).toEqual([
    "templates/runtime.ts resolves the Deno host outside the entry/seam",
  ]);
  expect(spawnHostFindings("templates/runtime.ts", 'import "node:child_process";\n')).toEqual([
    "templates/runtime.ts imports node:child_process",
  ]);
  for (const name of ["templates/config.ts", "commands/init.ts", "templates/runtime.tsx", "runtime.ts"]) {
    expect(spawnHostFindings(name, literal), name).toEqual([
      `${name} names a Deno spawn API`,
      `${name} resolves the Deno host outside the entry/seam`,
    ]);
  }
  expect(spawnHostFindings("main.ts", 'const host = "Deno";\n')).toEqual([]);
  expect(spawnHostFindings("exec.ts", "new Deno.Command('x');\n")).toEqual([]);
});

test("the exec boundary forbids probe evasion such as assembled runtime names", () => {
  const runtime = readFileSync(new URL("../src/runtime.ts", import.meta.url), "utf8");
  expect(runtime).not.toMatch(/["']D["']\s*\+\s*["']eno["']/u);
});

test("hostRuntimeIdentity reads mainModule, execPath, and build.standalone from the host seam", () => {
  const baseHost = {
    Command: class {} as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
  };
  expect(
    hostRuntimeIdentity({
      ...baseHost,
      mainModule: "file:///repo/src/main.ts",
      execPath: () => "/opt/deno",
      build: { standalone: true },
    } as unknown as ExecHost),
  ).toEqual({ mainModule: "file:///repo/src/main.ts", execPath: "/opt/deno", standalone: true });
  expect(hostRuntimeIdentity(baseHost as ExecHost)).toEqual({
    mainModule: undefined,
    execPath: undefined,
    standalone: undefined,
  });
  expect(
    hostRuntimeIdentity({
      ...baseHost,
      mainModule: 123,
      execPath: () => 456,
      build: { standalone: "yes" },
    } as unknown as ExecHost),
  ).toEqual({ mainModule: undefined, execPath: undefined, standalone: undefined });
  expect(hostRuntimeIdentity(undefined)).toEqual({ mainModule: undefined, execPath: undefined, standalone: undefined });
});

test("a non-NotFound spawn error is rethrown", async () => {
  const host: ExecHost = {
    Command: class {
      constructor() {
        throw new Error("boom");
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
  };
  await expect(exec(["tool"], {}, host)).rejects.toThrow("boom");
});

test("a stderr overflow is bounded and killed", async () => {
  const fake = fakeHost(() => ({ stderr: "y".repeat(64), signal: "SIGTERM" }));
  const result = await exec(["tool"], { maxBytes: 8 }, fake.host);
  expect(result.error).toMatchObject({ code: "ENOBUFS" });
  expect(fake.childKills).toContain("SIGTERM");
});

test("execText reports a spawn failure", async () => {
  const host: ExecHost = {
    Command: class {
      constructor() {
        throw Object.assign(new Error("not found"), { name: "NotFound" });
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
  };
  await expect(execText(["absent"], {}, host)).rejects.toThrow("spawn absent ENOENT");
});

test("runOwned tolerates EPERM and rethrows any other group-kill failure", async () => {
  const eperm = fakeHost(() => ({ pid: 789 }), {
    killError: Object.assign(new Error("permission"), { code: "EPERM" }),
  });
  await expect(runOwned(["tool"], {}, eperm.host)).resolves.toMatchObject({ status: 0 });
  const generic = fakeHost(() => ({ pid: 790 }), { killError: new Error("boom") });
  await expect(runOwned(["tool"], {}, generic.host)).rejects.toThrow("boom");
});

test("hostRuntimeVersion reads the operational runtime version", () => {
  const runtime = globalThis as { Deno?: unknown };
  const before = runtime.Deno;
  try {
    runtime.Deno = { version: { deno: "1.44.0" } };
    expect(hostRuntimeVersion()).toBe("1.44.0");
  } finally {
    runtime.Deno = before;
  }
});

test("hostRuntimeVersion is undefined when the host, version or deno value is absent", () => {
  const runtime = globalThis as { Deno?: unknown };
  const before = runtime.Deno;
  try {
    runtime.Deno = { version: {} };
    expect(hostRuntimeVersion()).toBeUndefined();
    runtime.Deno = {};
    expect(hostRuntimeVersion()).toBeUndefined();
    runtime.Deno = undefined;
    expect(hostRuntimeVersion()).toBeUndefined();
  } finally {
    runtime.Deno = before;
  }
});
