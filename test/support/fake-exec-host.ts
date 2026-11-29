import type { ExecHost } from "../../src/exec.ts";

export type FakeCall = { program: string; options: Record<string, unknown> };
export type FakeChildSpec = {
  stdout?: string;
  stderr?: string;
  code?: number;
  signal?: string | null;
  pid?: number;
  waitForKill?: boolean;
};
export type FakeHost = {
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

export function fakeHost(factory: (call: FakeCall) => FakeChildSpec, options: { killError?: unknown } = {}): FakeHost {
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
      if (!spec.waitForKill) settle({ code: spec.code ?? 0, signal: spec.signal ?? null });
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
