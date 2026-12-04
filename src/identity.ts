// One forge identity for both supported modes (spec §9.3). The mode comes from
// `identity.agent` alone: App mode mints an installation token from the App
// key, machine-user mode uses the bot's supplied token. Both expose the same
// four values so doctor and `pr open` never branch on the mode themselves.
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { AgentIdentity, AppIdentity } from "./config.ts";
import { asObject, text } from "./json.ts";

export type IdentityConfig = {
  forge: { repo: string; baseBranch: string };
  identity: { approvers: string[]; agent: AgentIdentity };
};

export type HttpRequest = {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
};

type HttpResponse = { status: number; text(): Promise<string> };

/** The narrow HTTP surface App metadata needs; tests pass a fake. */
export type Http = (url: string, init: HttpRequest) => Promise<HttpResponse>;

export type IdentityContext = {
  cwd: string;
  env: Record<string, string | undefined>;
  http?: Http;
  now?: () => number;
};

type PushRemote = { name: string; repo: string };

export type ForgeIdentity = {
  mode: AgentIdentity["mode"];
  token(): Promise<string | undefined>;
  pushRemote(): PushRemote;
  prHead(branch: string): string;
  expectedAuthor(): string;
};

/** A refusal the doctor prints as its own one-line failure. */
export class IdentityError extends Error {
  constructor(
    message: string,
    readonly tool = false,
  ) {
    super(message);
    this.name = "IdentityError";
  }
}

const EXPECTED_APP_PERMISSIONS: Readonly<Record<string, string>> = {
  actions: "read",
  checks: "read",
  contents: "write",
  metadata: "read",
  pull_requests: "write",
  statuses: "read",
  workflows: "write",
};

export const defaultHttp: Http = async (url, init) => {
  const response = await fetch(url, init);
  return { status: response.status, text: () => response.text() };
};

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function jsonBase64url(value: unknown): string {
  return base64url(new TextEncoder().encode(JSON.stringify(value)));
}

/** GitHub App keys are PKCS#1 or PKCS#8 PEM; `createPrivateKey` accepts both. */
function privateKey(pem: string) {
  try {
    return createPrivateKey(pem);
  } catch {
    throw new IdentityError("app key is not a PEM private key");
  }
}

function appJwt(appId: number, pem: string, nowMs: number): string {
  const key = privateKey(pem);
  const issuedAt = Math.floor(nowMs / 1000) - 60;
  const header = { alg: "RS256", typ: "JWT" };
  const payload = { iat: issuedAt, exp: issuedAt + 540, iss: appId };
  const unsigned = `${jsonBase64url(header)}.${jsonBase64url(payload)}`;
  const signature = sign("sha256", new TextEncoder().encode(unsigned), key);
  return `${unsigned}.${base64url(new Uint8Array(signature))}`;
}

function appKeyProblem(env: Record<string, string | undefined>): string | undefined {
  const keyPath = env.SUPERMAN_APP_KEY_PATH;
  if (!keyPath) return "SUPERMAN_APP_KEY_PATH is not set";
  try {
    const stat = statSync(keyPath);
    if (!stat.isFile()) return `app key file is missing: ${keyPath}`;
    if ((stat.mode & 0o177) !== 0) return `app key file mode is wider than 600: ${keyPath}`;
  } catch {
    return `app key file is missing: ${keyPath}`;
  }
  return undefined;
}

export { appKeyProblem };

async function readJson(http: Http, url: string, jwt: string, method: "GET" | "POST" = "GET"): Promise<unknown> {
  let response: HttpResponse;
  try {
    response = await http(url, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${jwt}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
  } catch {
    throw new IdentityError(`GitHub API ${url.replace("https://api.github.com", "")} failed`, true);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new IdentityError(
      `GitHub API ${url.replace("https://api.github.com", "")} failed with ${response.status}`,
      true,
    );
  }
  const body = await response.text();
  try {
    return JSON.parse(body);
  } catch {
    throw new IdentityError(`GitHub API ${url.replace("https://api.github.com", "")} returned invalid JSON`, true);
  }
}

function permissionProblem(actual: unknown): string | undefined {
  const permissions = asObject(actual);
  if (!permissions) return "missing permissions";
  const keys = new Set([...Object.keys(EXPECTED_APP_PERMISSIONS), ...Object.keys(permissions)]);
  for (const key of keys) {
    const expected = EXPECTED_APP_PERMISSIONS[key] ?? "absent";
    const observed = text(permissions[key]) ?? "absent";
    if (observed !== expected) return `${key} is ${observed}, expected ${expected}`;
  }
  return undefined;
}

function installationAccount(installation: Record<string, unknown>): string | undefined {
  return text(asObject(installation.account)?.login);
}

async function listRepositories(http: Http, token: string): Promise<string[]> {
  const repositories: string[] = [];
  let total = Number.POSITIVE_INFINITY;
  for (let page = 1; page <= 100 && repositories.length < total; page++) {
    const url = `https://api.github.com/installation/repositories?per_page=100&page=${page}`;
    let response: HttpResponse;
    try {
      response = await http(url, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
    } catch {
      throw new IdentityError("GitHub API installation/repositories failed", true);
    }
    if (response.status < 200 || response.status >= 300) {
      throw new IdentityError(`GitHub API installation/repositories failed with ${response.status}`, true);
    }
    let body: unknown;
    try {
      body = JSON.parse(await response.text());
    } catch {
      throw new IdentityError("GitHub API installation/repositories returned invalid JSON", true);
    }
    const pageBody = asObject(body);
    if (!pageBody || !Array.isArray(pageBody.repositories) || typeof pageBody.total_count !== "number") {
      throw new IdentityError("GitHub API installation/repositories returned an unknown shape", true);
    }
    total = pageBody.total_count;
    for (const repository of pageBody.repositories) {
      const name = text(asObject(repository)?.full_name);
      if (name) repositories.push(name);
    }
    if (pageBody.repositories.length === 0) break;
  }
  if (repositories.length < total) {
    throw new IdentityError("GitHub API installation/repositories returned an incomplete page set", true);
  }
  return repositories;
}

function coverageProblem(actual: string[], expected: string[]): string | undefined {
  const observed = new Set(actual.map((repo) => repo.toLowerCase()));
  const wanted = new Set(expected.map((repo) => repo.toLowerCase()));
  const excess = [...observed].filter((repo) => !wanted.has(repo)).sort();
  if (excess.length) return `installation covers repos beyond identity.agent.app.repos: ${excess.join(", ")}`;
  const missing = [...wanted].filter((repo) => !observed.has(repo)).sort();
  if (missing.length) return `installation does not cover: ${missing.join(", ")}`;
  return undefined;
}

async function appToken(app: AppIdentity, approvers: string[], ctx: IdentityContext): Promise<string> {
  if (approvers.includes(app.botLogin)) {
    throw new IdentityError(`agent identity is an approver: ${app.botLogin}`);
  }
  const keyProblem = appKeyProblem(ctx.env);
  if (keyProblem) throw new IdentityError(keyProblem);
  const keyPath = ctx.env.SUPERMAN_APP_KEY_PATH ?? "";
  let pem: string;
  try {
    pem = readFileSync(keyPath, "utf8");
  } catch {
    throw new IdentityError(`app key file is missing: ${keyPath}`);
  }
  const http = ctx.http ?? defaultHttp;
  const now = ctx.now ?? Date.now;
  const jwt = appJwt(app.appId, pem, now());

  const appInfo = asObject(await readJson(http, "https://api.github.com/app", jwt));
  if (appInfo?.id !== app.appId) throw new IdentityError(`App id is ${String(appInfo?.id)}, expected ${app.appId}`);
  if (appInfo.slug !== app.slug) {
    throw new IdentityError(`App slug is ${String(appInfo.slug)}, expected ${app.slug}`);
  }
  if (app.botLogin !== `${app.slug}[bot]`) {
    throw new IdentityError(`botLogin ${app.botLogin} does not match App slug ${app.slug}`);
  }

  const installations = await readJson(http, "https://api.github.com/app/installations?per_page=100", jwt);
  const list = Array.isArray(installations) ? installations.map(asObject).filter((entry) => entry !== undefined) : [];
  const installation = list.find((entry) => installationAccount(entry) === app.installationOwner);
  if (!installation) throw new IdentityError(`no installation for ${app.installationOwner}`);
  const installationId = installation.id;
  if (typeof installationId !== "number") throw new IdentityError("installation id is missing");

  const detail = asObject(await readJson(http, `https://api.github.com/app/installations/${installationId}`, jwt));
  if (detail?.app_id !== app.appId) {
    throw new IdentityError(`installation app id is ${String(detail?.app_id)}, expected ${app.appId}`);
  }
  if (installationAccount(detail) !== app.installationOwner) {
    throw new IdentityError(
      `installation account is ${String(installationAccount(detail))}, expected ${app.installationOwner}`,
    );
  }
  const installationPermission = permissionProblem(detail?.permissions);
  if (installationPermission) {
    throw new IdentityError(`installation permissions differ from the expected set (${installationPermission})`);
  }

  const minted = asObject(
    await readJson(http, `https://api.github.com/app/installations/${installationId}/access_tokens`, jwt, "POST"),
  );
  const token = text(minted?.token);
  if (!token) throw new IdentityError("installation token is empty");
  const expiresAt = text(minted?.expires_at);
  const lifetime = expiresAt ? (Date.parse(expiresAt) - now()) / 1000 : Number.NaN;
  if (!Number.isFinite(lifetime) || lifetime <= 0 || lifetime > 3600) {
    throw new IdentityError(`installation token lifetime is not 1 hour: ${expiresAt ?? "missing expires_at"}`);
  }
  const tokenPermission = permissionProblem(minted?.permissions);
  if (tokenPermission) {
    throw new IdentityError(`token permissions differ from the expected set (${tokenPermission})`);
  }

  const coverage = coverageProblem(await listRepositories(http, token), app.repos);
  if (coverage) throw new IdentityError(coverage);
  return token;
}

function suppliedToken(env: Record<string, string | undefined>): string | undefined {
  return text(env.GH_TOKEN) ?? text(env.GITHUB_TOKEN);
}

export function createIdentity(config: IdentityConfig, context: IdentityContext): ForgeIdentity {
  const agent = config.identity.agent;
  if (agent.mode === "machine-user") {
    const repoName = config.forge.repo.split("/")[1] ?? config.forge.repo;
    return {
      mode: agent.mode,
      async token() {
        return suppliedToken(context.env);
      },
      pushRemote() {
        return { name: "origin", repo: `${agent.login}/${repoName}` };
      },
      prHead(branch) {
        return `${agent.login}:${branch}`;
      },
      expectedAuthor() {
        return agent.login;
      },
    };
  }
  return {
    mode: agent.mode,
    token() {
      return appToken(agent.app, config.identity.approvers, context);
    },
    pushRemote() {
      return { name: "origin", repo: config.forge.repo };
    },
    prHead(branch) {
      return branch;
    },
    expectedAuthor() {
      return agent.app.botLogin;
    },
  };
}
