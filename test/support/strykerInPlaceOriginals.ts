import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isUnderStryker } from "./timingBudget.ts";

function oldestBackupRoot(repoRoot: string): string | null {
  const tempDir = join(repoRoot, ".stryker-tmp");
  let names: string[];
  try {
    names = readdirSync(tempDir);
  } catch {
    return null;
  }
  let oldest: { path: string; mtimeMs: number } | null = null;
  for (const name of names) {
    if (!name.startsWith("backup-")) continue;
    const path = join(tempDir, name);
    try {
      const stat = statSync(path);
      if (!stat.isDirectory()) continue;
      if (oldest === null || stat.mtimeMs < oldest.mtimeMs) oldest = { path, mtimeMs: stat.mtimeMs };
    } catch {}
  }
  return oldest?.path ?? null;
}

export function liveRepoFileReader(repoRoot: string): (relativePath: string) => Buffer | undefined {
  const backupRoot = isUnderStryker() ? oldestBackupRoot(repoRoot) : null;
  const roots = backupRoot === null ? [repoRoot] : [backupRoot, repoRoot];
  return (relativePath: string) => {
    for (const root of roots) {
      try {
        return readFileSync(join(root, relativePath));
      } catch {}
    }
    return undefined;
  };
}
