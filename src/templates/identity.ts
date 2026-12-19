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

export function parseAppId(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!/^[1-9]\d*$/u.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}
