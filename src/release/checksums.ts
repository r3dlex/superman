// Deterministic SHA256SUMS formatting and fail-closed verification for
// release archives without upload or signing authority.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { inspectDirectoryRoot, inspectOptionalRegularFile } from "../skills-policy.ts";
import { failPolicy, isSafeSingleFilename, SHA256_HEX, sha256Hex } from "./common.ts";

const SUMS_LINE_PATTERN = /^([a-f0-9]{64}) {2}([^\s/\\\0]+)$/u;

export function formatSha256Sums(artifacts: readonly { file: string; sha256: string }[]): string {
  if (!artifacts.length) failPolicy("SHA256SUMS requires at least one artifact");
  const byFile = new Map<string, string>();
  const foldedSeen = new Set<string>();
  for (const entry of artifacts) {
    if (!isSafeSingleFilename(entry.file)) {
      failPolicy(`invalid artifact filename in SHA256SUMS: "${entry.file}"`);
    }
    if (!SHA256_HEX.test(entry.sha256)) failPolicy(`invalid sha256 in SHA256SUMS for ${entry.file}`);
    const folded = entry.file.normalize("NFC").toUpperCase();
    if (foldedSeen.has(folded)) {
      failPolicy(`duplicate artifact in SHA256SUMS (exact or case/Unicode collision): ${entry.file}`);
    }
    foldedSeen.add(folded);
    byFile.set(entry.file, entry.sha256);
  }
  const lines = [...byFile.keys()].sort().map((file) => `${byFile.get(file) as string}  ${file}`);
  return `${lines.join("\n")}\n`;
}

export function verifySha256Sums(
  sumsText: string,
  artifactDir: string,
): { ok: boolean; verified: string[]; issues: string[] } {
  const dir = resolve(artifactDir);
  const dirState = inspectDirectoryRoot(dir, dir);
  if (dirState.state !== "directory") {
    return {
      ok: false,
      verified: [],
      issues: [dirState.state === "invalid" ? dirState.issue : `artifact directory is missing: ${dir}`],
    };
  }
  const lines = sumsText.split(/\r?\n/u).filter((line) => line.length > 0);
  if (!lines.length) return { ok: false, verified: [], issues: ["SHA256SUMS is empty"] };
  const verified: string[] = [];
  const issues: string[] = [];
  const seen = new Set<string>();
  const foldedSeen = new Set<string>();
  for (const line of lines) {
    const match = SUMS_LINE_PATTERN.exec(line);
    if (!match) {
      issues.push(`malformed SHA256SUMS line: ${line}`);
      continue;
    }
    const expected = match[1] as string;
    const filename = match[2] as string;
    if (!isSafeSingleFilename(filename)) {
      issues.push(`unsafe filename in SHA256SUMS: ${filename}`);
      continue;
    }
    const folded = filename.normalize("NFC").toUpperCase();
    if (foldedSeen.has(folded)) {
      issues.push(`duplicate filename in SHA256SUMS: ${filename}`);
      continue;
    }
    seen.add(filename);
    foldedSeen.add(folded);
    const full = join(dir, filename);
    const state = inspectOptionalRegularFile(full, filename);
    if (state.state === "missing") {
      issues.push(`missing artifact listed in SHA256SUMS: ${filename}`);
      continue;
    }
    if (state.state === "invalid") {
      issues.push(state.issue);
      continue;
    }
    const actual = sha256Hex(readFileSync(full));
    if (actual !== expected) {
      issues.push(`SHA256SUMS mismatch for ${filename}: expected ${expected}, got ${actual}`);
    } else {
      verified.push(filename);
    }
  }
  for (const entry of readdirSync(dir).sort()) {
    if (entry === "SHA256SUMS" || seen.has(entry)) continue;
    issues.push(`unaccounted file in artifact directory: ${entry}`);
  }
  return { ok: issues.length === 0, verified: verified.sort(), issues };
}
