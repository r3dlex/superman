import { expect, test } from "vitest";
import { runOwned } from "../../src/exec.ts";
import { nodeHost } from "../support/execHost.ts";

const POLL_MS = 20;
const GRACE_MS = 2_000;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function outlivesItsOwner(pid: number): Promise<boolean> {
  for (let waited = 0; waited < GRACE_MS && isAlive(pid); waited += POLL_MS) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  const survived = isAlive(pid);
  if (survived) process.kill(pid, "SIGKILL");
  return survived;
}

function backgroundPid(stdout: string): number {
  if (!/^[1-9]\d*\n$/u.test(stdout)) throw new Error(`no background pid in ${JSON.stringify(stdout)}`);
  return Number(stdout);
}

test("an owned child's process group is killed with it", async () => {
  const owned = await runOwned(["sh", "-c", 'sleep 30 >/dev/null 2>&1 & echo "$!"'], {}, nodeHost());
  const survived = await outlivesItsOwner(backgroundPid(owned.stdout));

  expect(owned.status).toBe(0);
  expect(survived).toBe(false);
});

test("an owned child that leaves no process behind returns its own result", async () => {
  const owned = await runOwned(["sh", "-c", "echo done; exit 3"], {}, nodeHost());

  expect(owned).toMatchObject({ status: 3, stdout: "done\n" });
});
