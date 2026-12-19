const REVIEWED_LEFTHOOK = "lefthook.yml";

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

const OTHER_HOOK_MANAGERS = [".husky", ".pre-commit-config.yaml"] as const;

export const DISCOVERED_LEFTHOOK_PATHS = LEFTHOOK_PATHS.filter((path) => path !== REVIEWED_LEFTHOOK);

export const HOOK_MANAGER_PATHS = [...OTHER_HOOK_MANAGERS, ...DISCOVERED_LEFTHOOK_PATHS];
