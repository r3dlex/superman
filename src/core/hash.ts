import { createHash } from "node:crypto";

export const SHA256_HEX = /^[a-f0-9]{64}$/u;

export function sha256Hex(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function sha256Bytes(bytes: Buffer | string): string {
  return `sha256-${sha256Hex(bytes)}`;
}

export function isCommitSha(value: string): boolean {
  return /^[a-f0-9]{40}$/u.test(value);
}
