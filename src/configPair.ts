import { lstatSync } from "node:fs";
import { join } from "node:path";

export const CONFIG_PAIR_FILES = ["superman.config.json", "superman.lock.json"] as const;
export const CONFIG_PAIR_TEMP_SUFFIX = ".tmp";
const CONFIG_PAIR_BACKUP_SUFFIX = ".bak";

export function configPairTemp(file: (typeof CONFIG_PAIR_FILES)[number]): string {
  return `${file}${CONFIG_PAIR_TEMP_SUFFIX}`;
}

export const CONFIG_PAIR_BACKUP_FILE = `${CONFIG_PAIR_FILES[0]}${CONFIG_PAIR_BACKUP_SUFFIX}`;
export const CONFIG_PAIR_TEMP_FILES: readonly string[] = [
  configPairTemp(CONFIG_PAIR_FILES[0]),
  configPairTemp(CONFIG_PAIR_FILES[1]),
  CONFIG_PAIR_BACKUP_FILE,
];

function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return false;
    return true;
  }
}

export function pendingConfigPairTemp(root: string): string | undefined {
  return CONFIG_PAIR_TEMP_FILES.find((temp) => entryExists(join(root, temp)));
}

export function configPairPendingMessage(temp: string): string {
  return `${temp} is pending from an interrupted init, so the config/lock pair is refused until a full, valid superman init completes it; do not commit the untracked temp`;
}
