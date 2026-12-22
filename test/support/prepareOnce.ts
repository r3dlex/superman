import { beforeAll, beforeEach } from "vitest";

type FileHooks = {
  beforeAll(hook: () => Promise<void>): unknown;
  beforeEach(hook: () => void): unknown;
};

export function prepareOnce(prepare: () => void | Promise<void>, hooks: FileHooks = { beforeAll, beforeEach }): void {
  let failure: { error: unknown } | undefined;
  hooks.beforeAll(async () => {
    try {
      await prepare();
    } catch (error) {
      failure = { error };
    }
  });
  hooks.beforeEach(() => {
    if (failure) throw failure.error;
  });
}
