import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ExecHost } from "../../src/exec.ts";
import type { Http, HttpRequest } from "../../src/identity.ts";

export const VALID_CONFIG = readFileSync(new URL("../fixtures/config.valid.json", import.meta.url), "utf8");

export const MACHINE_USER_CONFIG = (() => {
  const cfg = JSON.parse(VALID_CONFIG) as { identity: { agent: unknown } };
  cfg.identity.agent = { mode: "machine-user", login: "r3dlex-bot" };
  return JSON.stringify(cfg);
})();

export const APP_TOKEN = "ghs_installation_token";
export const APP_NOW = 1_700_000_000_000;

const EXPECTED_PERMISSIONS = {
  actions: "write",
  checks: "read",
  contents: "write",
  metadata: "read",
  pull_requests: "write",
  statuses: "read",
  workflows: "write",
};

export const APP_PRIVATE_KEY = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
}).privateKey;

export type Route = { program: string; args?: string[]; stdout?: string; stderr?: string; code?: number };
export type RecordedCall = { program: string; args: string[]; env: Record<string, string> };

export function lsTreeZ(paths: readonly string[], mode = "100644"): string {
  const oid = "a".repeat(40);
  return paths.map((path) => `${mode} blob ${oid}\t${path}\0`).join("");
}

export function fakeHostWithCalls(routes: Route[]): { host: ExecHost; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly route: Route;
    constructor(program: string, options: { args: string[]; env?: Record<string, string> }) {
      calls.push({ program, args: options.args, env: options.env ?? {} });
      const route = routes.findLast(
        (entry) =>
          (entry.program === program || program.endsWith(`/${entry.program}`)) &&
          (entry.args === undefined || entry.args.join("\u0000") === options.args.join("\u0000")),
      );
      this.route = route ?? { program, code: 1, stderr: `unexpected ${program} ${options.args.join(" ")}` };
    }
    spawn() {
      return {
        pid: 1,
        stdout: stream(this.route.stdout ?? ""),
        stderr: stream(this.route.stderr ?? ""),
        status: Promise.resolve({ code: this.route.code ?? 0, signal: null }),
        kill() {},
      };
    }
  }
  return { host: { Command: FakeCommand as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake" }, calls };
}

export function fakeHost(routes: Route[]): ExecHost {
  return fakeHostWithCalls(routes).host;
}

export function fakeAppHttp(overrides: Record<string, { status?: number; body: unknown }> = {}): {
  http: Http;
  calls: { url: string; init: HttpRequest }[];
} {
  const calls: { url: string; init: HttpRequest }[] = [];
  const all: Record<string, { status?: number; body: unknown }> = {
    "https://api.github.com/app": { body: { id: 123456, slug: "r3dlex-superman-bot" } },
    "https://api.github.com/app/installations?per_page=100": {
      body: [{ id: 99, app_id: 123456, account: { login: "r3dlex" }, permissions: EXPECTED_PERMISSIONS }],
    },
    "https://api.github.com/app/installations/99": {
      body: { id: 99, app_id: 123456, account: { login: "r3dlex" }, permissions: EXPECTED_PERMISSIONS },
    },
    "https://api.github.com/app/installations/99/access_tokens": {
      body: {
        token: APP_TOKEN,
        expires_at: new Date(APP_NOW + 3_600_000).toISOString(),
        permissions: EXPECTED_PERMISSIONS,
      },
    },
    "https://api.github.com/installation/repositories?per_page=100&page=1": {
      body: { total_count: 1, repositories: [{ full_name: "r3dlex/superman" }] },
    },
    ...overrides,
  };
  const http: Http = async (url, init) => {
    calls.push({ url, init });
    const route = all[url];
    if (!route) return { status: 404, text: async () => JSON.stringify({ message: "not found" }) };
    return { status: route.status ?? 200, text: async () => JSON.stringify(route.body) };
  };
  return { http, calls };
}
