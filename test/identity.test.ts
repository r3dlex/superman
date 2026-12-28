import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { createIdentity, type Http, type HttpRequest, type IdentityConfig, IdentityError } from "../src/identity.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const EXPECTED_PERMISSIONS = {
  actions: "write",
  checks: "read",
  contents: "write",
  metadata: "read",
  pull_requests: "write",
  statuses: "read",
  workflows: "write",
};

function config(agent: IdentityConfig["identity"]["agent"]): IdentityConfig {
  return {
    forge: { repo: "r3dlex/superman", baseBranch: "main" },
    identity: { approvers: ["br4vesirrobin"], agent },
  };
}

const app = {
  appId: 123456,
  slug: "r3dlex-superman-bot",
  botLogin: "r3dlex-superman-bot[bot]",
  installationOwner: "r3dlex",
  repos: ["r3dlex/superman", "r3dlex/other"],
};

type Call = { url: string; init: HttpRequest };

function fakeHttp(routes: Record<string, { status?: number; body: unknown }>): { http: Http; calls: Call[] } {
  const calls: Call[] = [];
  const http: Http = async (url: string, init: HttpRequest) => {
    calls.push({ url, init });
    const route = routes[url];
    if (!route) return { status: 404, text: async () => JSON.stringify({ message: "not found" }) };
    return { status: route.status ?? 200, text: async () => JSON.stringify(route.body) };
  };
  return { http, calls };
}

const { privateKey: sharedPrivateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function keyFile(): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-identity-key-"));
  directories.push(directory);
  const path = join(directory, "app.pem");
  writeFileSync(path, sharedPrivateKey);
  chmodSync(path, 0o600);
  return path;
}

const now = 1_700_000_000_000;

function appRoutes(overrides: Record<string, { status?: number; body: unknown }> = {}) {
  return {
    "https://api.github.com/app": { body: { id: 123456, slug: "r3dlex-superman-bot" } },
    "https://api.github.com/app/installations?per_page=100": {
      body: [
        {
          id: 99,
          app_id: 123456,
          account: { login: "r3dlex" },
          permissions: EXPECTED_PERMISSIONS,
          repository_selection: "selected",
        },
      ],
    },
    "https://api.github.com/app/installations/99": {
      body: {
        id: 99,
        app_id: 123456,
        account: { login: "r3dlex" },
        permissions: EXPECTED_PERMISSIONS,
        repository_selection: "selected",
      },
    },
    "https://api.github.com/app/installations/99/access_tokens": {
      body: {
        token: "ghs_installation_token",
        expires_at: new Date(now + 3_600_000).toISOString(),
        permissions: EXPECTED_PERMISSIONS,
        repository_selection: "selected",
      },
    },
    "https://api.github.com/installation/repositories?per_page=100&page=1": {
      body: { total_count: 2, repositories: [{ full_name: "r3dlex/superman" }] },
    },
    "https://api.github.com/installation/repositories?per_page=100&page=2": {
      body: { total_count: 2, repositories: [{ full_name: "r3dlex/other" }] },
    },
    ...overrides,
  };
}

test("machine-user mode derives every interface value from identity.agent alone", async () => {
  const identity = createIdentity(config({ mode: "machine-user", login: "r3dlex-bot" }), {
    cwd: "/repo",
    env: { GH_TOKEN: "bot-pat" },
    now: () => now,
  });
  expect(identity.mode).toBe("machine-user");
  await expect(identity.token()).resolves.toBe("bot-pat");
  expect(identity.pushRemote()).toEqual({ name: "origin", repo: "r3dlex-bot/superman" });
  expect(identity.prHead("ticket/superman-v0-03")).toBe("r3dlex-bot:ticket/superman-v0-03");
  expect(identity.expectedAuthor()).toBe("r3dlex-bot");
});

test("app mode derives every interface value from identity.agent alone", async () => {
  const fake = fakeHttp(appRoutes());
  const identity = createIdentity(config({ mode: "app", app }), {
    cwd: "/repo",
    env: { SUPERMAN_APP_KEY_PATH: keyFile() },
    http: fake.http,
    now: () => now,
  });
  expect(identity.mode).toBe("app");
  expect(identity.pushRemote()).toEqual({ name: "origin", repo: "r3dlex/superman" });
  expect(identity.prHead("ticket/superman-v0-03")).toBe("ticket/superman-v0-03");
  expect(identity.expectedAuthor()).toBe("r3dlex-superman-bot[bot]");
});

test("app mode signs an RS256 JWT and mints a one-hour installation token", async () => {
  const fake = fakeHttp(appRoutes());
  const identity = createIdentity(config({ mode: "app", app }), {
    cwd: "/repo",
    env: { SUPERMAN_APP_KEY_PATH: keyFile() },
    http: fake.http,
    now: () => now,
  });

  expect(await identity.token().catch(() => null)).toBe("ghs_installation_token");

  expect(fake.calls.map((call) => call.url)).toEqual([
    "https://api.github.com/app",
    "https://api.github.com/app/installations?per_page=100",
    "https://api.github.com/app/installations/99",
    "https://api.github.com/app/installations/99/access_tokens",
    "https://api.github.com/installation/repositories?per_page=100&page=1",
    "https://api.github.com/installation/repositories?per_page=100&page=2",
  ]);
  expect(fake.calls.some((call) => call.url.endsWith("/user"))).toBe(false);

  const authorization = fake.calls[0]?.init.headers?.Authorization ?? "";
  const jwt = authorization.replace(/^Bearer /u, "");
  const [header, payload, signature] = jwt.split(".");
  expect(JSON.parse(Buffer.from(header ?? "", "base64url").toString("utf8"))).toEqual({ alg: "RS256", typ: "JWT" });
  const claims = JSON.parse(Buffer.from(payload ?? "", "base64url").toString("utf8")) as {
    exp: number;
    iat: number;
    iss: number;
  };
  expect(claims.iss).toBe(123456);
  expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
  expect(signature).toBeTruthy();

  const repoPages = fake.calls.filter((call) => call.url.includes("/installation/repositories"));
  expect(repoPages.map((call) => call.init.headers?.Authorization)).toEqual([
    "Bearer ghs_installation_token",
    "Bearer ghs_installation_token",
  ]);
});

test.each<[string, Record<string, { status?: number; body: unknown }>, string]>([
  ["a wrong App id", { "https://api.github.com/app": { body: { id: 1, slug: "r3dlex-superman-bot" } } }, "App id"],
  ["a wrong App slug", { "https://api.github.com/app": { body: { id: 123456, slug: "other-bot" } } }, "App slug"],
  [
    "a wrong installation account",
    {
      "https://api.github.com/app/installations/99": {
        body: {
          id: 99,
          app_id: 123456,
          account: { login: "someone-else" },
          permissions: EXPECTED_PERMISSIONS,
          repository_selection: "selected",
        },
      },
    },
    "installation account",
  ],
  [
    "installation permissions outside the expected set",
    {
      "https://api.github.com/app/installations/99": {
        body: {
          id: 99,
          app_id: 123456,
          account: { login: "r3dlex" },
          permissions: { ...EXPECTED_PERMISSIONS, administration: "write" },
          repository_selection: "selected",
        },
      },
    },
    "installation permissions differ",
  ],
  [
    "token permissions outside the expected set",
    {
      "https://api.github.com/app/installations/99/access_tokens": {
        body: {
          token: "ghs_installation_token",
          expires_at: new Date(now + 3_600_000).toISOString(),
          permissions: { ...EXPECTED_PERMISSIONS, issues: "write" },
          repository_selection: "selected",
        },
      },
    },
    "token permissions differ",
  ],
  [
    "a token lifetime longer than one hour",
    {
      "https://api.github.com/app/installations/99/access_tokens": {
        body: {
          token: "ghs_installation_token",
          expires_at: new Date(now + 7_200_000).toISOString(),
          permissions: EXPECTED_PERMISSIONS,
          repository_selection: "selected",
        },
      },
    },
    "token lifetime",
  ],
  [
    "repository coverage beyond identity.agent.app.repos",
    {
      "https://api.github.com/installation/repositories?per_page=100&page=2": {
        body: { total_count: 2, repositories: [{ full_name: "r3dlex/extra" }] },
      },
    },
    "beyond identity.agent.app.repos",
  ],
  [
    "an incomplete repository page set",
    {
      "https://api.github.com/installation/repositories?per_page=100&page=2": {
        body: { total_count: 3, repositories: [] },
      },
    },
    "incomplete page set",
  ],
  [
    "missing repository coverage",
    {
      "https://api.github.com/installation/repositories?per_page=100&page=2": {
        body: { total_count: 1, repositories: [] },
      },
    },
    "does not cover",
  ],
])("app mode refuses %s", async (_name, overrides, message) => {
  const fake = fakeHttp(appRoutes(overrides));
  const identity = createIdentity(config({ mode: "app", app }), {
    cwd: "/repo",
    env: { SUPERMAN_APP_KEY_PATH: keyFile() },
    http: fake.http,
    now: () => now,
  });
  const outcome = await identity.token().then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  expect(outcome).toContain(message);
});

test("app mode refuses a missing key before any network call", async () => {
  const fake = fakeHttp(appRoutes());
  const identity = createIdentity(config({ mode: "app", app }), {
    cwd: "/repo",
    env: {},
    http: fake.http,
    now: () => now,
  });
  await expect(identity.token()).rejects.toThrow("SUPERMAN_APP_KEY_PATH is not set");
  expect(fake.calls).toEqual([]);
});

test("a network failure is an identity refusal, not a raw throw", async () => {
  const identity = createIdentity(config({ mode: "app", app }), {
    cwd: "/repo",
    env: { SUPERMAN_APP_KEY_PATH: keyFile() },
    http: async () => {
      throw new Error("network down");
    },
    now: () => now,
  });
  await expect(identity.token()).rejects.toThrow("GitHub API /app failed");
  try {
    await identity.token();
  } catch (error) {
    expect(error).toBeInstanceOf(IdentityError);
    expect((error as IdentityError).tool).toBe(true);
  }
});

function keyFileWith(content: string): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-identity-key-"));
  directories.push(directory);
  const path = join(directory, "app.pem");
  writeFileSync(path, content);
  chmodSync(path, 0o600);
  return path;
}

test("an app key path that is a directory fails closed", async () => {
  const directoryPath = mkdtempSync(join(tmpdir(), "superman-identity-dir-"));
  directories.push(directoryPath);
  const identity = createIdentity(config({ mode: "app", app }), {
    cwd: "/repo",
    env: { SUPERMAN_APP_KEY_PATH: directoryPath },
    http: fakeHttp(appRoutes()).http,
    now: () => now,
  });
  await expect(identity.token()).rejects.toThrow(`app key file is missing: ${directoryPath}`);
});

test("an app key that is not a PEM private key fails closed", async () => {
  const identity = createIdentity(config({ mode: "app", app }), {
    cwd: "/repo",
    env: { SUPERMAN_APP_KEY_PATH: keyFileWith("not a key\n") },
    http: fakeHttp(appRoutes()).http,
    now: () => now,
  });
  await expect(identity.token()).rejects.toThrow("app key is not a PEM private key");
});

test("app mode mints a token with a PKCS#1 App key", async () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  expect(privateKey).toMatch(/^-----BEGIN RSA PRIVATE KEY-----\n/u);
  const identity = createIdentity(config({ mode: "app", app }), {
    cwd: "/repo",
    env: { SUPERMAN_APP_KEY_PATH: keyFileWith(privateKey) },
    http: fakeHttp(appRoutes()).http,
    now: () => now,
  });
  expect(await identity.token().catch(() => null)).toBe("ghs_installation_token");
});

test.each<[string, Record<string, { status?: number; body: unknown }>, string]>([
  ["a null App body", { "https://api.github.com/app": { body: null } }, "App id is undefined, expected 123456"],
  [
    "a bot login that does not match the App slug",
    {
      "https://api.github.com/app": { body: { id: 123456, slug: "r3dlex-superman-bot" } },
    },
    "botLogin other-bot[bot] does not match App slug r3dlex-superman-bot",
  ],
  [
    "an installations body that is not an array",
    { "https://api.github.com/app/installations?per_page=100": { body: {} } },
    "no installation for r3dlex",
  ],
  [
    "no installation for the owner",
    { "https://api.github.com/app/installations?per_page=100": { body: [] } },
    "no installation for r3dlex",
  ],
  [
    "an installation without an id",
    {
      "https://api.github.com/app/installations?per_page=100": {
        body: [{ app_id: 123456, account: { login: "r3dlex" } }],
      },
    },
    "installation id is missing",
  ],
  [
    "a wrong installation app id",
    {
      "https://api.github.com/app/installations/99": {
        body: {
          id: 99,
          app_id: 1,
          account: { login: "r3dlex" },
          permissions: EXPECTED_PERMISSIONS,
          repository_selection: "selected",
        },
      },
    },
    "installation app id is 1, expected 123456",
  ],
  [
    "installation permissions that are missing",
    {
      "https://api.github.com/app/installations/99": {
        body: {
          id: 99,
          app_id: 123456,
          account: { login: "r3dlex" },
          permissions: null,
          repository_selection: "selected",
        },
      },
    },
    "installation permissions differ from the expected set (missing permissions)",
  ],
  [
    "a non-string installation permission",
    {
      "https://api.github.com/app/installations/99": {
        body: {
          id: 99,
          app_id: 123456,
          account: { login: "r3dlex" },
          permissions: { ...EXPECTED_PERMISSIONS, contents: 1 },
          repository_selection: "selected",
        },
      },
    },
    "contents is absent, expected write",
  ],
  [
    "an empty installation token",
    {
      "https://api.github.com/app/installations/99/access_tokens": {
        body: {
          token: "",
          expires_at: new Date(now + 3_600_000).toISOString(),
          permissions: EXPECTED_PERMISSIONS,
        },
      },
    },
    "installation token is empty",
  ],
  [
    "a missing token expiry",
    {
      "https://api.github.com/app/installations/99/access_tokens": {
        body: { token: "ghs_installation_token", permissions: EXPECTED_PERMISSIONS },
      },
    },
    "installation token lifetime is not 1 hour: missing expires_at",
  ],
  [
    "an invalid token expiry",
    {
      "https://api.github.com/app/installations/99/access_tokens": {
        body: {
          token: "ghs_installation_token",
          expires_at: "not-a-date",
          permissions: EXPECTED_PERMISSIONS,
        },
      },
    },
    "installation token lifetime is not 1 hour: not-a-date",
  ],
  [
    "a repository page with an HTTP failure",
    {
      "https://api.github.com/installation/repositories?per_page=100&page=1": {
        status: 500,
        body: { message: "boom" },
      },
    },
    "installation/repositories failed with 500",
  ],
  [
    "a repository page with an unknown shape",
    {
      "https://api.github.com/installation/repositories?per_page=100&page=1": {
        body: { total_count: 1 },
      },
    },
    "installation/repositories returned an unknown shape",
  ],
  [
    "a repository entry without a name",
    {
      "https://api.github.com/installation/repositories?per_page=100&page=1": {
        body: { total_count: 1, repositories: [{}, { full_name: "r3dlex/superman" }] },
      },
    },
    "installation does not cover: r3dlex/other",
  ],
])("app mode refuses %s", async (_name, overrides, message) => {
  const identity = createIdentity(
    config({
      mode: "app",
      app: _name === "a bot login that does not match the App slug" ? { ...app, botLogin: "other-bot[bot]" } : app,
    }),
    {
      cwd: "/repo",
      env: { SUPERMAN_APP_KEY_PATH: keyFile() },
      http: fakeHttp(appRoutes(overrides)).http,
      now: () => now,
    },
  );
  const outcome = await identity.token().then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  expect(outcome).toContain(message);
});

test("an App response that is not JSON is a tool refusal", async () => {
  const base = fakeHttp(appRoutes());
  const identity = createIdentity(config({ mode: "app", app }), {
    cwd: "/repo",
    env: { SUPERMAN_APP_KEY_PATH: keyFile() },
    http: async (url: string, init: HttpRequest) => {
      if (url.endsWith("/app")) return { status: 200, text: async () => "not json" };
      return base.http(url, init);
    },
    now: () => now,
  });
  await expect(identity.token()).rejects.toThrow("GitHub API /app returned invalid JSON");
});

test("a repository page network failure is a tool refusal", async () => {
  const base = fakeHttp(appRoutes());
  const identity = createIdentity(config({ mode: "app", app }), {
    cwd: "/repo",
    env: { SUPERMAN_APP_KEY_PATH: keyFile() },
    http: async (url: string, init: HttpRequest) => {
      if (url.includes("/installation/repositories")) throw new Error("network down");
      return base.http(url, init);
    },
    now: () => now,
  });
  const outcome = await identity.token().then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  expect(outcome).toContain("installation/repositories failed");
});

test("a repository page that is not JSON is a tool refusal", async () => {
  const base = fakeHttp(appRoutes());
  const identity = createIdentity(config({ mode: "app", app }), {
    cwd: "/repo",
    env: { SUPERMAN_APP_KEY_PATH: keyFile() },
    http: async (url: string, init: HttpRequest) => {
      if (url.includes("/installation/repositories")) return { status: 200, text: async () => "not json" };
      return base.http(url, init);
    },
    now: () => now,
  });
  const outcome = await identity.token().then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  expect(outcome).toContain("installation/repositories returned invalid JSON");
});

test("an installation list may contain unknown entries", async () => {
  const fake = fakeHttp(
    appRoutes({
      "https://api.github.com/app/installations?per_page=100": {
        body: [
          null,
          {
            id: 99,
            app_id: 123456,
            account: { login: "r3dlex" },
            permissions: EXPECTED_PERMISSIONS,
            repository_selection: "selected",
          },
        ],
      },
    }),
  );
  const identity = createIdentity(config({ mode: "app", app }), {
    cwd: "/repo",
    env: { SUPERMAN_APP_KEY_PATH: keyFile() },
    http: fake.http,
    now: () => now,
  });
  expect(await identity.token().catch(() => null)).toBe("ghs_installation_token");
});

test("machine-user mode falls back to GITHUB_TOKEN", async () => {
  const identity = createIdentity(config({ mode: "machine-user", login: "r3dlex-bot" }), {
    cwd: "/repo",
    env: { GITHUB_TOKEN: "fallback-pat" },
    now: () => now,
  });
  await expect(identity.token()).resolves.toBe("fallback-pat");
});

test("machine-user mode derives the fork from a repo without an owner slash", () => {
  const identity = createIdentity(
    {
      forge: { repo: "superman", baseBranch: "main" },
      identity: { approvers: [], agent: { mode: "machine-user", login: "r3dlex-bot" } },
    },
    { cwd: "/repo", env: {}, now: () => now },
  );
  expect(identity.pushRemote()).toEqual({ name: "origin", repo: "r3dlex-bot/superman" });
});

test("app mode uses the wall clock when no clock is injected", async () => {
  const routes = appRoutes({
    "https://api.github.com/app/installations/99/access_tokens": {
      body: {
        token: "ghs_installation_token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        permissions: EXPECTED_PERMISSIONS,
        repository_selection: "selected",
      },
    },
  });
  const identity = createIdentity(config({ mode: "app", app }), {
    cwd: "/repo",
    env: { SUPERMAN_APP_KEY_PATH: keyFile() },
    http: fakeHttp(routes).http,
  });
  expect(await identity.token().catch(() => null)).toBe("ghs_installation_token");
});

test("app mode refuses a botLogin that is listed in identity.approvers", async () => {
  const fake = fakeHttp(appRoutes());
  const identity = createIdentity(
    {
      forge: { repo: "r3dlex/superman", baseBranch: "main" },
      identity: { approvers: ["br4vesirrobin", "r3dlex-superman-bot[bot]"], agent: { mode: "app", app } },
    },
    {
      cwd: "/repo",
      env: { SUPERMAN_APP_KEY_PATH: keyFile() },
      http: fake.http,
      now: () => now,
    },
  );
  const outcome = await identity.token().then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  expect(outcome).toContain("agent identity is an approver: r3dlex-superman-bot[bot]");
  expect(fake.calls).toEqual([]);
});
