import { run } from "./cli.ts";
import { listenForStop, requestedStop, type Stop, type StopHost } from "./exec.ts";

type Host = StopHost & {
  args: string[];
  stdout: { writeSync(bytes: Uint8Array): number };
  stderr: { writeSync(bytes: Uint8Array): number };
  exit(code: number): void;
};

const host = (globalThis as unknown as { Deno: Host }).Deno;
const encoder = new TextEncoder();
const end = ({ signal, exitCode }: Stop): void => {
  host.stderr.writeSync(encoder.encode(`superman: stopped by ${signal}\n`));
  host.exit(exitCode);
};
listenForStop(host, end);
const result = await run(host.args, { cwd: host.cwd(), host });
host.stdout.writeSync(encoder.encode(result.stdout));
host.stderr.writeSync(encoder.encode(result.stderr));
const stop = requestedStop();
if (stop) end(stop);
else host.exit(result.code);
