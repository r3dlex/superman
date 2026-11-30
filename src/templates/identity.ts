/**
 * The reviewed identity shared by the generated config and CODEOWNERS.
 *
 * ADR 0005 makes the App the v0 default; the machine-user `r3dlex-bot` in
 * GLOSSARY is the rejected old plan. The App ID is not committed: `init`
 * reads it from SUPERMAN_APP_ID and renders it into the config.
 */
export const APPROVER = "br4vesirrobin";

const APP_IDENTITY = {
  slug: "r3dlex-superman-bot",
  botLogin: "r3dlex-superman-bot[bot]",
  installationOwner: "r3dlex",
  repos: ["r3dlex/superman"],
} as const;

export type AppAgent = {
  mode: "app";
  app: {
    appId: number;
    slug: string;
    botLogin: string;
    installationOwner: string;
    repos: string[];
  };
};

export function appAgent(appId: number): AppAgent {
  return {
    mode: "app",
    app: {
      appId,
      slug: APP_IDENTITY.slug,
      botLogin: APP_IDENTITY.botLogin,
      installationOwner: APP_IDENTITY.installationOwner,
      repos: [...APP_IDENTITY.repos],
    },
  };
}

/**
 * A positive integer from the environment. Whitespace is trimmed; `0`,
 * negatives, decimals, exponents and trailing text are not integers.
 */
export function parseAppId(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!/^[1-9]\d*$/u.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}
