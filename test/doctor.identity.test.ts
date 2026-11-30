import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

type DoctorRun = (
  args: string[],
  options: { cwd: string; host: ExecHost },
) => Promise<{ code: number; stdout: string; stderr: string }>;

const valid = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");

function fixture(login: string): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-doctor-"));
  directories.push(directory);
  const config = JSON.parse(valid) as Record<string, unknown>;
  config.identity = {
    approvers: ["br4vesirrobin"],
    agent: { mode: "machine-user", login },
  };
  writeFileSync(join(directory, "superman.config.json"), `${JSON.stringify(config, null, 2)}\n`);
  return directory;
}

function fakeHost(payload: string, status = 0): { host: ExecHost; calls: { program: string; args: unknown[] }[] } {
  const calls: { program: string; args: unknown[] }[] = [];
  const stream = (text: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
  class FakeCommand {
    constructor(program: string, options: Record<string, unknown>) {
      calls.push({ program, args: options.args as unknown[] });
    }
    spawn() {
      return {
        pid: 1,
        stdout: stream(payload),
        stderr: stream(""),
        status: Promise.resolve({ code: status, signal: null }),
        kill() {},
      };
    }
  }
  return {
    host: {
      Command: FakeCommand as unknown as ExecHost["Command"],
      kill() {},
      cwd: () => "/fake",
    },
    calls,
  };
}

const doctor = (cwd: string, host: ExecHost) => (run as unknown as DoctorRun)(["doctor"], { cwd, host });

test("machine-user mode refuses an agent login that is an approver", async () => {
  const fake = fakeHost('{"login":"br4vesirrobin"}\n');
  const result = await doctor(fixture("br4vesirrobin"), fake.host);
  expect(result).toEqual({
    code: 1,
    stdout: "",
    stderr: "doctor: agent identity is an approver: br4vesirrobin\n",
  });
  expect(fake.calls).toEqual([{ program: "gh", args: ["api", "/user"] }]);
});

test("machine-user mode accepts a non-approver login", async () => {
  const fake = fakeHost('{"login":"r3dlex-bot"}\n');
  expect(await doctor(fixture("r3dlex-bot"), fake.host)).toEqual({
    code: 0,
    stdout: "doctor: config ok\n",
    stderr: "",
  });
});

test("a failed identity read is a tool error, not a green result", async () => {
  const fake = fakeHost("", 1);
  expect(await doctor(fixture("r3dlex-bot"), fake.host)).toEqual({
    code: 2,
    stdout: "",
    stderr: "doctor: identity check failed\n",
  });
});
