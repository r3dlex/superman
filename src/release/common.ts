// Shared fail-closed validation, hashing, and safe regular-file JSON helpers
// for release bundle assembly, compilation, conformance, and provenance.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asObject, nonEmptyText } from "../json.ts";
import { inspectNestedDirectory, inspectOptionalRegularFile } from "../skills-policy.ts";

export const SHA256_HEX = /^[a-f0-9]{64}$/u;
export const OVERLAY_SHA256 = /^sha256-[a-f0-9]{64}$/u;
export const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u;
const CONTROL_CHAR = /[\p{Cc}]/u;

export function hasControlChars(value: string): boolean {
  return CONTROL_CHAR.test(value);
}

export function isSafeSingleFilename(value: string): boolean {
  return (
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !CONTROL_CHAR.test(value) &&
    !/\s/u.test(value)
  );
}

export class ReleasePolicyError extends Error {
  constructor(
    message: string,
    readonly code: 1 | 2 = 1,
  ) {
    super(message);
    this.name = "ReleasePolicyError";
  }
}

export function sha256Hex(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function failPolicy(message: string, code: 1 | 2 = 1): never {
  throw new ReleasePolicyError(message, code);
}

export function assertValidVersion(version: string): void {
  if (!VERSION_PATTERN.test(version)) failPolicy(`invalid release version: "${version}"`, 2);
}

export function assertSafeRelPath(relPath: string, label: string): string[] {
  if (relPath.includes("\\") || /[\p{Cc}]/u.test(relPath)) {
    failPolicy(`${label}: unsafe relative path "${relPath}"`);
  }
  const segments = relPath.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    failPolicy(`${label}: unsafe relative path "${relPath}"`);
  }
  return segments;
}

export function readRegularJsonFile(
  repoRoot: string,
  relPath: string,
): { obj: Record<string, unknown>; sha256: string } {
  const segments = assertSafeRelPath(relPath, relPath);
  const parentState = inspectNestedDirectory(repoRoot, segments.slice(0, -1));
  if (parentState.state !== "directory") {
    failPolicy(parentState.state === "invalid" ? parentState.issue : `missing policy directory for ${relPath}`);
  }
  const full = join(repoRoot, ...segments);
  const fileState = inspectOptionalRegularFile(full, relPath);
  if (fileState.state === "missing") failPolicy(`missing required release policy file: ${relPath}`);
  if (fileState.state === "invalid") failPolicy(fileState.issue);
  const rawBytes = readFileSync(full);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString("utf8"));
  } catch {
    failPolicy(`invalid JSON in ${relPath}`);
  }
  const obj = asObject(parsed);
  if (!obj) failPolicy(`${relPath} must be a JSON object`);
  return { obj, sha256: sha256Hex(rawBytes) };
}

export function requireObj(raw: unknown, label: string): Record<string, unknown> {
  const obj = asObject(raw);
  if (!obj) failPolicy(`${label} must be an object`);
  return obj;
}

export function requireText(raw: unknown, label: string): string {
  const value = nonEmptyText(raw);
  if (!value) failPolicy(`${label} must be a non-empty string`);
  return value;
}

export function requireBool(raw: unknown, expected: boolean, label: string): void {
  if (raw !== expected) failPolicy(`${label} must be ${String(expected)}`);
}

export function requireStringArray(raw: unknown, label: string): string[] {
  if (!Array.isArray(raw) || !raw.length || !raw.every((item) => typeof item === "string" && item.length > 0)) {
    failPolicy(`${label} must be a non-empty array of non-empty strings`);
  }
  return [...raw];
}

export function requireStringRecord(raw: unknown, label: string): Record<string, string> {
  const obj = requireObj(raw, label);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    out[key] = requireText(value, `${label}.${key}`);
  }
  return out;
}

export function requireDigest(raw: unknown, label: string): string {
  const value = requireText(raw, label);
  if (!SHA256_HEX.test(value)) failPolicy(`${label} must be a 64-character lowercase hex digest`);
  return value;
}

export function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

export function sameRecord(left: Record<string, string>, right: Record<string, string>): boolean {
  const leftKeys = Object.keys(left);
  return leftKeys.length === Object.keys(right).length && leftKeys.every((key) => left[key] === right[key]);
}
