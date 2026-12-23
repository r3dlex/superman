import { expect, test } from "vitest";
import { prepareOnce } from "./support/prepareOnce.ts";

function recordHooks() {
  const beforeFile: (() => Promise<void>)[] = [];
  const beforeTest: (() => void)[] = [];
  return {
    hooks: {
      beforeAll: (hook: () => Promise<void>) => beforeFile.push(hook),
      beforeEach: (hook: () => void) => beforeTest.push(hook),
    },
    startFile: async () => {
      for (const hook of beforeFile) await hook();
    },
    startTest: () => {
      for (const hook of beforeTest) hook();
    },
  };
}

test("a preparation that succeeds runs once for several tests", async () => {
  const run = recordHooks();
  let preparations = 0;
  prepareOnce(() => {
    preparations += 1;
  }, run.hooks);
  await run.startFile();
  run.startTest();
  run.startTest();
  expect(preparations).toBe(1);
});

test("a preparation that throws lets the file start and fails every test with its error", async () => {
  const run = recordHooks();
  const broken = new Error("fixture is broken");
  prepareOnce(() => {
    throw broken;
  }, run.hooks);
  await expect(run.startFile()).resolves.toBeUndefined();
  expect(run.startTest).toThrow(broken);
  expect(run.startTest).toThrow(broken);
});

test("a preparation that rejects fails every test with its error", async () => {
  const run = recordHooks();
  const broken = new Error("fixture is broken");
  prepareOnce(() => Promise.reject(broken), run.hooks);
  await run.startFile();
  expect(run.startTest).toThrow(broken);
});
