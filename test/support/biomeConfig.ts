import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

function resolvePluginEntry(repoRoot: string, entry: unknown): unknown {
  if (typeof entry === "string") {
    return entry.startsWith(".") ? resolve(repoRoot, entry) : entry;
  }
  if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
    const record = entry as Record<string, unknown>;
    if (typeof record.path === "string" && record.path.startsWith(".")) {
      return { ...record, path: resolve(repoRoot, record.path) };
    }
  }
  return entry;
}

export function readBiomeConfigForFixture(repoRoot: string): string {
  const raw = readFileSync(join(repoRoot, "biome.json"), "utf8");
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (!Array.isArray(parsed.plugins) || parsed.plugins.length === 0) return raw;
  parsed.plugins = parsed.plugins.map((entry) => resolvePluginEntry(repoRoot, entry));
  return `${JSON.stringify(parsed, null, 2)}\n`;
}
