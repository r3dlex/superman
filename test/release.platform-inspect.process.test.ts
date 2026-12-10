// Real-tool process coverage for native binary inspection (ticket 33 review).
// Runs the host's own otool/codesign/xattr or readelf against the running Node
// executable, so a parser drift in the platform tools fails here instead of at
// release time. It does not claim the release policy's minimum OS: those values
// belong to the pinned release binary, not the host toolchain.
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
      // Minimal Linux hosts with neither binutils nor LLVM must report the gap
      // as an unknown; release conformance fails closed on that unknown.
      expect(report.details.elfClass).toBeUndefined();
      expect(report.details.interpreter).toBeUndefined();
    } else {
      expect(report.details.elfClass, report.unknowns.join("; ")).toBe("ELF64");
      expect(String(report.details.elfMachine)).toContain(platform === "linux-x64" ? "X86-64" : "AArch64");
      // Statically linked Node builds have no program interpreter; either way the
      // ELF header and machine must parse with the real tool.
      if (report.details.interpreter !== null) expect(typeof report.details.interpreter).toBe("string");
    }
  }
});
