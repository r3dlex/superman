import type { TestContext } from "node:test";
import { onTestFinished } from "vitest";

export function fixtureContext(): TestContext {
  return { after: (finalizer: () => void) => void onTestFinished(finalizer) } as unknown as TestContext;
}
