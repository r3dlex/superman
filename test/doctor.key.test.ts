import { chmodSync, cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";

const directories: string[] = [];
const originalKey = process.env.SUPERMAN_APP_KEY_PATH;

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  if (originalKey === undefined) delete process.env.SUPERMAN_APP_KEY_PATH;
  else process.env.SUPERMAN_APP_KEY_PATH = originalKey;
});

type DoctorRun = (
  args: string[],
  options: { cwd: string; host: ExecHost },
) => Promise<{ code: number; stdout: string; stderr: string }>;

const host: ExecHost = {
  Command: class {
    constructor() {
      throw new Error("doctor must not spawn a process for a key-file mode check");
    }
  } as unknown as ExecHost["Command"],
  kill() {},
  cwd: () => "/fake",
};

function fixture(): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-doctor-key-"));
  directories.push(directory);
  cpSync(new URL("./fixtures/config.valid.json", import.meta.url), join(directory, "superman.config.json"));
  return directory;
}

function key(mode: number): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-key-"));
  directories.push(directory);
  const path = join(directory, "app.pem");
  writeFileSync(path, "not a real key\n");
  chmodSync(path, mode);
  return path;
}

const doctor = (cwd: string) => (run as unknown as DoctorRun)(["doctor"], { cwd, host });

test("a key file wider than 600 fails with one line", async () => {
  process.env.SUPERMAN_APP_KEY_PATH = key(0o644);
  expect(await doctor(fixture())).toEqual({
    code: 1,
    stdout: "",
    stderr: `doctor: app key file is readable by others: ${process.env.SUPERMAN_APP_KEY_PATH}\n`,
  });
});

test("a 600 key file passes the key check", async () => {
  process.env.SUPERMAN_APP_KEY_PATH = key(0o600);
  expect(await doctor(fixture())).toEqual({ code: 0, stdout: "doctor: config ok\n", stderr: "" });
});

test("a missing or unset key file fails closed", async () => {
  process.env.SUPERMAN_APP_KEY_PATH = join(tmpdir(), "superman-key-missing.pem");
  expect(await doctor(fixture())).toEqual({
    code: 1,
    stdout: "",
    stderr: `doctor: app key file is missing: ${process.env.SUPERMAN_APP_KEY_PATH}\n`,
  });
  delete process.env.SUPERMAN_APP_KEY_PATH;
  expect(await doctor(fixture())).toEqual({
    code: 1,
    stdout: "",
    stderr: "doctor: SUPERMAN_APP_KEY_PATH is not set\n",
  });
});
