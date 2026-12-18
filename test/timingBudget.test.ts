import { describe, expect, test } from "vitest";
import {
  cpuElapsedMs,
  expectWithinCpuBudget,
  isCoverageInstrumented,
  isUnderStryker,
  measureCpuMs,
  scaledTimingBudgetMs,
} from "./support/timingBudget.ts";

type WorkerShape = {
  config?: {
    coverage?: {
      enabled?: boolean;
    };
  };
};

type GlobalInstrumentation = {
  __stryker__?: unknown;
  __stryker2__?: unknown;
  __coverage__?: unknown;
  __vitest_worker__?: WorkerShape;
};

type InstrumentationState = {
  ci?: string;
  nodeV8Coverage?: string;
  strykerWorker?: string;
  strykerGlobal?: boolean;
  stryker2Global?: boolean;
  coverageGlobal?: boolean;
  vitestCoverageEnabled?: boolean;
  partialWorker?: WorkerShape;
};

type GlobalSnapshot = {
  hadStryker: boolean;
  stryker: unknown;
  hadStryker2: boolean;
  stryker2: unknown;
  hadCoverage: boolean;
  coverage: unknown;
  hadWorker: boolean;
  worker: WorkerShape | undefined;
};

function setEnvValue(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function captureEnv(keys: readonly string[]): Map<string, string | undefined> {
  return new Map(keys.map((key) => [key, process.env[key]]));
}

function restoreEnv(saved: Map<string, string | undefined>): void {
  for (const [key, value] of saved) setEnvValue(key, value);
}

function captureGlobals(g: GlobalInstrumentation): GlobalSnapshot {
  return {
    hadStryker: "__stryker__" in g,
    stryker: g.__stryker__,
    hadStryker2: "__stryker2__" in g,
    stryker2: g.__stryker2__,
    hadCoverage: "__coverage__" in g,
    coverage: g.__coverage__,
    hadWorker: "__vitest_worker__" in g,
    worker: g.__vitest_worker__,
  };
}

function restoreGlobals(g: GlobalInstrumentation, snap: GlobalSnapshot): void {
  if (snap.hadStryker) g.__stryker__ = snap.stryker;
  else delete g.__stryker__;
  if (snap.hadStryker2) g.__stryker2__ = snap.stryker2;
  else delete g.__stryker2__;
  if (snap.hadCoverage) g.__coverage__ = snap.coverage;
  else delete g.__coverage__;
  if (snap.hadWorker) g.__vitest_worker__ = snap.worker;
  else delete g.__vitest_worker__;
}

function applyGlobals(
  g: GlobalInstrumentation,
  state: InstrumentationState,
  baseWorker: WorkerShape | undefined,
): void {
  if (state.strykerGlobal) g.__stryker__ = {};
  else delete g.__stryker__;
  if (state.stryker2Global) g.__stryker2__ = {};
  else delete g.__stryker2__;
  if (state.coverageGlobal) g.__coverage__ = {};
  else delete g.__coverage__;
  const seed = state.partialWorker ?? baseWorker;
  const enabled = state.vitestCoverageEnabled ?? false;
  g.__vitest_worker__ = {
    ...seed,
    config: { ...seed?.config, coverage: { ...seed?.config?.coverage, enabled } },
  };
}

function withInstrumentationState<T>(state: InstrumentationState, fn: () => T): T {
  const g = globalThis as GlobalInstrumentation;
  const savedEnv = captureEnv(["CI", "NODE_V8_COVERAGE", "STRYKER_MUTATOR_WORKER"]);
  const savedGlobals = captureGlobals(g);
  try {
    setEnvValue("CI", state.ci);
    setEnvValue("NODE_V8_COVERAGE", state.nodeV8Coverage);
    setEnvValue("STRYKER_MUTATOR_WORKER", state.strykerWorker);
    applyGlobals(g, state, savedGlobals.worker);
    return fn();
  } finally {
    restoreEnv(savedEnv);
    restoreGlobals(g, savedGlobals);
  }
}

describe("timingBudget instrumentation detection", () => {
  test("detects Stryker via __stryker__, __stryker2__, or STRYKER_MUTATOR_WORKER", () => {
    const clean = withInstrumentationState({}, () => isUnderStryker());
    const byV1 = withInstrumentationState({ strykerGlobal: true }, () => isUnderStryker());
    const byV2 = withInstrumentationState({ stryker2Global: true }, () => isUnderStryker());
    const byWorkerEnv = withInstrumentationState({ strykerWorker: "1" }, () => isUnderStryker());

    expect(clean).toBe(false);
    expect(byV1).toBe(true);
    expect(byV2).toBe(true);
    expect(byWorkerEnv).toBe(true);
  });

  test("detects coverage via NODE_V8_COVERAGE, __coverage__, or Vitest worker config", () => {
    const clean = withInstrumentationState({}, () => isCoverageInstrumented());
    const byV8 = withInstrumentationState({ nodeV8Coverage: "v8-coverage-dir" }, () => isCoverageInstrumented());
    const byGlobal = withInstrumentationState({ coverageGlobal: true }, () => isCoverageInstrumented());
    const byWorker = withInstrumentationState({ vitestCoverageEnabled: true }, () => isCoverageInstrumented());
    const byPartialWorker = withInstrumentationState({ partialWorker: {}, vitestCoverageEnabled: true }, () =>
      isCoverageInstrumented(),
    );

    expect(clean).toBe(false);
    expect(byV8).toBe(true);
    expect(byGlobal).toBe(true);
    expect(byWorker).toBe(true);
    expect(byPartialWorker).toBe(true);
  });
});

describe("timingBudget CPU measurement", () => {
  test("measures sync, async, null-returning, and real CPU work without throwing", async () => {
    const start = process.cpuUsage();
    expect(cpuElapsedMs(start)).toBeGreaterThanOrEqual(0);

    let ranSync = false;
    const syncMs = measureCpuMs(() => {
      ranSync = true;
    });
    expect(ranSync).toBe(true);
    expect(syncMs).toBeGreaterThanOrEqual(0);

    const nullCallback = (() => null) as unknown as () => void;
    expect(measureCpuMs(nullCallback)).toBeGreaterThanOrEqual(0);

    let ranAsync = false;
    const asyncMs = await measureCpuMs(async () => {
      await Promise.resolve();
      ranAsync = true;
    });
    expect(ranAsync).toBe(true);
    expect(asyncMs).toBeGreaterThanOrEqual(0);

    const busyMs = measureCpuMs(() => {
      let acc = 0;
      for (let i = 0; i < 200_000; i += 1) acc += i;
      expect(acc).toBeGreaterThan(0);
    });
    expect(busyMs).toBeGreaterThan(0);
    expect(() =>
      withInstrumentationState({}, () => expectWithinCpuBudget(busyMs, { localMs: 0, ciOrCoverageMs: 0 })),
    ).toThrow();
  });
});

function checkBudget(
  state: InstrumentationState,
  cpuMs: number,
  options: Parameters<typeof expectWithinCpuBudget>[1],
): () => void {
  return () => withInstrumentationState(state, () => expectWithinCpuBudget(cpuMs, options));
}

describe("timingBudget CPU budgets", () => {
  test("enforces local and CI/coverage CPU budgets", () => {
    const base = { localMs: 100, ciOrCoverageMs: 500 };
    expect(checkBudget({}, 50, base)).not.toThrow();
    expect(checkBudget({}, 150, base)).toThrow();
    expect(checkBudget({ ci: "true" }, 400, base)).not.toThrow();
    expect(checkBudget({ ci: "true" }, 600, base)).toThrow();
    expect(checkBudget({ nodeV8Coverage: "coverage-dir" }, 400, base)).not.toThrow();
    expect(checkBudget({ nodeV8Coverage: "coverage-dir" }, 600, base)).toThrow();
  });

  test("enforces Stryker CPU budgets unless skipUnderStryker is explicitly true", () => {
    const base = { localMs: 100, ciOrCoverageMs: 500 };
    expect(checkBudget({ strykerGlobal: true }, 9999, { ...base, skipUnderStryker: true })).not.toThrow();
    expect(checkBudget({ strykerWorker: "1" }, 400, base)).not.toThrow();
    expect(checkBudget({ strykerWorker: "1" }, 600, base)).toThrow();
    expect(checkBudget({ stryker2Global: true }, 600, { ...base, skipUnderStryker: false })).toThrow();
    expect(checkBudget({ strykerWorker: "1" }, 1500, { ...base, strykerMs: 2000 })).not.toThrow();
    expect(checkBudget({ strykerWorker: "1" }, 2500, { ...base, strykerMs: 2000 })).toThrow();
  });
});

describe("timingBudget scaling", () => {
  test("scales budgets for local, CI, coverage, Stryker, and capped Stryker ceilings", () => {
    expect(withInstrumentationState({}, () => scaledTimingBudgetMs(1000))).toBe(1000);
    expect(withInstrumentationState({ ci: "true" }, () => scaledTimingBudgetMs(1000))).toBe(3000);
    expect(withInstrumentationState({ nodeV8Coverage: "coverage-dir" }, () => scaledTimingBudgetMs(1000))).toBe(3000);
    expect(withInstrumentationState({ strykerGlobal: true }, () => scaledTimingBudgetMs(1000))).toBe(4000);
    expect(withInstrumentationState({ stryker2Global: true }, () => scaledTimingBudgetMs(1000))).toBe(4000);
    expect(withInstrumentationState({ strykerWorker: "1" }, () => scaledTimingBudgetMs(1000))).toBe(4000);
    expect(
      withInstrumentationState({ strykerGlobal: true, ci: "true" }, () =>
        scaledTimingBudgetMs(1000, { ciOrCoverageMultiplier: 5, strykerMultiplier: 4 }),
      ),
    ).toBe(5000);
    expect(
      withInstrumentationState({ strykerWorker: "1" }, () =>
        scaledTimingBudgetMs(2500, { strykerMultiplier: 1.5, maxStrykerMs: 5000 }),
      ),
    ).toBe(3750);
    expect(
      withInstrumentationState({ strykerWorker: "1", ci: "true" }, () =>
        scaledTimingBudgetMs(4000, { strykerMultiplier: 1.5, maxStrykerMs: 5000 }),
      ),
    ).toBe(5000);
  });
});
