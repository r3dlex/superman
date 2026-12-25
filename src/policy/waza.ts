import { nonEmptyText } from "../core/json.ts";

export type WazaGateConfig = {
  enabled: boolean;
  config?: string;
};

export const WAZA_LIVE_WORKFLOW = ".github/workflows/waza-live.yml";

export function isWazaGateEnabled(config: WazaGateConfig | undefined): boolean {
  return config?.enabled === true;
}

export function resolveWazaConfigPath(config: WazaGateConfig | undefined): string {
  return nonEmptyText(config?.config) ?? ".waza.yaml";
}

export function stripWazaAnsi(text: string): string {
  const esc = String.fromCharCode(27);
  return text.replace(new RegExp(`${esc}\\[[0-9;]*m`, "gu"), "");
}

export function parseWazaCliVersion(output: string): string | undefined {
  return /^(?:waza(?:\s+version)?\s+|version:\s*)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/imu.exec(
    stripWazaAnsi(output).trim(),
  )?.[1];
}
