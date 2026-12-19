import { run } from "./cli.ts";
import type { ExecHost } from "./exec.ts";

type Host = {
  args: string[];
  cwd(): string;
  stdout: { writeSync(bytes: Uint8Array): number };
  stderr: { writeSync(bytes: Uint8Array): number };
  exit(code: number): void;
};

const host = (globalThis as unknown as { Deno: Host }).Deno;
const result = await run(host.args, { cwd: host.cwd(), host: host as unknown as ExecHost });
const encoder = new TextEncoder();
host.stdout.writeSync(encoder.encode(result.stdout));
host.stderr.writeSync(encoder.encode(result.stderr));
host.exit(result.code);
