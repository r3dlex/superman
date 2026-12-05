/**
 * The adopting repository's identity, rendered into the generated config and
 * CODEOWNERS. ADR 0005 makes the App the v0 default. Nothing here names a
 * repository, approver or App: `init` takes the repository from the CI
 * profile, the approver and App slug from its flags and the App ID from
 * SUPERMAN_APP_ID.
 */

/** A GitHub login or App slug: alphanumerics and single inner hyphens, at most 39 characters. */
const LOGIN = /^[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}$/u;

export function isLogin(value: string): boolean {
  return LOGIN.test(value);
}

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

/** The App agent for `repo`: the installation belongs to the repository's owner. */
export function appAgent(appId: number, slug: string, repo: string): AppAgent {
  return {
    mode: "app",
    app: {
      appId,
      slug,
      botLogin: `${slug}[bot]`,
      installationOwner: repo.slice(0, repo.indexOf("/")),
      repos: [repo],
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
