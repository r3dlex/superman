import { expect } from "vitest";

type VitestWorkerState = {
  config?: {
    coverage?: {
      enabled?: boolean;
    };
  };
};

type StrykerGlobalState = {
  __stryker__?: unknown;
  __stryker2__?: unknown;
};

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as PromiseLike<unknown>).then === "function"
  );
}

export function isUnderStryker(): boolean {
  const g = globalThis as StrykerGlobalState;
  return (
    g.__stryker__ !== undefined || g.__stryker2__ !== undefined || process.env.STRYKER_MUTATOR_WORKER !== undefined
  );
}

export function isCoverageInstrumented(): boolean {
  if (process.env.NODE_V8_COVERAGE || "__coverage__" in globalThis) return true;
  const worker = (globalThis as { __vitest_worker__?: VitestWorkerState }).__vitest_worker__;
  return worker?.config?.coverage?.enabled === true;
}

export function cpuElapsedMs(start: NodeJS.CpuUsage): number {
  const delta = process.cpuUsage(start);
  return (delta.user + delta.system) / 1000;
}

export function measureCpuMs(fn: () => Promise<void>): Promise<number>;
export function measureCpuMs(fn: () => void): number;
export function measureCpuMs(fn: () => void | Promise<void>): number | Promise<number> {
  const start = process.cpuUsage();
  const result: unknown = fn();
  if (isPromiseLike(result)) {
    return Promise.resolve(result).then(() => cpuElapsedMs(start));
  }
  return cpuElapsedMs(start);
}

export function expectWithinCpuBudget(
  cpuMs: number,
  options: { localMs: number; ciOrCoverageMs: number; skipUnderStryker?: boolean; strykerMs?: number },
): void {
  if (isUnderStryker()) {
    if (options.skipUnderStryker === true) return;
    expect(cpuMs).toBeLessThan(options.strykerMs ?? options.ciOrCoverageMs);
    return;
  }
  const ceilingMs = process.env.CI || isCoverageInstrumented() ? options.ciOrCoverageMs : options.localMs;
  expect(cpuMs).toBeLessThan(ceilingMs);
}

export function scaledTimingBudgetMs(
  baseMs: number,
  options: { ciOrCoverageMultiplier?: number; strykerMultiplier?: number; maxStrykerMs?: number } = {},
): number {
  const ciOrCoverageMultiplier = options.ciOrCoverageMultiplier ?? 3;
  const strykerMultiplier = options.strykerMultiplier ?? 4;
  if (isUnderStryker()) {
    const effectiveMultiplier =
      process.env.CI || isCoverageInstrumented()
        ? Math.max(strykerMultiplier, ciOrCoverageMultiplier)
        : strykerMultiplier;
    const scaled = Math.round(baseMs * effectiveMultiplier);
    return options.maxStrykerMs !== undefined ? Math.min(scaled, options.maxStrykerMs) : scaled;
  }
  if (process.env.CI || isCoverageInstrumented()) {
    return Math.round(baseMs * ciOrCoverageMultiplier);
  }
  return baseMs;
}
