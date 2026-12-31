import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExecHost } from "../../src/exec.ts";
import { configTemplate } from "../../src/templates/config.ts";
import { vaultPolicyTemplate, wikiIndexTemplate, wikiLogTemplate } from "../../src/templates/vault.ts";
import { nodeHost, responderHost } from "./execHost.ts";
import { git, initRepo } from "./git.ts";

export type WikiRepoFixture = {
  dir: string;
  baseSha: string;
  write: (relPath: string, content: string | Uint8Array) => void;
  remove: (relPath: string) => void;
  symlink: (target: string, relPath: string) => void;
  commit: (message: string) => string;
  checkout: (branch: string, create?: boolean) => void;
  eventFile: (payload: Record<string, unknown>) => string;
};

export function writeWikiFile(root: string, relPath: string, content: string | Uint8Array): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

export function cloneWikiDir(sourceDir: string, destDir: string): void {
  cpSync(sourceDir, destDir, { recursive: true, verbatimSymlinks: true });
}

export function bindWikiFixture(dir: string, baseSha: string): WikiRepoFixture {
  let eventCount = 0;
  return {
    dir,
    baseSha,
    write(relPath: string, content: string | Uint8Array): void {
      writeWikiFile(dir, relPath, content);
    },
    remove(relPath: string): void {
      rmSync(join(dir, relPath), { force: true });
    },
    symlink(target: string, relPath: string): void {
      const full = join(dir, relPath);
      mkdirSync(dirname(full), { recursive: true });
      symlinkSync(target, full);
    },
    commit(message: string): string {
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", message);
      return git(dir, "rev-parse", "HEAD");
    },
    checkout(branch: string, create = false): void {
      if (create) {
        git(dir, "checkout", "-qb", branch);
      } else {
        git(dir, "checkout", "-q", branch);
      }
    },
    eventFile(payload: Record<string, unknown>): string {
      eventCount += 1;
      const filePath = join(dir, ".git", `event-${eventCount}.json`);
      writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      return filePath;
    },
  };
}

export function createWikiRepo(options: { enableWikiGate?: boolean; enableAffected?: boolean } = {}): WikiRepoFixture {
  const dir = initRepo("superman-wiki-");
  try {
    const write = (relPath: string, content: string | Uint8Array): void => {
      writeWikiFile(dir, relPath, content);
    };

    const config = JSON.parse(
      configTemplate({
        appId: 42,
        appSlug: "acme-agent",
        approver: "octo-approver",
        repo: "acme/widgets",
        requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates (linux)", app: "github-actions" }],
      }),
    ) as {
      gates: Record<string, unknown>;
      affected: Record<string, unknown>;
    };
    config.gates.comments = { enabled: false };
    if (options.enableWikiGate) {
      config.gates.wiki = { enabled: true };
    }
    if (options.enableAffected) {
      config.affected = { enabled: true, providers: "auto", typecheck: { mode: "verified-projects" } };
    }

    write("superman.config.json", `${JSON.stringify(config, null, 2)}\n`);
    write(".superman/vault/vault.json", vaultPolicyTemplate());
    write(".superman/vault/raw/.gitkeep", "");
    write(".superman/vault/candidates/.gitkeep", "");
    write("wiki/index.md", wikiIndexTemplate());
    write("wiki/log.md", wikiLogTemplate());
    write(".gitignore", ".superman-ci/\n");

    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "initial wiki scaffold");
    const baseSha = git(dir, "rev-parse", "HEAD");
    git(dir, "update-ref", "refs/remotes/origin/main", baseSha);

    return bindWikiFixture(dir, baseSha);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export function createGitAndGhHost(
  ghResponder: (args: readonly string[]) => {
    status?: number;
    stdout?: string;
    stderr?: string;
    throwNotFound?: boolean;
  },
): ExecHost {
  const real = nodeHost();
  const realPids = new Set<number>();
  const stub = responderHost([[({ program }) => program === "gh", ({ args }) => ghResponder(args)]]).host;
  return {
    Command: class {
      private readonly isGh: boolean;
      private readonly inner: InstanceType<ExecHost["Command"]>;
      constructor(program: string, options: ConstructorParameters<ExecHost["Command"]>[1]) {
        this.isGh = program === "gh";
        this.inner = this.isGh ? new stub.Command(program, options) : new real.Command(program, options);
      }
      spawn() {
        const child = this.inner.spawn();
        if (!this.isGh && child.pid > 0) realPids.add(child.pid);
        return child;
      }
    } as unknown as ExecHost["Command"],
    kill(pid: number, signal: string) {
      if (realPids.has(Math.abs(pid))) real.kill(pid, signal);
    },
    cwd: real.cwd,
  };
}

export function readJsonFile<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, "utf8")) as T;
}
