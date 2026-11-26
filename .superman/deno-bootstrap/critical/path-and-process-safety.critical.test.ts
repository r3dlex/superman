// Critical case: path-and-process-safety (Deno twin).
// Decision: exec.ts, runOwned's process-group kill after the owned child ends.
//
// A fixture driver, written outside the Deno root, imports the twin's own exec
// seam and runs a middle child under runOwned with a short bound. The middle
// child starts a grandchild that would outlive it, waits until the grandchild
// has written its pid, and then never returns. The case reads whether the
// grandchild survived the bounded child.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { childEnvironment, DENO_ROOT, ownedDirectory, runDeno } from "./bridge.ts";

const GRANDCHILD = `await Deno.writeTextFile(Deno.args[0]!, String(Deno.pid));
await new Promise((resolve) => setTimeout(resolve, 30000));
`;

const MIDDLE = `import { denoPermissions, spawn } from "SEAM_URL";
const root = Deno.env.get("SUPERMAN_DRIVER_ROOT")!;
const deno = Deno.env.get("SUPERMAN_DRIVER_DENO")!;
spawn(deno, ["run", ...denoPermissions({ write: [root] }), root + "/grandchild.ts", root + "/grandchild.pid"], {
  stdio: ["ignore", "pipe", "pipe"],
});
for (;;) {
  try {
    Deno.statSync(root + "/grandchild.pid");
    break;
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
await new Promise(() => {});
`;

const DRIVER = `import { denoPermissions, runOwned } from "SEAM_URL";
const root = Deno.env.get("SUPERMAN_DRIVER_ROOT")!;
const deno = Deno.env.get("SUPERMAN_DRIVER_DENO")!;
const result = await runOwned(deno, ["run", ...denoPermissions({ write: [root], env: true, run: [deno] }), root + "/middle.ts"], { timeout: 10000 });
console.log(JSON.stringify({ code: result.error?.code, signal: result.signal, status: result.status }));
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Wait a second for a process to disappear. A working group kill ends it within milliseconds. */
async function gone(pid: number): Promise<boolean> {
  const deadline = Date.now() + 1_000;
  while (alive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  return !alive(pid);
}

test("an owned child's process group is killed with it", async () => {
  const owned = ownedDirectory("owned-child");
  const pidPath = join(owned, "grandchild.pid");
  // The grandchild is reaped whatever the assertions find, so a mutant that leaves it alive leaks nothing.
  onTestFinished(() => {
    try {
      process.kill(Number(readFileSync(pidPath, "utf8")), "SIGKILL");
    } catch {
      // The pid was never written or the process is gone, so there is nothing to end.
    }
  });
  const seam = pathToFileURL(join(DENO_ROOT, "exec.ts")).href;
  writeFileSync(join(owned, "grandchild.ts"), GRANDCHILD);
  writeFileSync(join(owned, "middle.ts"), MIDDLE.replace("SEAM_URL", seam));
  const driver = join(owned, "driver.ts");
  writeFileSync(driver, DRIVER.replace("SEAM_URL", seam));
  const deno = process.env.SUPERMAN_DENO_BIN ?? "";
  runDeno(driver, [], {
    cwd: owned,
    env: childEnvironment(owned, { SUPERMAN_DRIVER_ROOT: owned, SUPERMAN_DRIVER_DENO: deno }),
  });
  const pid = Number(readFileSync(pidPath, "utf8"));
  expect(pid).toBeGreaterThan(0);
  // The intended rejection assertion: nothing the bounded child started outlives it.
  expect({ grandchildEnded: await gone(pid) }).toEqual({ grandchildEnded: true });
});
