import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { loadReleasePolicy } from "../src/release/manifest.ts";
import { currentHostPlatform, inspectPlatformBinary } from "../src/release/platform-inspect.ts";
import { nodeHost } from "./support/execHost.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("inspectPlatformBinary parses a real native executable with the host platform tools", async () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  const platform = currentHostPlatform() as "darwin-arm64" | "linux-x64" | "linux-arm64";
  expect(policy.targetsByPlatform[platform], `no release target for host ${platform}`).toBeDefined();

  const report = await inspectPlatformBinary({
    policy,
    platform,
    binaryPath: process.execPath,
    hostPlatform: platform,
    host: nodeHost(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });

  expect(report.nativeHostVerified).toBe(true);
  if (platform === "darwin-arm64") {
    expect(report.details.cpuType, report.unknowns.join("; ")).toBe("ARM64");
    expect(typeof report.details.minos).toBe("string");
  } else {
    const noReadelf = report.unknowns.some((unknown: string) =>
      unknown.includes("readelf/llvm-readelf unavailable or failed"),
    );
    if (noReadelf) {
      expect(report.details.elfClass).toBeUndefined();
      expect(report.details.interpreter).toBeUndefined();
    } else {
      expect(report.details.elfClass, report.unknowns.join("; ")).toBe("ELF64");
      expect(String(report.details.elfMachine)).toContain(platform === "linux-x64" ? "X86-64" : "AArch64");
      if (report.details.interpreter !== null) expect(typeof report.details.interpreter).toBe("string");
    }
  }
});
