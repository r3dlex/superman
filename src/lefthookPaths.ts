/**
 * The one list of Lefthook configuration paths. `init` refuses another hook
 * manager, the hook adapter refuses a discovered config, and the staged scope
 * protects every one; keeping the list in one module stops the three from
 * drifting apart.
 */
export const REVIEWED_LEFTHOOK = "lefthook.yml";

export const LEFTHOOK_PATHS = [
  "lefthook.yml",
  "lefthook.yaml",
  "lefthook.json",
  "lefthook.jsonc",
  "lefthook.toml",
  ".lefthook.yml",
  ".lefthook.yaml",
  ".lefthook.json",
  ".lefthook.jsonc",
  ".lefthook.toml",
  "lefthook-local.yml",
  "lefthook-local.yaml",
  "lefthook-local.json",
  "lefthook-local.jsonc",
  "lefthook-local.toml",
  ".lefthook-local.yml",
  ".lefthook-local.yaml",
  ".lefthook-local.json",
  ".lefthook-local.jsonc",
  ".lefthook-local.toml",
  ".config/lefthook.yml",
  ".config/lefthook.yaml",
  ".config/lefthook.json",
  ".config/lefthook.jsonc",
  ".config/lefthook.toml",
  ".config/lefthook-local.yml",
  ".config/lefthook-local.yaml",
  ".config/lefthook-local.json",
  ".config/lefthook-local.jsonc",
  ".config/lefthook-local.toml",
  ".github/hooks/lefthook.json",
] as const;

export const OTHER_HOOK_MANAGERS = [".husky", ".pre-commit-config.yaml"] as const;

/** Every Lefthook path except the reviewed wrapper this repository generates. */
export const DISCOVERED_LEFTHOOK_PATHS = LEFTHOOK_PATHS.filter((path) => path !== REVIEWED_LEFTHOOK);

/** A path whose presence means another hook manager owns the commit path. */
export const HOOK_MANAGER_PATHS = [...OTHER_HOOK_MANAGERS, ...DISCOVERED_LEFTHOOK_PATHS];
