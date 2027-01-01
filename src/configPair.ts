import { existsSync } from "node:fs";
import { join } from "node:path";

export const CONFIG_PAIR_FILES = ["superman.config.json", "superman.lock.json"] as const;
export const CONFIG_PAIR_TEMP_SUFFIX = ".tmp";

export function configPairTemp(file: (typeof CONFIG_PAIR_FILES)[number]): string {
  return `${file}${CONFIG_PAIR_TEMP_SUFFIX}`;
}

export function pendingConfigPairTemp(root: string): string | undefined {
  return CONFIG_PAIR_FILES.map(configPairTemp).find((temp) => existsSync(join(root, temp)));
}

export function configPairPendingMessage(temp: string): string {
  return `${temp} is pending from an interrupted init; rerun superman init to complete the config/lock pair`;
}
