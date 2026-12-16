import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  DEFAULT_LINUX_GLIBC_PATHS,
  DEFAULT_LINUX_MUSL_DIR,
  probeDarwinVirtualization,
  probeLinuxLibc,
  probeLinuxVirtualization,
  readGlibcVersionFromReport,
  readHostCpu,
  readHostKernel,
  readHostLibc,
  readHostVirtualization,
  resolveRunnerImageIdentity,
} from "../src/cache/hostProbe.ts";
import { hashBytes } from "../src/cache/key.ts";
import { canonicalJson } from "../src/canonicalJson.ts";
import { sha } from "./support/gateCacheFixtures.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Linux libc probing", () => {
  test("exports standard Linux musl directory and glibc candidate paths", () => {
    expect(DEFAULT_LINUX_MUSL_DIR).toBe("/lib");
    expect(DEFAULT_LINUX_GLIBC_PATHS).toEqual([
      "/lib/x86_64-linux-gnu/libc.so.6",
      "/lib/aarch64-linux-gnu/libc.so.6",
      "/lib64/libc.so.6",
      "/usr/lib/libc.so.6",
      "/usr/lib/x86_64-linux-gnu/libc.so.6",
      "/usr/lib/aarch64-linux-gnu/libc.so.6",
    ]);
  });

  test("readGlibcVersionFromReport returns undefined for missing or blank report headers and extracts version text", () => {
    expect(readGlibcVersionFromReport({})).toBeUndefined();
    expect(readGlibcVersionFromReport({ report: {} })).toBeUndefined();
    expect(readGlibcVersionFromReport({ report: { getReport: () => undefined as never } })).toBeUndefined();
    expect(readGlibcVersionFromReport({ report: { getReport: () => ({}) } })).toBeUndefined();
    expect(
      readGlibcVersionFromReport({ report: { getReport: () => ({ header: { glibcVersionRuntime: "  " } }) } }),
    ).toBeUndefined();
    expect(
      readGlibcVersionFromReport({ report: { getReport: () => ({ header: { glibcVersionRuntime: "2.39" } }) } }),
    ).toBe("2.39");
  });

  test("probeLinuxLibc hashes sorted musl loaders deterministically and changes digest when bytes change", () => {
    const dir = makeTempDir("superman-hostprobe-musl-");
    const muslDir = join(dir, "musl");
    mkdirSync(join(muslDir, "ld-musl-0dir.so.1"), { recursive: true });
    writeFileSync(join(muslDir, "ld-musl-wrong.so.2"), "ignored-suffix");
    writeFileSync(join(muslDir, "other-x86_64.so.1"), "ignored-prefix");
    writeFileSync(join(muslDir, "ld-musl-\uFF01.so.1"), "musl-ff01-v1");
    writeFileSync(join(muslDir, "ld-musl-\u{1F600}.so.1"), "musl-1f600-v1");

    const first = probeLinuxLibc({ muslDir, glibcPaths: [], readGlibcReportVersion: () => "2.39" });
    expect(first).toBe(`musl-${hashBytes("musl-1f600-v1")}`);

    writeFileSync(join(muslDir, "ld-musl-\u{1F600}.so.1"), "musl-1f600-v2");
    const second = probeLinuxLibc({ muslDir, glibcPaths: [], readGlibcReportVersion: () => "2.39" });
    expect(second).toBe(`musl-${hashBytes("musl-1f600-v2")}`);
    expect(second).not.toBe(first);
  });

  test("probeLinuxLibc falls back from musl to glibc library bytes and then runtime report version", () => {
    const dir = makeTempDir("superman-hostprobe-glibc-");
    const glibcFile = join(dir, "libc.so.6");
    writeFileSync(glibcFile, "glibc-bytes-v1");

    const first = probeLinuxLibc({
      muslDir: join(dir, "missing-musl"),
      glibcPaths: [join(dir, "missing-libc.so.6"), glibcFile],
      readGlibcReportVersion: () => "2.39",
    });
    expect(first).toBe(`glibc-${hashBytes("glibc-bytes-v1")}`);

    writeFileSync(glibcFile, "glibc-bytes-v2");
    const second = probeLinuxLibc({
      muslDir: join(dir, "missing-musl"),
      glibcPaths: [glibcFile],
      readGlibcReportVersion: () => "2.39",
    });
    expect(second).not.toBe(first);

    expect(
      probeLinuxLibc({
        muslDir: join(dir, "missing-musl"),
        glibcPaths: [join(dir, "missing-libc.so.6")],
        readGlibcReportVersion: () => "2.39",
      }),
    ).toBe("glibc-2.39");
    expect(
      probeLinuxLibc({
        muslDir: join(dir, "missing-musl"),
        glibcPaths: [],
        readGlibcReportVersion: () => "   ",
      }),
    ).toBeUndefined();
    expect(
      probeLinuxLibc({
        muslDir: join(dir, "missing-musl"),
        glibcPaths: [],
        readGlibcReportVersion: () => {
          throw new Error("denied");
        },
      }),
    ).toBeUndefined();
  });

  test("readHostLibc honors override, env, OS gate, custom probe, and default process report fallback", () => {
    const dir = makeTempDir("superman-hostprobe-readlibc-");
    expect(readHostLibc("", { SUPERMAN_HOST_LIBC: "glibc-2.39" }, "linux", { libc: () => "musl-1.2" })).toBe("");
    expect(readHostLibc("musl-ovr", { SUPERMAN_HOST_LIBC: "glibc-2.39" }, "linux", { libc: () => "musl-1.2" })).toBe(
      "musl-ovr",
    );
    expect(readHostLibc(undefined, { SUPERMAN_HOST_LIBC: "glibc-env" }, "darwin", { libc: () => "musl-1.2" })).toBe(
      "glibc-env",
    );
    expect(readHostLibc(undefined, {}, "darwin", { libc: () => "musl-1.2" })).toBeUndefined();
    expect(readHostLibc(undefined, {}, "linux", { libc: () => "musl-probe" })).toBe("musl-probe");
    expect(readHostLibc(undefined, {}, "linux", { libc: () => "   " })).toBeUndefined();
    expect(
      readHostLibc(undefined, {}, "linux", {
        libc: () => {
          throw new Error("NotCapable");
        },
      }),
    ).toBeUndefined();

    const origReport = process.report;
    const fakeReport = { getReport: () => ({ header: { glibcVersionRuntime: "2.39" } }) };
    Object.defineProperty(process, "report", { value: fakeReport, configurable: true, writable: true });
    try {
      expect(readGlibcVersionFromReport()).toBe("2.39");
      expect(probeLinuxLibc({ muslDir: join(dir, "missing-musl"), glibcPaths: [] })).toBe("glibc-2.39");
      const probedOnLinux = readHostLibc(undefined, {}, "linux", {});
      expect(probedOnLinux).toBeTruthy();
      expect(probedOnLinux?.startsWith("glibc-") || probedOnLinux?.startsWith("musl-")).toBe(true);
    } finally {
      Object.defineProperty(process, "report", { value: origReport, configurable: true, writable: true });
    }
  });
});

describe("Host kernel and CPU probing", () => {
  test("readHostKernel prefers explicit override, then SUPERMAN_HOST_KERNEL, then release probe", () => {
    expect(readHostKernel("", { SUPERMAN_HOST_KERNEL: "6.9.0" }, { release: () => "6.8.0" })).toBe("");
    expect(readHostKernel("7.0.0", { SUPERMAN_HOST_KERNEL: "6.9.0" }, { release: () => "6.8.0" })).toBe("7.0.0");
    expect(readHostKernel(undefined, { SUPERMAN_HOST_KERNEL: "6.9.0" }, { release: () => "6.8.0" })).toBe("6.9.0");
    expect(readHostKernel(undefined, {}, { release: () => "6.8.0" })).toBe("6.8.0");
    expect(
      readHostKernel(
        undefined,
        {},
        {
          release: () => {
            throw new Error("denied");
          },
        },
      ),
    ).toBe("");
  });

  test("readHostCpu prefers explicit override, then SUPERMAN_HOST_CPU, then trimmed first CPU model", () => {
    expect(readHostCpu("", { SUPERMAN_HOST_CPU: "xeon" }, { cpus: () => [{ model: "Apple M3" }] })).toBe("");
    expect(readHostCpu("ovr-cpu", { SUPERMAN_HOST_CPU: "xeon" }, { cpus: () => [{ model: "Apple M3" }] })).toBe(
      "ovr-cpu",
    );
    expect(readHostCpu(undefined, { SUPERMAN_HOST_CPU: "xeon" }, { cpus: () => [{ model: "Apple M3" }] })).toBe("xeon");
    expect(readHostCpu(undefined, {}, { cpus: () => [{ model: "  Apple M3  " }] })).toBe("Apple M3");
    expect(readHostCpu(undefined, {}, { cpus: () => [] })).toBe("");
    expect(readHostCpu(undefined, {}, { cpus: () => [{}] })).toBe("");
    expect(readHostCpu(undefined, {}, { cpus: () => [{ model: "   " }] })).toBe("");
    expect(
      readHostCpu(
        undefined,
        {},
        {
          cpus: () => {
            throw new Error("denied");
          },
        },
      ),
    ).toBe("");
  });
});

describe("Virtualization probing on Linux and Darwin", () => {
  const makeVirtProbe = () => {
    const probeDir = makeTempDir("superman-hostprobe-virt-");
    const dockerFile = join(probeDir, "dockerenv");
    const podmanFile = join(probeDir, "containerenv");
    const hvTypeFile = join(probeDir, "hypervisor_type");
    const vendorFile = join(probeDir, "sys_vendor");
    const productFile = join(probeDir, "product_name");
    const cpuInfoFile = join(probeDir, "cpuinfo");
    return {
      dockerFile,
      podmanFile,
      vendorFile,
      productFile,
      cpuInfoFile,
      probePaths: () => ({
        dockerEnvPath: dockerFile,
        podmanEnvPath: podmanFile,
        hypervisorTypePath: hvTypeFile,
        dmiPaths: [vendorFile, productFile],
        cpuInfoPath: cpuInfoFile,
      }),
    };
  };

  test("probeLinuxVirtualization detects docker and podman container marker files", () => {
    const { dockerFile, podmanFile, probePaths } = makeVirtProbe();
    expect(probeLinuxVirtualization(probePaths())).toBe("");
    writeFileSync(dockerFile, "");
    expect(probeLinuxVirtualization(probePaths())).toBe("docker");
    rmSync(dockerFile);
    writeFileSync(podmanFile, "");
    expect(probeLinuxVirtualization(probePaths())).toBe("podman");
  });

  test.each([
    ["KVM", "kvm"],
    ["LINUX,DUMMY-VIRT", "kvm"],
    ["QEMU", "qemu"],
    ["VMware", "vmware"],
    ["VirtualBox", "virtualbox"],
    ["innotek GmbH", "virtualbox"],
    ["Xen", "xen"],
    ["Hyper-V", "hyper-v"],
    ["Microsoft,HyperV", "hyper-v"],
    ["Virtual Machine", "hyper-v"],
    ["Amazon EC2", "aws-ec2"],
    ["Google Compute Engine", "gce"],
    ["Parallels", "parallels"],
    ["Bochs", "bochs"],
    ["OpenStack Nova", "openstack"],
    ["Apple Virtualization", "apple-vz"],
  ] as const)("probeLinuxVirtualization maps DMI token %s to %s", (token, expectedLabel) => {
    const { vendorFile, productFile, probePaths } = makeVirtProbe();
    writeFileSync(vendorFile, `${token}\n`);
    writeFileSync(productFile, "Generic\n");
    expect(probeLinuxVirtualization(probePaths())).toBe(expectedLabel);
  });

  test("probeLinuxVirtualization matches hyper-v across split vendor/product files and NUL-separated bytes", () => {
    const { vendorFile, productFile, probePaths } = makeVirtProbe();
    writeFileSync(vendorFile, "Virtual\n");
    writeFileSync(productFile, "Machine\n");
    expect(probeLinuxVirtualization(probePaths())).toBe("hyper-v");
    writeFileSync(vendorFile, "virtual\0machine\0");
    rmSync(productFile);
    expect(probeLinuxVirtualization(probePaths())).toBe("hyper-v");
  });

  test("probeLinuxVirtualization classifies bare-metal DMI and cpuinfo hypervisor flag boundaries", () => {
    const { vendorFile, productFile, cpuInfoFile, probePaths } = makeVirtProbe();
    writeFileSync(cpuInfoFile, "flags : fpu vme sse2\n");
    expect(probeLinuxVirtualization(probePaths())).toBe("");
    rmSync(cpuInfoFile);

    writeFileSync(vendorFile, "Dell Inc.\n");
    writeFileSync(productFile, "PowerEdge R650\n");
    expect(probeLinuxVirtualization(probePaths())).toBe("");

    writeFileSync(cpuInfoFile, "flags : fpu vme HYPERVISOR\n");
    expect(probeLinuxVirtualization(probePaths())).toBe("hypervisor");
    writeFileSync(cpuInfoFile, "flags : fpu vme myhypervisor\n");
    expect(probeLinuxVirtualization(probePaths())).toBe("none");
    writeFileSync(cpuInfoFile, "flags : fpu vme hypervisorx\n");
    expect(probeLinuxVirtualization(probePaths())).toBe("none");
    writeFileSync(cpuInfoFile, "flags : fpu vme sse2\n");
    expect(probeLinuxVirtualization(probePaths())).toBe("none");
  });

  test("probeLinuxVirtualization reads /sys/hypervisor/type and ARM64 Device Tree NUL-delimited files", () => {
    const dtDir = makeTempDir("superman-hostprobe-dt-");
    const absent = join(dtDir, "absent");
    const hvTypeFile = join(dtDir, "hypervisor-type");
    const dtModel = join(dtDir, "dt-model");
    const dtCompat = join(dtDir, "dt-compatible");
    const cpuInfo = join(dtDir, "cpuinfo");
    const opts = (hypervisorTypePath = absent) => ({
      dockerEnvPath: absent,
      podmanEnvPath: absent,
      hypervisorTypePath,
      dmiPaths: [dtModel, dtCompat],
      cpuInfoPath: cpuInfo,
    });

    writeFileSync(hvTypeFile, "HyperV\n");
    expect(probeLinuxVirtualization(opts(hvTypeFile))).toBe("hyper-v");
    writeFileSync(hvTypeFile, "Xen\n");
    expect(probeLinuxVirtualization(opts(hvTypeFile))).toBe("xen");
    writeFileSync(hvTypeFile, " ACRN\n");
    expect(probeLinuxVirtualization(opts(hvTypeFile))).toBe("acrn");
    rmSync(hvTypeFile);

    writeFileSync(dtModel, "linux,dummy-virt\0");
    writeFileSync(dtCompat, "linux,dummy-virt\0");
    expect(probeLinuxVirtualization(opts())).toBe("kvm");

    writeFileSync(dtModel, "\0\0");
    writeFileSync(dtCompat, "\0");
    expect(probeLinuxVirtualization(opts())).toBe("");

    writeFileSync(dtModel, "Raspberry Pi 5 Model B\0");
    writeFileSync(dtCompat, "raspberrypi,5-model-b\0brcm,bcm2712\0");
    writeFileSync(cpuInfo, "Features : fp asimd evtstrm\n");
    expect(probeLinuxVirtualization(opts())).toBe("none");
  });

  test("probeDarwinVirtualization distinguishes Apple Virtualization VMs, bare-metal Apple Silicon, and unknown strings", () => {
    expect(probeDarwinVirtualization("Darwin Kernel Version 24.0.0: root:xnu/RELEASE_ARM64_VMAPPLE")).toBe("apple-vz");
    expect(probeDarwinVirtualization("Darwin Kernel Version 24.0.0: root:xnu/RELEASE_ARM64_VMAPPLEX")).toBe("");
    expect(probeDarwinVirtualization("Darwin Kernel Version 27.2.0: root:xnu/RELEASE_ARM64_T8142")).toBe("none");
    expect(probeDarwinVirtualization("Darwin Kernel Version 27.2.0: root:xnu/RELEASE_ARM64_T8142X")).toBe("");
    expect(probeDarwinVirtualization("Darwin Kernel Version 27.2.0: root:xnu/RELEASE_ARM64_T")).toBe("");
    expect(probeDarwinVirtualization("Darwin Kernel Version 23.0.0: root:xnu/RELEASE_X86_64")).toBe("");
    expect(probeDarwinVirtualization("")).toBe("");
  });

  test("readHostVirtualization resolves override, env, custom probe, OS-specific probe, and fails closed on errors", () => {
    const dir = makeTempDir("superman-hostprobe-readvirt-");
    const dockerFile = join(dir, "dockerenv");
    writeFileSync(dockerFile, "");
    const linuxOpts = { dockerEnvPath: dockerFile };

    expect(readHostVirtualization("", { SUPERMAN_HOST_VIRTUALIZATION: "kvm" }, "linux", {})).toBe("");
    expect(readHostVirtualization(undefined, { SUPERMAN_HOST_VIRTUALIZATION: " kvm " }, "linux", {})).toBe("kvm");
    expect(readHostVirtualization(undefined, {}, "linux", { virtualization: () => "  " })).toBe("");
    expect(readHostVirtualization(undefined, {}, "linux", { virtualization: () => " kvm " })).toBe("kvm");
    expect(readHostVirtualization(undefined, {}, "linux", { virtualization: () => undefined })).toBe("");
    expect(
      readHostVirtualization(undefined, {}, "linux", {
        virtualization: () => {
          throw new Error("denied");
        },
      }),
    ).toBe("");
    expect(readHostVirtualization(undefined, {}, "linux", { linuxProbeOptions: linuxOpts })).toBe("docker");
    expect(
      readHostVirtualization(undefined, {}, "darwin", {
        version: () => "Darwin Kernel Version 24.0.0: root:xnu/RELEASE_ARM64_VMAPPLE",
      }),
    ).toBe("apple-vz");
    expect(
      readHostVirtualization(undefined, {}, "darwin", {
        version: () => {
          throw new Error("denied");
        },
      }),
    ).toBe("");
    expect(
      readHostVirtualization(undefined, {}, "win32", {
        linuxProbeOptions: linuxOpts,
        version: () => "Darwin Kernel Version 24.0.0: root:xnu/RELEASE_ARM64_VMAPPLE",
      }),
    ).toBe("");
  });
});

describe("resolveRunnerImageIdentity", () => {
  test("returns explicit override unchanged and returns undefined when image environment variables are absent", () => {
    expect(
      resolveRunnerImageIdentity({ digest: sha("1") }, { ImageOS: "ubuntu24", ImageVersion: "20261201.1" }),
    ).toEqual({ digest: sha("1") });
    expect(resolveRunnerImageIdentity(undefined, {})).toBeUndefined();
  });

  test("hashes ImageOS and ImageVersion canonically and includes version only when ImageVersion is set", () => {
    const imgOsOnly = resolveRunnerImageIdentity(undefined, { ImageOS: "ubuntu24" });
    expect(imgOsOnly).toEqual({ digest: hashBytes(canonicalJson({ imageOs: "ubuntu24", imageVersion: "" })) });
    expect(imgOsOnly && "version" in imgOsOnly).toBe(false);

    const imgVerOnly = resolveRunnerImageIdentity(undefined, { ImageVersion: "20261201.1" });
    expect(imgVerOnly).toEqual({
      digest: hashBytes(canonicalJson({ imageOs: "", imageVersion: "20261201.1" })),
      version: "20261201.1",
    });

    const both1 = resolveRunnerImageIdentity(undefined, { ImageOS: "ubuntu24", ImageVersion: "20261201.1" });
    const both2 = resolveRunnerImageIdentity(undefined, { ImageOS: "ubuntu24", ImageVersion: "20261208.1" });
    expect(both1?.digest).not.toBe(both2?.digest);
  });
});
