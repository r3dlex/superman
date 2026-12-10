// Native binary platform metadata verification (macOS Mach-O LC_BUILD_VERSION,
// codesign, quarantine xattr; Linux ELF interpreter and highest GLIBC version).
// Never substitutes cross-host inspection for native execution evidence.
import { resolve } from "node:path";
import { type ExecHost, runOwned } from "../exec.ts";
import { requireText } from "./common.ts";
import type { LoadedReleasePolicy, ReleasePlatform } from "./manifest.ts";

const INSPECT_TIMEOUT_MS = 30_000;

export type PlatformBinaryInspection = {
  platform: ReleasePlatform;
  nativeHostVerified: boolean;
  minimumOsVerified: boolean;
  signingChecked: boolean;
  quarantineChecked: boolean;
  details: Record<string, unknown>;
  failures: string[];
  unknowns: string[];
};

export function currentHostPlatform(): string {
  return `${process.platform}-${process.arch}`;
}

function parseVersionParts(raw: string): number[] {
  return raw.split(".").map((part) => Number(part));
}

function versionAtMost(observed: string, ceiling: string): boolean {
  const left = parseVersionParts(observed);
  const right = parseVersionParts(ceiling);
  if ([...left, ...right].some((n) => !Number.isInteger(n))) return false;
  const count = Math.max(left.length, right.length);
  for (const i of Array.from({ length: count }, (_, idx) => idx)) {
    const a = left[i] ?? 0;
    const b = right[i] ?? 0;
    if (a < b) return true;
    if (a > b) return false;
  }
  return true;
}

function parseLcBuildVersion(stdout: string): { minos: string | null; sdk: string | null } {
  let inBuildVersion = false;
  let minos: string | null = null;
  let sdk: string | null = null;
  for (const line of stdout.split("\n")) {
    const tokens = line.trim().split(/\s+/u);
    if (tokens[0] === "cmd") {
      inBuildVersion = tokens[1] === "LC_BUILD_VERSION";
      continue;
    }
    if (!inBuildVersion) continue;
    if (tokens[0] === "minos" && tokens[1] && !minos) minos = tokens[1];
    else if (tokens[0] === "sdk" && tokens[1] && !sdk) sdk = tokens[1];
  }
  return { minos, sdk };
}

function parseDarwinLinkedLibraries(stdout: string): string[] {
  const libs: string[] = [];
  for (const line of stdout.split("\n").slice(1)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const libPath = trimmed.split(" (")[0] as string;
    libs.push(libPath);
  }
  return libs;
}

function parseCodesignSignature(text: string): string | null {
  let authority = "";
  let sawSignatureSize = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("Signature=")) {
      const value = line.slice("Signature=".length).trim();
      if (value) return value;
    } else if (line.startsWith("Authority=") && !authority) {
      authority = line.slice("Authority=".length).trim();
    } else if (line.startsWith("Signature size=")) {
      const size = Number(line.slice("Signature size=".length));
      if (Number.isInteger(size) && size > 0) sawSignatureSize = true;
    }
  }
  if (authority) return authority;
  return sawSignatureSize ? "signed" : null;
}

function parseElfInterpreter(stdout: string): string | null {
  const marker = "program interpreter:";
  const start = stdout.indexOf(marker);
  if (start === -1) return null;
  const end = stdout.indexOf("]", start + marker.length);
  if (end === -1) return null;
  return stdout.slice(start + marker.length, end).trim() || null;
}

type BinaryInspectContext = {
  binaryPath: string;
  env: Record<string, string>;
  host: ExecHost | undefined;
  timeoutMs: number;
};

function createInspectState(): { failures: string[]; unknowns: string[]; details: Record<string, unknown> } {
  return { failures: [], unknowns: [], details: {} };
}

async function inspectDarwinBinary(
  ctx: BinaryInspectContext,
  expectedMinos: string,
): Promise<Omit<PlatformBinaryInspection, "platform" | "nativeHostVerified">> {
  const { failures, unknowns, details } = createInspectState();
  const headerProbe = await runOwned(
    ["otool", "-hv", ctx.binaryPath],
    { env: ctx.env, timeoutMs: ctx.timeoutMs },
    ctx.host,
  );
  let archVerified = false;
  if (headerProbe.error || headerProbe.status !== 0) {
    unknowns.push(`otool -hv unavailable or failed: ${headerProbe.error?.message ?? headerProbe.stderr.trim()}`);
  } else {
    const isArm64Exec =
      /\bMH_MAGIC_64\b/u.test(headerProbe.stdout) &&
      /\bARM64\b/u.test(headerProbe.stdout) &&
      /\bEXECUTE\b/u.test(headerProbe.stdout);
    details.cpuType = isArm64Exec ? "ARM64" : "other";
    if (!isArm64Exec) failures.push("macOS Mach-O binary is not ARM64 64-bit executable");
    else archVerified = true;
  }

  const libsProbe = await runOwned(
    ["otool", "-L", ctx.binaryPath],
    { env: ctx.env, timeoutMs: ctx.timeoutMs },
    ctx.host,
  );
  let libsVerified = false;
  if (libsProbe.error || libsProbe.status !== 0) {
    unknowns.push(`otool -L unavailable or failed: ${libsProbe.error?.message ?? libsProbe.stderr.trim()}`);
  } else {
    const linked = parseDarwinLinkedLibraries(libsProbe.stdout);
    details.linkedLibraries = linked;
    const nonSystem = linked.filter((lib) => !lib.startsWith("/usr/lib/") && !lib.startsWith("/System/Library/"));
    if (nonSystem.length) {
      failures.push(`macOS binary links non-system dynamic library: ${nonSystem.join(", ")}`);
    } else {
      libsVerified = true;
    }
  }

  const otool = await runOwned(["otool", "-l", ctx.binaryPath], { env: ctx.env, timeoutMs: ctx.timeoutMs }, ctx.host);
  let minimumOsVerified = false;
  if (otool.error || otool.status !== 0) {
    unknowns.push(`otool unavailable or failed: ${otool.error?.message ?? otool.stderr.trim()}`);
  } else {
    const { minos, sdk } = parseLcBuildVersion(otool.stdout);
    details.minos = minos;
    details.sdk = sdk;
    if (!minos) failures.push("macOS Mach-O LC_BUILD_VERSION minos is missing");
    else if (minos !== expectedMinos) failures.push(`macOS minos ${minos} differs from manifest ${expectedMinos}`);
    else minimumOsVerified = archVerified && libsVerified;
  }

  const codesign = await runOwned(
    ["codesign", "-dv", ctx.binaryPath],
    { env: ctx.env, timeoutMs: ctx.timeoutMs },
    ctx.host,
  );
  const signingText = `${codesign.stdout}\n${codesign.stderr}`;
  let signingChecked = false;
  if (codesign.error) {
    unknowns.push(`codesign inspection unavailable: ${codesign.error.message}`);
  } else {
    signingChecked = true;
    if (codesign.status === 0) {
      details.signature = parseCodesignSignature(signingText) ?? "signed";
      const verify = await runOwned(
        ["codesign", "--verify", "--strict", ctx.binaryPath],
        { env: ctx.env, timeoutMs: ctx.timeoutMs },
        ctx.host,
      );
      details.codesignVerified = !verify.error && verify.status === 0;
      if (!details.codesignVerified) {
        failures.push(`codesign --verify failed: ${verify.error?.message ?? verify.stderr.trim()}`);
      }
    } else {
      details.codesignVerified = false;
      if (/not signed/iu.test(signingText)) {
        details.signature = "unsigned";
        failures.push("macOS ARM64 binary is unsigned (at least adhoc signature is required)");
      } else {
        details.signature = parseCodesignSignature(signingText) ?? "unsigned";
        failures.push(`codesign inspection failed: ${signingText.trim()}`);
      }
    }
  }

  const xattr = await runOwned(
    ["xattr", "-p", "com.apple.quarantine", ctx.binaryPath],
    { env: ctx.env, timeoutMs: ctx.timeoutMs },
    ctx.host,
  );
  let quarantineChecked = false;
  if (xattr.error) {
    unknowns.push(`xattr quarantine inspection unavailable: ${xattr.error.message}`);
  } else if (xattr.status === 0) {
    quarantineChecked = true;
    details.quarantined = true;
    failures.push("macOS binary carries com.apple.quarantine extended attribute");
  } else if (/no such xattr/iu.test(xattr.stderr)) {
    quarantineChecked = true;
    details.quarantined = false;
  } else {
    unknowns.push(`xattr quarantine inspection failed: ${xattr.stderr.trim() || `exit ${String(xattr.status)}`}`);
  }
  return { minimumOsVerified, signingChecked, quarantineChecked, details, failures, unknowns };
}

const VALID_GLIBC_VERSION = /^[0-9]+(?:\.[0-9]+)+$/u;

async function inspectLinuxBinary(
  ctx: BinaryInspectContext,
  platform: "linux-x64" | "linux-arm64",
  expectedInterpreter: string,
  expectedGlibcCeiling: string,
): Promise<Omit<PlatformBinaryInspection, "platform" | "nativeHostVerified">> {
  const { failures, unknowns, details } = createInspectState();
  // Minimal Linux hosts may ship LLVM without binutils; llvm-readelf emits the
  // same headers/sections/dynamic/version view, so accept either real parser.
  let elf: Awaited<ReturnType<typeof runOwned>> | undefined;
  const probeFailures: string[] = [];
  for (const readelf of ["readelf", "llvm-readelf"]) {
    const probe = await runOwned(
      [readelf, "-h", "-l", "-d", "-V", ctx.binaryPath],
      { env: ctx.env, timeoutMs: ctx.timeoutMs },
      ctx.host,
    );
    if (!probe.error && probe.status === 0) {
      elf = probe;
      break;
    }
    probeFailures.push(
      `${readelf}: ${probe.error?.message ?? (probe.stderr.trim() || `exit ${String(probe.status)}`)}`,
    );
  }
  let minimumOsVerified = false;
  if (!elf) {
    unknowns.push(`readelf/llvm-readelf unavailable or failed: ${probeFailures.join("; ")}`);
  } else {
    const elfClass = /^\s*Class:\s+(\S+)/mu.exec(elf.stdout)?.[1] ?? null;
    const elfEndianness = /^\s*Data:.*little endian/mu.test(elf.stdout) ? "LSB" : null;
    const elfType = /^\s*Type:\s+(\S+)/mu.exec(elf.stdout)?.[1] ?? null;
    const elfMachine = /^\s*Machine:\s+(.+?)\s*$/mu.exec(elf.stdout)?.[1] ?? null;
    const interp = parseElfInterpreter(elf.stdout);
    const rawGlibc = [...elf.stdout.matchAll(/\bGLIBC_([^\s,);]+)/gu)].map((m) => m[1] as string);
    const malformed = rawGlibc.filter((ver) => !VALID_GLIBC_VERSION.test(ver));
    const glibcVersions = rawGlibc.filter((ver) => VALID_GLIBC_VERSION.test(ver));
    details.elfClass = elfClass;
    details.elfEndianness = elfEndianness;
    details.elfType = elfType;
    details.elfMachine = elfMachine;
    details.interpreter = interp;
    details.glibcVersions = [...new Set(glibcVersions)].sort();
    if (elfClass !== "ELF64" || elfEndianness !== "LSB" || elfType !== "DYN") {
      failures.push("ELF binary is not ELF64 little-endian PIE");
    }
    const expectedMachine = platform === "linux-x64" ? "X86-64" : "AArch64";
    if (!elfMachine?.includes(expectedMachine)) {
      failures.push(`ELF machine does not match ${platform} (${expectedMachine})`);
    }
    if (/\b(?:ld-musl|libc\.musl)/iu.test(elf.stdout)) {
      failures.push("ELF links unsupported musl runtime (muslSupported is false)");
    }
    if (interp !== expectedInterpreter) {
      failures.push(`ELF interpreter ${String(interp)} disagrees with manifest ${expectedInterpreter}`);
    }
    if (malformed.length) {
      failures.push(`ELF contains malformed GLIBC version token(s): ${[...new Set(malformed)].join(", ")}`);
    }
    if (!glibcVersions.length) {
      failures.push("ELF is missing required GLIBC version symbols");
    }
    const ceilingNum = expectedGlibcCeiling.replace("GLIBC_", "");
    const exceeding = glibcVersions.filter((ver) => !versionAtMost(ver, ceilingNum));
    if (exceeding.length) {
      failures.push(`ELF requires GLIBC higher than ${expectedGlibcCeiling}: ${[...new Set(exceeding)].join(", ")}`);
    }
    if (!failures.length) minimumOsVerified = true;
  }
  return { minimumOsVerified, signingChecked: true, quarantineChecked: true, details, failures, unknowns };
}

export async function inspectPlatformBinary(options: {
  policy: LoadedReleasePolicy;
  platform: ReleasePlatform;
  binaryPath: string;
  host?: ExecHost;
  hostPlatform?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}): Promise<PlatformBinaryInspection> {
  const hostPlat = options.hostPlatform ?? currentHostPlatform();
  const target = options.policy.targetsByPlatform[options.platform];
  if (hostPlat !== options.platform) {
    return {
      platform: options.platform,
      nativeHostVerified: false,
      minimumOsVerified: false,
      signingChecked: false,
      quarantineChecked: false,
      details: { hostPlatform: hostPlat, targetPlatform: options.platform },
      failures: [`cross-host inspection (${hostPlat} vs ${options.platform}) is not native execution evidence`],
      unknowns: [`native execution on ${options.platform} has not been verified`],
    };
  }
  const { env = { PATH: process.env.PATH ?? "/usr/bin:/bin" }, timeoutMs = INSPECT_TIMEOUT_MS } = options;
  const ctx: BinaryInspectContext = {
    binaryPath: resolve(options.binaryPath),
    env,
    host: options.host,
    timeoutMs,
  };
  const inspected =
    options.platform === "darwin-arm64"
      ? await inspectDarwinBinary(ctx, requireText(target.minimumOs.minos, "target.minimumOs.minos"))
      : await inspectLinuxBinary(
          ctx,
          options.platform,
          requireText(target.minimumOs.interpreter, "target.minimumOs.interpreter"),
          requireText(target.minimumOs.highestGlibcSymbol, "target.minimumOs.highestGlibcSymbol"),
        );
  return { platform: options.platform, nativeHostVerified: true, ...inspected };
}
