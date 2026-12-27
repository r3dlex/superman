import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

function newestBackupRoot(repoRoot: string): string | null {
  const tempDir = join(repoRoot, ".stryker-tmp");
  let names: string[];
  try {
    names = readdirSync(tempDir);
  } catch {
    return null;
  }
  let newest: { path: string; mtimeMs: number } | null = null;
  for (const name of names) {
    if (!name.startsWith("backup-")) continue;
    const path = join(tempDir, name);
    try {
      const stat = statSync(path);
      if (!stat.isDirectory()) continue;
      if (newest === null || stat.mtimeMs > newest.mtimeMs) newest = { path, mtimeMs: stat.mtimeMs };
    } catch {}
  }
  return newest?.path ?? null;
}

export function liveRepoFileReader(repoRoot: string): (relativePath: string) => Buffer | undefined {
  const backupRoot = newestBackupRoot(repoRoot);
  return (relativePath: string) => {
    if (backupRoot !== null) {
      try {
        return readFileSync(join(backupRoot, relativePath));
      } catch {}
    }
    try {
      return readFileSync(join(repoRoot, relativePath));
    } catch {
      return undefined;
    }
  };
}
