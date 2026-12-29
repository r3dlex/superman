import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CODEGRAPH_PIN } from "../policy/defaults.ts";
import { RELEASE_VERSION } from "../version.ts";
import { DENO_VERSION } from "./runtime.ts";

const SKILLS_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const DEFAULT_PLUGIN_MANIFEST = fileURLToPath(new URL("../../plugin.json", import.meta.url));

export function isSkillsRepo(value: string): boolean {
  return SKILLS_REPO.test(value);
}

export function skillsRepoFromPluginRepository(repository: unknown): string | undefined {
  if (typeof repository !== "string") return undefined;
  let url: URL;
  try {
    url = new URL(repository);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "github.com" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return undefined;
  }
  const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length !== 2) return undefined;
  const owner = segments[0] as string;
  const rawName = segments[1] as string;
  const name = rawName.endsWith(".git") ? rawName.slice(0, -4) : rawName;
  const repo = `${owner}/${name}`;
  return isSkillsRepo(repo) ? repo : undefined;
}

export function readPluginSkillsRepo(manifestPath: string): { ok: true; repo: string } | { ok: false; error: string } {
  let raw: string;
  try {
    raw = readFileSync(manifestPath, "utf8");
  } catch {
    return { ok: false, error: `plugin.json is missing or unreadable: ${manifestPath}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "plugin.json is not valid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: "plugin.json must be a JSON object" };
  }
  const repository = (parsed as Record<string, unknown>).repository;
  if (repository === undefined) {
    return { ok: false, error: "plugin.json repository is missing" };
  }
  if (typeof repository !== "string") {
    return { ok: false, error: "plugin.json repository must be a string" };
  }
  const repo = skillsRepoFromPluginRepository(repository);
  if (!repo) {
    return {
      ok: false,
      error: `plugin.json repository is not https://github.com/<owner>/<repo>: ${repository}`,
    };
  }
  return { ok: true, repo };
}

export function lockTemplate(options?: {
  codegraph?: boolean;
  cargoMutantsVersion?: string;
  overlayRepo?: string;
}): string {
  const overlayRepo = options?.overlayRepo ?? defaultOverlayRepo();
  if (!isSkillsRepo(overlayRepo)) {
    throw new Error(`lock overlay repo must be owner/name: ${overlayRepo}`);
  }
  const tools: Record<string, string> = {
    deno: DENO_VERSION,
    archgate: "0.63.0",
    tsrs: "7.1.0-rc.4",
    biome: "2.6.11",
    trivy: "0.77.0",
    lefthook: "2.3.3",
    ...(options?.codegraph ? { codegraph: CODEGRAPH_PIN.version } : {}),
    ...(options?.cargoMutantsVersion ? { "cargo-mutants": options.cargoMutantsVersion } : {}),
    node: "26",
    pnpm: "12.29.0",
  };
  const lock = {
    version: 1,
    pocock: {
      repo: "mattpocock/skills",
      sha: "59db609eb1e18aaf59b63284d0e52255aff0c63c",
      files: {},
    },
    overlay: {
      repo: overlayRepo,
      version: RELEASE_VERSION,
      files: {},
    },
    tools,
  };
  return `${JSON.stringify(lock, null, 2)}\n`;
}

function defaultOverlayRepo(): string {
  const loaded = readPluginSkillsRepo(DEFAULT_PLUGIN_MANIFEST);
  if (!loaded.ok) throw new Error(loaded.error);
  return loaded.repo;
}
