import { describe, expect, test } from "vitest";
import {
  assertToolAssetAllowed,
  type ToolAssetsDocument,
  type ToolPlatformAsset,
  validateToolAssets,
} from "../src/gates/toolAssets.ts";

const VALID_SHA = "a".repeat(64);
const VALID_BIN_SHA = "b".repeat(64);

function validDoc(): ToolAssetsDocument {
  return {
    archgate: {
      version: "0.61.0",
      status: "accepted",
      approval: "gate1-preparation.md#40",
      "darwin-arm64": {
        url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-darwin-arm64.tar.gz",
        sha256: VALID_SHA,
        status: "accepted",
        approval: "gate1-preparation.md#40",
      },
      "linux-x64": {
        url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-linux-x64.tar.gz",
        sha256: VALID_SHA,
        status: "accepted",
        approval: "gate1-preparation.md#40",
      },
      "linux-arm64": {
        url: "https://github.com/r3dlex/superman/releases/download/archgate-v0.61.0-linux-arm64/archgate-linux-arm64.tar.gz",
        sha256: VALID_SHA,
        binarySha256: VALID_BIN_SHA,
        status: "accepted",
        approval: "gate1-preparation.md#40",
      },
    },
    deno: {
      version: "2.9.8",
      status: "accepted",
      approval: "gate1-preparation.md#40",
      "linux-x64": {
        url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
        sha256: VALID_SHA,
        binarySha256: VALID_BIN_SHA,
        status: "accepted",
        approval: "gate1-preparation.md#40",
      },
    },
  };
}

describe("GC05 tool-assets.json status and approval enforcement", () => {
  test("accepts valid accepted entries with reviewed approval records", () => {
    const doc = validDoc();
    expect(validateToolAssets(doc)).toEqual({ ok: true, errors: [] });
    expect(assertToolAssetAllowed(doc, "deno", "linux-x64", { legKind: "required" })).toEqual({
      ok: true,
      version: "2.9.8",
      status: "accepted",
      approval: "gate1-preparation.md#40",
      asset: doc.deno["linux-x64"],
    });
  });

  test("refuses a candidate entry on a required leg but permits it on a declared candidate leg", () => {
    const doc = validDoc();
    const asset = doc.deno["linux-x64"] as ToolPlatformAsset;
    doc.deno["linux-x64"] = {
      ...asset,
      status: "candidate",
      approval: "gate1-preparation.md#45",
    };
    expect(validateToolAssets(doc)).toEqual({ ok: true, errors: [] });
    const required = assertToolAssetAllowed(doc, "deno", "linux-x64", { legKind: "required" });
    expect(required.ok).toBe(false);
    if (!required.ok) {
      expect(required.reason).toContain("candidate");
      expect(required.reason).toContain("required");
    }
    const candidateLeg = assertToolAssetAllowed(doc, "deno", "linux-x64", { legKind: "candidate" });
    expect(candidateLeg.ok).toBe(true);
    if (candidateLeg.ok) {
      expect(candidateLeg.status).toBe("candidate");
    }
  });

  test("refuses tool-level candidate status on a required leg even if platform entry says accepted", () => {
    const doc = validDoc();
    doc.deno.status = "candidate";
    const required = assertToolAssetAllowed(doc, "deno", "linux-x64", { legKind: "required" });
    expect(required.ok).toBe(false);
    if (!required.ok) expect(required.reason).toContain("candidate");
  });

  test("rejects missing or invalid status, missing approval record, bad digest, and non-GitHub URL", () => {
    const missingStatus = validDoc();
    delete (missingStatus.deno as Record<string, unknown>).status;
    delete (missingStatus.deno["linux-x64"] as Record<string, unknown>).status;
    const r1 = validateToolAssets(missingStatus);
    expect(r1.ok).toBe(false);
    expect(r1.errors.join("\n")).toContain("status is required");

    const badStatus = validDoc();
    (badStatus.deno["linux-x64"] as Record<string, unknown>).status = "pending";
    const r2 = validateToolAssets(badStatus);
    expect(r2.ok).toBe(false);
    expect(r2.errors.join("\n")).toContain("candidate or accepted");

    const missingApproval = validDoc();
    (missingApproval.deno["linux-x64"] as Record<string, unknown>).approval = "   ";
    const r3 = validateToolAssets(missingApproval);
    expect(r3.ok).toBe(false);
    expect(r3.errors.join("\n")).toContain("approval");

    for (const digest of ["not-a-sha", `x${VALID_SHA}`, `${VALID_SHA}x`]) {
      const badSha = validDoc();
      (badSha.deno["linux-x64"] as ToolPlatformAsset).sha256 = digest;
      const r4 = validateToolAssets(badSha);
      expect(r4.ok, digest).toBe(false);
      expect(r4.errors.join("\n"), digest).toContain("sha256");
    }

    const badShaAdmissionDoc = validDoc();
    (badShaAdmissionDoc.deno["linux-x64"] as ToolPlatformAsset).sha256 = "not-a-sha";
    const badShaAdmission = assertToolAssetAllowed(badShaAdmissionDoc, "deno", "linux-x64", { legKind: "required" });
    expect(badShaAdmission.ok).toBe(false);
    if (!badShaAdmission.ok) expect(badShaAdmission.reason).toContain("sha256");

    const badUrl = validDoc();
    (badUrl.deno["linux-x64"] as ToolPlatformAsset).url = "http://evil.example.com/deno.zip";
    const r5 = validateToolAssets(badUrl);
    expect(r5.ok).toBe(false);
    expect(r5.errors.join("\n")).toContain("https://github.com/");

    const badBinSha = validDoc();
    (badBinSha.deno["linux-x64"] as ToolPlatformAsset).binarySha256 = "short";
    const r6 = validateToolAssets(badBinSha);
    expect(r6.ok).toBe(false);
    expect(r6.errors.join("\n")).toContain("binarySha256");
  });

  test("refuses non-object document, empty tool map, missing tool, missing platform, or invalid version", () => {
    expect(validateToolAssets(null).ok).toBe(false);
    expect(validateToolAssets({}).ok).toBe(false);
    const badVer = validDoc();
    badVer.deno.version = "";
    expect(validateToolAssets(badVer).ok).toBe(false);

    const missingTool = assertToolAssetAllowed(validDoc(), "trivy", "linux-x64", { legKind: "required" });
    expect(missingTool.ok).toBe(false);
    const missingPlat = assertToolAssetAllowed(validDoc(), "deno", "darwin-arm64", { legKind: "required" });
    expect(missingPlat.ok).toBe(false);
  });

  test("inherits tool-level accepted status and approval when platform omits them, while still validating both", () => {
    const doc = validDoc();
    delete (doc.deno["linux-x64"] as Record<string, unknown>).status;
    delete (doc.deno["linux-x64"] as Record<string, unknown>).approval;
    expect(validateToolAssets(doc)).toEqual({ ok: true, errors: [] });
    const res = assertToolAssetAllowed(doc, "deno", "linux-x64", { legKind: "required" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.status).toBe("accepted");
      expect(res.approval).toBe("gate1-preparation.md#40");
    }
  });

  test("ignores non-platform metadata keys such as sourceCommit and digests during validation", () => {
    const doc = validDoc();
    (doc.archgate as Record<string, unknown>).sourceCommit = "f65d99f56d02757cca94d53f6d717333770e0170";
    (doc.deno as Record<string, unknown>).digests = [{ name: "runtime-config", path: "a", sha256: VALID_SHA }];
    expect(validateToolAssets(doc)).toEqual({ ok: true, errors: [] });
  });

  test("validates asset URL strictly via URL parsing and rejects spoofed hosts, credentials, @-paths, ports, and control chars", () => {
    const badUrls = [
      "http://github.com/denoland/deno/releases/download/v2.9.8/deno.zip",
      "https://evil.example.com/denoland/deno/releases/download/v2.9.8/deno.zip",
      "https://github.com/@evil/denoland/deno/releases/download/v2.9.8/deno.zip",
      "https://github.com@evil.com/denoland/deno/releases/download/v2.9.8/deno.zip",
      "https://github.com/@evil.com/deno.zip",
      "https://user:pass@github.com/denoland/deno/releases/download/v2.9.8/deno.zip",
      "https://user@github.com/denoland/deno/releases/download/v2.9.8/deno.zip",
      "https://:pass@github.com/denoland/deno/releases/download/v2.9.8/deno.zip",
      "https://github.com:8443/denoland/deno/releases/download/v2.9.8/deno.zip",
      "https://github.com/denoland/deno/releases/download/v2.9.8/deno.zip\n",
      "https://github.com/denoland/deno/releases/download/v2.9.8/deno\x1f.zip",
      "https://github.com/denoland/deno/releases/download/v2.9.8/deno\x7f.zip",
      "https://github.com\\evil.com/denoland/deno/deno.zip",
      "https://github.com/",
      "not-a-url",
      "",
    ];
    for (const url of badUrls) {
      const doc = validDoc();
      (doc.deno["linux-x64"] as ToolPlatformAsset).url = url;
      const res = validateToolAssets(doc);
      expect(res.ok, `expected rejection for URL: ${JSON.stringify(url)}`).toBe(false);
      expect(res.errors.join("\n")).toContain("https://github.com/");
    }
  });

  test("rejects unapproved top-level fields, bad tool/platform shapes, empty platform sets, and metadata-key admission queries", () => {
    expect(validateToolAssets({ ...validDoc(), version: 1 }).ok).toBe(false);
    expect(validateToolAssets({ deno: "not-an-object" }).ok).toBe(false);

    const badToolStatus = validDoc();
    (badToolStatus.deno as Record<string, unknown>).status = "draft";
    expect(validateToolAssets(badToolStatus).ok).toBe(false);

    expect(validateToolAssets({ deno: { version: "2.9.8", status: "accepted", approval: "gate1#1" } }).ok).toBe(false);

    const badPlatform = validDoc();
    (badPlatform.deno as Record<string, unknown>)["linux-x64"] = "not-an-object";
    expect(validateToolAssets(badPlatform).ok).toBe(false);

    const invalidAdmission = assertToolAssetAllowed({}, "deno", "linux-x64", { legKind: "required" });
    expect(invalidAdmission.ok).toBe(false);
    if (!invalidAdmission.ok) expect(invalidAdmission.reason).toContain("non-empty JSON object");

    const withObjMeta = validDoc();
    (withObjMeta.deno as Record<string, unknown>).entrypoint = { nested: true };
    const metaQuery = assertToolAssetAllowed(withObjMeta, "deno", "entrypoint", { legKind: "required" });
    expect(metaQuery.ok).toBe(false);
  });

  test("fails closed on prototype-inherited tool or platform names (__proto__, toString, constructor)", () => {
    const doc = validDoc();
    const protoMissingTool = assertToolAssetAllowed(doc, "trivy", "__proto__", { legKind: "required" });
    expect(protoMissingTool).toEqual({ ok: false, reason: "tool-assets.json: missing tool trivy" });

    const protoTool = assertToolAssetAllowed(doc, "__proto__", "linux-x64", { legKind: "required" });
    expect(protoTool).toEqual({ ok: false, reason: "tool-assets.json: missing tool __proto__" });

    const toStringTool = assertToolAssetAllowed(doc, "toString", "linux-x64", { legKind: "required" });
    expect(toStringTool).toEqual({ ok: false, reason: "tool-assets.json: missing tool toString" });

    const protoPlatform = assertToolAssetAllowed(doc, "deno", "__proto__", { legKind: "required" });
    expect(protoPlatform).toEqual({ ok: false, reason: "tool-assets.json: missing asset deno.__proto__" });

    const toStringPlatform = assertToolAssetAllowed(doc, "deno", "toString", { legKind: "required" });
    expect(toStringPlatform).toEqual({ ok: false, reason: "tool-assets.json: missing asset deno.toString" });
  });
});
