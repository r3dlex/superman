import { existsSync, readdirSync, readFileSync } from "node:fs";
import { version as osVersion } from "node:os";
import { join } from "node:path";
import { compareText } from "../affected/forceFull.ts";
import { canonicalJson } from "../canonicalJson.ts";
import { nonEmptyText } from "../core/json.ts";
import { hashBytes, hashFileBytes } from "./key.ts";
import type { ExecutionIdentityInput } from "./types.ts";

export const DEFAULT_LINUX_MUSL_DIR = "/lib";
export const DEFAULT_LINUX_GLIBC_PATHS = [
  "/lib/x86_64-linux-gnu/libc.so.6",
  "/lib/aarch64-linux-gnu/libc.so.6",
  "/lib64/libc.so.6",
  "/usr/lib/libc.so.6",
  "/usr/lib/x86_64-linux-gnu/libc.so.6",
  "/usr/lib/aarch64-linux-gnu/libc.so.6",
] as const;

type ProcessReportLike = {
  report?: { getReport?: () => { header?: { glibcVersionRuntime?: unknown } } };
};

export function readGlibcVersionFromReport(
  proc: ProcessReportLike = process as unknown as ProcessReportLike,
): string | undefined {
  const getReport = proc.report?.getReport;
  if (typeof getReport !== "function") return undefined;
  return nonEmptyText(getReport.call(proc.report)?.header?.glibcVersionRuntime);
}

export function probeLinuxLibc(
  options: { muslDir?: string; glibcPaths?: readonly string[]; readGlibcReportVersion?: () => string | undefined } = {},
): string | undefined {
  const muslDir = options.muslDir ?? DEFAULT_LINUX_MUSL_DIR;
  try {
    const muslFiles = readdirSync(muslDir)
      .filter((name) => name.startsWith("ld-musl-") && name.endsWith(".so.1"))
      .sort(compareText);
    for (const name of muslFiles) {
      const digest = hashFileBytes(join(muslDir, name));
      if (digest) return `musl-${digest}`;
    }
  } catch {}
  for (const candidate of options.glibcPaths ?? DEFAULT_LINUX_GLIBC_PATHS) {
    const digest = hashFileBytes(candidate);
    if (digest) return `glibc-${digest}`;
  }
  const readReport = options.readGlibcReportVersion ?? readGlibcVersionFromReport;
  try {
    const version = nonEmptyText(readReport());
    if (version) return `glibc-${version}`;
  } catch {}
  return undefined;
}

export function readHostKernel(
  override: string | undefined,
  env: Record<string, string | undefined>,
  probe: { release: () => string },
): string {
  if (override !== undefined) return override;
  const fromEnv = nonEmptyText(env.SUPERMAN_HOST_KERNEL);
  if (fromEnv) return fromEnv;
  let value = "";
  try {
    value = probe.release();
  } catch {}
  return value;
}

const LINUX_HYPERVISOR_TOKENS: readonly [string, string][] = [
  ["kvm", "kvm"],
  ["dummy-virt", "kvm"],
  ["qemu", "qemu"],
  ["vmware", "vmware"],
  ["virtualbox", "virtualbox"],
  ["innotek", "virtualbox"],
  ["xen", "xen"],
  ["hyper-v", "hyper-v"],
  ["hyperv", "hyper-v"],
  ["virtual machine", "hyper-v"],
  ["amazon ec2", "aws-ec2"],
  ["google", "gce"],
  ["parallels", "parallels"],
  ["bochs", "bochs"],
  ["openstack", "openstack"],
  ["apple virtualization", "apple-vz"],
];

const DEFAULT_LINUX_DMI_PATHS = [
  "/sys/class/dmi/id/sys_vendor",
  "/sys/class/dmi/id/product_name",
  "/sys/firmware/devicetree/base/model",
  "/sys/firmware/devicetree/base/compatible",
] as const;

const DEFAULT_LINUX_HYPERVISOR_TYPE_PATH = "/sys/hypervisor/type";

function readOptionalTrimmedText(filePath: string): string {
  let raw = "";
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {}
  return raw.replaceAll("\0", " ").trim();
}

function matchLinuxHypervisor(text: string): string | undefined {
  const lower = text.toLowerCase();
  for (const [token, label] of LINUX_HYPERVISOR_TOKENS) {
    if (lower.includes(token)) return label;
  }
  return undefined;
}

export function probeLinuxVirtualization(
  options: {
    dockerEnvPath?: string;
    podmanEnvPath?: string;
    hypervisorTypePath?: string;
    dmiPaths?: readonly string[];
    cpuInfoPath?: string;
  } = {},
): string {
  if (existsSync(options.dockerEnvPath ?? "/.dockerenv")) return "docker";
  if (existsSync(options.podmanEnvPath ?? "/run/.containerenv")) return "podman";
  const hvType = readOptionalTrimmedText(options.hypervisorTypePath ?? DEFAULT_LINUX_HYPERVISOR_TYPE_PATH);
  if (hvType) return matchLinuxHypervisor(hvType) ?? hvType.toLowerCase();
  const hwTexts: string[] = [];
  for (const path of options.dmiPaths ?? DEFAULT_LINUX_DMI_PATHS) {
    const val = readOptionalTrimmedText(path);
    if (val) hwTexts.push(val);
  }
  const matched = matchLinuxHypervisor(hwTexts.join(" "));
  if (matched) return matched;
  const cpuInfo = readOptionalTrimmedText(options.cpuInfoPath ?? "/proc/cpuinfo");
  if (cpuInfo) {
    if (/\bhypervisor\b/iu.test(cpuInfo)) return "hypervisor";
    if (hwTexts.length > 0) return "none";
  }
  return "";
}

export function probeDarwinVirtualization(versionText: string): string {
  if (/RELEASE_ARM64_VMAPPLE\b/u.test(versionText)) return "apple-vz";
  if (/RELEASE_ARM64_T\d+\b/u.test(versionText)) return "none";
  return "";
}

export function readHostVirtualization(
  override: string | undefined,
  env: Record<string, string | undefined>,
  os: string,
  probe: {
    version?: () => string;
    virtualization?: () => string | undefined;
    linuxProbeOptions?: Parameters<typeof probeLinuxVirtualization>[0];
  },
): string {
  if (override !== undefined) return override;
  const fromEnv = env.SUPERMAN_HOST_VIRTUALIZATION?.trim();
  if (fromEnv) return fromEnv;
  if (probe.virtualization) {
    let custom: string | undefined;
    try {
      custom = probe.virtualization();
    } catch {}
    return custom?.trim() ?? "";
  }
  if (os === "linux") return probeLinuxVirtualization(probe.linuxProbeOptions);
  if (os === "darwin") {
    const readVersion = probe.version ?? osVersion;
    let ver = "";
    try {
      ver = readVersion();
    } catch {}
    return probeDarwinVirtualization(ver);
  }
  return "";
}

export function readHostCpu(
  override: string | undefined,
  env: Record<string, string | undefined>,
  probe: { cpus: () => readonly { model?: string }[] },
): string {
  if (override !== undefined) return override;
  const fromEnv = nonEmptyText(env.SUPERMAN_HOST_CPU);
  if (fromEnv) return fromEnv;
  let list: readonly { model?: string }[] = [];
  try {
    list = probe.cpus();
  } catch {}
  const model = list[0]?.model;
  return model ? model.trim() : "";
}

export function readHostLibc(
  override: string | undefined,
  env: Record<string, string | undefined>,
  os: string,
  probe: { libc?: () => string | undefined },
): string | undefined {
  if (override !== undefined) return override;
  const fromEnv = nonEmptyText(env.SUPERMAN_HOST_LIBC);
  if (fromEnv) return fromEnv;
  if (os !== "linux") return undefined;
  const libcProbe = probe.libc ?? probeLinuxLibc;
  try {
    return nonEmptyText(libcProbe());
  } catch {}
  return undefined;
}

export function resolveRunnerImageIdentity(
  override: ExecutionIdentityInput["imageIdentity"],
  env: Record<string, string | undefined>,
): ExecutionIdentityInput["imageIdentity"] {
  if (override !== undefined) return override;
  const imageOs = nonEmptyText(env.ImageOS);
  const imageVersion = nonEmptyText(env.ImageVersion);
  if (!imageOs && !imageVersion) return undefined;
  return {
    digest: hashBytes(canonicalJson({ imageOs: imageOs ?? "", imageVersion: imageVersion ?? "" })),
    ...(imageVersion ? { version: imageVersion } : {}),
  };
}
