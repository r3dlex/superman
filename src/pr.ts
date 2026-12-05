// `superman pr open <ticket> [--draft]` (spec §5.2, §5.4). It pushes through
// the selected agent identity, opens or reuses that ticket's one PR, and never
// approves, merges or requests a review. A brought ticket is accepted only when
// the branch adds exactly its one regular ticket file, numbered as the branch.
import { loadConfigOrFail, type SupermanConfig } from "./config.ts";
import { type ExecHost, type ExecResult, exec } from "./exec.ts";
import { branchTemplate } from "./glob.ts";
import { createIdentity, defaultHttp, type Http, IdentityError } from "./identity.ts";
import { asObject, text } from "./json.ts";
import { normalizeRemote, parseHttpsRemoteUrl } from "./remote.ts";

const TOOL_TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 60_000;
const OPEN_PRS_JQ =
  "[.[] | {number, draft, user: (if .user then {login: .user.login} else null end), head: {ref: .head.ref, repo: (if .head.repo then {owner: {login: .head.repo.owner.login}} else null end)}}]";

export type PrOpenOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  http?: Http;
  now?: () => number;
  draft: boolean;
  ticket: string;
};

export type PrOpenResult = { code: 0 | 1 | 2; stdout: string; stderr: string };

class Refusal extends Error {
  constructor(
    message: string,
    readonly code: 1 | 2 = 1,
  ) {
    super(message);
    this.name = "Refusal";
  }
}

type Context = {
  cwd: string;
  host: ExecHost;
  env: Record<string, string | undefined>;
  http: Http;
  now: () => number;
};

type Change = { status: string; path: string };
type Issue = { number: number; path: string };
type OpenPullRequest = {
  number: number;
  headRefName: string;
  isDraft: boolean;
  authorLogin?: string;
  headOwner?: string;
};
type PullRequestView = {
  number: number;
  headRefName: string;
  url: string;
  isDraft: boolean;
  author?: { login?: string };
  headRepositoryOwner?: { login?: string };
  headRefOid: string;
};

type TicketBranchTemplate = {
  pattern: RegExp;
  slugGroup: number;
  nnGroup: number;
};

function compileTicketBranch(rawTemplate: string): TicketBranchTemplate | undefined {
  // branchTemplate() (src/glob.ts) turns each {slug} and {nn} into a capture
  // group in left-to-right order and escapes all other parentheses; require
  // each placeholder exactly once so group indices are unambiguous.
  const placeholders = [...rawTemplate.matchAll(/\{(slug|nn)\}/gu)].map((match) => match[1]);
  const slugGroup = placeholders.indexOf("slug") + 1;
  const nnGroup = placeholders.indexOf("nn") + 1;
  if (placeholders.length !== 2 || !slugGroup || !nnGroup) return undefined;
  return { pattern: branchTemplate(rawTemplate), slugGroup, nnGroup };
}

function parseTicketBranch(
  template: TicketBranchTemplate,
  branch: string,
): { slug: string; number: number } | undefined {
  const match = template.pattern.exec(branch);
  if (!match) return undefined;
  return { slug: match[template.slugGroup], number: Number(match[template.nnGroup]) };
}

function ticketNumber(value: string): number | undefined {
  const base = value.split("/").at(-1) ?? value;
  const match = /^(\d+)(?:-|$)/u.exec(base);
  return match ? Number(match[1]) : undefined;
}

function parseOpenPullRequestItem(item: unknown): OpenPullRequest {
  const entry = asObject(item);
  if (!entry || typeof entry.number !== "number") throw new Refusal("cannot read open PRs", 2);
  const head = asObject(entry.head);
  if (!head) throw new Refusal("cannot read open PRs", 2);
  const headRefName = text(head.ref);
  if (!headRefName) throw new Refusal("cannot read open PRs", 2);
  const authorLogin = text(asObject(entry.user)?.login);
  const headOwner = text(asObject(asObject(head.repo)?.owner)?.login);
  return {
    number: entry.number,
    headRefName,
    isDraft: entry.draft === true,
    ...(authorLogin ? { authorLogin } : {}),
    ...(headOwner ? { headOwner } : {}),
  };
}

function parseOpenPullRequests(raw: string): OpenPullRequest[] {
  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) throw new Refusal("cannot read open PRs", 2);
  const pulls: OpenPullRequest[] = [];
  for (const line of lines) {
    const page = parseJson<unknown>(line, "cannot read open PRs");
    if (!Array.isArray(page)) throw new Refusal("cannot read open PRs", 2);
    for (const item of page) pulls.push(parseOpenPullRequestItem(item));
  }
  return pulls;
}

function padded(number: number): string {
  return String(number).padStart(2, "0");
}

function issueNumber(path: string): number | undefined {
  const name = path.split("/").at(-1) ?? path;
  const match = /^(\d+)-/u.exec(name);
  return match ? Number(match[1]) : undefined;
}

function issueFiles(files: string[], slug: string): Issue[] {
  const prefix = `.scratch/${slug}/issues/`;
  const issues: Issue[] = [];
  for (const path of files) {
    if (!path.startsWith(prefix) || !path.endsWith(".md")) continue;
    const number = issueNumber(path);
    if (number !== undefined) issues.push({ number, path });
  }
  return issues;
}

function parseJson<T>(text: string, message: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Refusal(message, 2);
  }
}

function parseChanges(text: string): Change[] {
  const changes: Change[] = [];
  for (const line of text.split(/\r?\n/u)) {
    if (!line) continue;
    const parts = line.split("\t");
    const status = parts[0] ?? "";
    const path = status.startsWith("R") || status.startsWith("C") ? parts[2] : parts[1];
    if (path) changes.push({ status, path });
  }
  return changes;
}

async function readTicket(path: string, context: Context): Promise<string> {
  return gitText(["show", `HEAD:${path}`], context, `ticket file is missing from the head: ${path}`);
}

function ticketTitle(content: string, number: number): string {
  const heading = content.split(/\r?\n/u).find((line) => line.startsWith("# "));
  return heading ? heading.slice(2).trim() : `ticket ${padded(number)}`;
}

async function git(args: string[], context: Context): Promise<ExecResult> {
  return exec(["git", ...args], { cwd: context.cwd, env: context.env, timeoutMs: TOOL_TIMEOUT_MS }, context.host);
}

async function gitText(args: string[], context: Context, message: string): Promise<string> {
  const result = await git(args, context);
  if (result.error || result.status !== 0) throw new Refusal(message, 2);
  return result.stdout;
}

function ghEnvironment(context: Context, token: string | undefined): Record<string, string | undefined> {
  return token ? { ...context.env, GH_TOKEN: token } : context.env;
}

async function gh(args: string[], context: Context, token: string | undefined, message: string): Promise<string> {
  const result = await exec(
    ["gh", ...args],
    { cwd: context.cwd, env: ghEnvironment(context, token), timeoutMs: TOOL_TIMEOUT_MS },
    context.host,
  );
  if (result.error || result.status !== 0) throw new Refusal(message, 2);
  return result.stdout;
}

async function normalTicket(changes: Change[], basePath: string, baseRef: string, context: Context): Promise<string> {
  const tracker = changes.filter((change) => change.path.startsWith(".scratch/"));
  const other = tracker.find((change) => change.path !== basePath);
  if (other) throw new Refusal(`ticket PR changes another tracker file: ${other.path}`);
  const tree = await gitText(["ls-tree", "HEAD", "--", basePath], context, "cannot read the ticket file mode");
  if (tree.split(/\s+/u)[0] !== "100644") throw new Refusal("ticket file is not a regular file");
  if (tracker.some((change) => change.path === basePath)) {
    const diff = await gitText(
      ["diff", "--unified=0", `${baseRef}...HEAD`, "--", basePath],
      context,
      "cannot read the ticket diff",
    );
    const changed = diff
      .split(/\r?\n/u)
      .filter(
        (line) => (line.startsWith("+") || line.startsWith("-")) && !line.startsWith("+++") && !line.startsWith("---"),
      );
    const outside = changed.find((line) => !/^\*\*Status:\*\*/u.test(line.slice(1)));
    if (outside) throw new Refusal(`ticket PR changes ${basePath} outside its Status line`);
  }
  return basePath;
}

async function broughtTicket(changes: Change[], slug: string, number: number, context: Context): Promise<string> {
  const prefix = `.scratch/${slug}/issues/`;
  const tracker = changes.filter((change) => change.path.startsWith(".scratch/"));
  const added = tracker.filter(
    (change) =>
      change.status === "A" &&
      change.path.startsWith(prefix) &&
      change.path.endsWith(".md") &&
      issueNumber(change.path) === number,
  );
  if (added.length === 0) {
    throw new Refusal(`brought ticket ${padded(number)} must add exactly one ticket file under ${prefix}`);
  }
  if (added.length > 1) {
    const extra = added.find((change) => change.path !== added[0]?.path);
    throw new Refusal(
      `brought ticket ${padded(number)} changes more than its one ticket file: ${extra?.path ?? added[1]?.path}`,
    );
  }
  const path = added[0]?.path ?? "";
  const other = tracker.find((change) => change.path !== path);
  if (other) {
    throw new Refusal(`brought ticket ${padded(number)} changes more than its one ticket file: ${other.path}`);
  }
  const tree = await gitText(["ls-tree", "HEAD", "--", path], context, "cannot read the ticket file mode");
  const mode = tree.split(/\s+/u)[0];
  if (mode === "100755") throw new Refusal("brought ticket file is executable");
  if (mode === "120000") throw new Refusal("brought ticket file is a symlink");
  if (mode !== "100644") throw new Refusal("brought ticket file is not a regular file");
  const content = await readTicket(path, context);
  const kinds = content.split(/\r?\n/u).filter((line) => /^\*\*Kind:\*\*/u.test(line));
  if (kinds.length !== 1 || !/^\*\*Kind:\*\*\s+(behavior|refactor)\s*$/u.test(kinds[0] ?? "")) {
    throw new Refusal(`brought ticket ${padded(number)} must declare exactly one Kind: behavior or refactor`);
  }
  return path;
}

function verifyView(
  view: PullRequestView,
  identity: ReturnType<typeof createIdentity>,
  branch: string,
  expectedOwner: string,
  draft: boolean,
): void {
  if (view.author?.login !== identity.expectedAuthor()) {
    throw new Refusal(`PR author is ${view.author?.login}, expected ${identity.expectedAuthor()}`);
  }
  if (view.headRefName !== branch) throw new Refusal(`PR head is ${view.headRefName}, expected ${branch}`);
  if (view.headRepositoryOwner?.login !== expectedOwner) {
    throw new Refusal(`PR head owner is ${view.headRepositoryOwner?.login ?? "missing"}, expected ${expectedOwner}`);
  }
  if (draft && view.isDraft !== true) throw new Refusal("PR is not a draft");
}

async function openTicketPr(config: SupermanConfig, context: Context, options: PrOpenOptions): Promise<string> {
  const number = ticketNumber(options.ticket);
  if (number === undefined) throw new Refusal(`ticket ${options.ticket} is not a ticket number`);
  const branch = (
    await gitText(["rev-parse", "--abbrev-ref", "HEAD"], context, "cannot read the current branch")
  ).trim();
  const template = compileTicketBranch(config.branches?.ticket ?? "ticket/{slug}-{nn}");
  if (!template) throw new Refusal(`branch ${branch} is not a ticket branch`);
  const parsed = parseTicketBranch(template, branch);
  if (!parsed) throw new Refusal(`branch ${branch} is not a ticket branch`);
  const slug = parsed.slug;
  if (parsed.number !== number) throw new Refusal(`ticket ${padded(number)} does not match branch ${branch}`);

  const baseRef = `origin/${config.forge.baseBranch}`;
  await gitText(["rev-parse", "--verify", baseRef], context, `base ${baseRef} is missing`);
  const baseFiles = (await gitText(["ls-tree", "-r", "--name-only", baseRef], context, `cannot read ${baseRef}`))
    .split(/\r?\n/u)
    .filter(Boolean);
  const baseTicket = issueFiles(baseFiles, slug).find((issue) => issue.number === number);
  const changes = parseChanges(
    await gitText(["diff", "--name-status", `${baseRef}...HEAD`], context, "cannot read the branch diff"),
  );
  const ticketPath = baseTicket
    ? await normalTicket(changes, baseTicket.path, baseRef, context)
    : await broughtTicket(changes, slug, number, context);
  const content = await readTicket(ticketPath, context);

  const identity = createIdentity(config, {
    cwd: context.cwd,
    env: context.env,
    http: context.http,
    now: context.now,
  });
  const remote = identity.pushRemote();
  const remoteUrl = (
    await gitText(
      ["remote", "get-url", "--push", "--all", remote.name],
      context,
      `push remote ${remote.name} is not configured`,
    )
  ).trim();
  if (normalizeRemote(remoteUrl) !== remote.repo.toLowerCase()) {
    throw new Refusal(`push remote ${remote.name} is ${normalizeRemote(remoteUrl)}, expected ${remote.repo}`);
  }
  if (!parseHttpsRemoteUrl(remoteUrl)) {
    throw new Refusal(
      `push remote ${remote.name} must use HTTPS without embedded credentials so Git authenticates with the agent token`,
    );
  }

  let token: string | undefined;
  try {
    token = await identity.token();
  } catch (error) {
    if (!(error instanceof IdentityError)) throw error;
    throw new Refusal(error.message, error.tool ? 2 : 1);
  }
  if (config.identity.agent.mode === "machine-user") {
    const user = asObject(
      parseJson<unknown>(
        await gh(["api", "/user"], context, token, "identity check failed"),
        "cannot read the agent identity",
      ),
    );
    if (typeof user?.login !== "string") throw new Refusal("identity check failed", 2);
    if (config.identity.approvers.includes(user.login)) {
      throw new Refusal(`agent identity is an approver: ${user.login}`);
    }
    if (user.login !== identity.expectedAuthor()) {
      throw new Refusal(`agent login is ${user.login}, expected ${identity.expectedAuthor()}`);
    }
  }

  const head = identity.prHead(branch);
  const expectedOwner = head.includes(":") ? (head.split(":")[0] ?? "") : (config.forge.repo.split("/")[0] ?? "");
  const listed = parseOpenPullRequests(
    await gh(
      ["api", "--paginate", "--jq", OPEN_PRS_JQ, `repos/${config.forge.repo}/pulls?state=open&per_page=100`],
      context,
      token,
      "cannot list open PRs",
    ),
  );
  const claim = listed.find(
    (pr) => pr.headRefName !== branch && parseTicketBranch(template, pr.headRefName)?.number === number,
  );
  if (claim) {
    throw new Refusal(`ticket ${padded(number)} is already claimed by open PR #${claim.number} (${claim.headRefName})`);
  }
  const matching = listed.filter((pr) => pr.headRefName === branch);
  for (const entry of matching) {
    if (entry.authorLogin !== identity.expectedAuthor()) {
      throw new Refusal(`ticket branch ${branch} has an open PR by ${entry.authorLogin ?? "unknown"}`);
    }
    if (entry.headOwner !== expectedOwner) {
      throw new Refusal(`ticket branch ${branch} has an open PR from ${entry.headOwner ?? "missing owner"}`);
    }
  }
  if (matching.length > 1) {
    throw new Refusal(`ticket branch ${branch} has multiple open PRs`);
  }
  const existing = matching[0];

  const pushed = await exec(
    [
      "git",
      "-c",
      "core.askPass=",
      "-c",
      "credential.helper=",
      "-c",
      "credential.helper=!gh auth git-credential",
      "push",
      remote.name,
      `HEAD:${branch}`,
    ],
    {
      cwd: context.cwd,
      env: {
        ...ghEnvironment(context, token),
        GIT_ASKPASS: "",
        SSH_ASKPASS: "",
        GIT_TERMINAL_PROMPT: "0",
      },
      timeoutMs: PUSH_TIMEOUT_MS,
    },
    context.host,
  );
  if (pushed.error || pushed.status !== 0) throw new Refusal(`git push to ${remote.name} failed`, 2);

  let prNumber = existing?.number;
  if (existing) {
    if (!options.draft && existing.isDraft) {
      await gh(
        ["pr", "ready", String(existing.number), "--repo", config.forge.repo],
        context,
        token,
        "gh pr ready failed",
      );
    }
  } else {
    const args = [
      "pr",
      "create",
      "--repo",
      config.forge.repo,
      "--head",
      head,
      "--base",
      config.forge.baseBranch,
      "--title",
      ticketTitle(content, number),
      "--body",
      content,
    ];
    if (options.draft) args.push("--draft");
    const url = (await gh(args, context, token, "gh pr create failed")).trim();
    const created = /(\d+)\/?$/u.exec(url);
    if (!created) throw new Refusal("gh pr create did not return a PR number", 2);
    prNumber = Number(created[1]);
  }

  const parsedView = asObject(
    parseJson<unknown>(
      await gh(
        [
          "pr",
          "view",
          String(prNumber),
          "--repo",
          config.forge.repo,
          "--json",
          "number,url,headRefOid,isDraft,author,headRefName,headRepositoryOwner",
        ],
        context,
        token,
        "gh pr view failed",
      ),
      "cannot read the PR",
    ),
  );
  if (!parsedView) throw new Refusal("cannot read the PR", 2);
  const view = parsedView as unknown as PullRequestView;
  verifyView(view, identity, branch, expectedOwner, options.draft);
  return `pr: ${config.forge.repo}#${view.number} ${view.url} head=${view.headRefOid} draft=${view.isDraft === true}\n`;
}

export async function runPrOpen(options: PrOpenOptions): Promise<PrOpenResult> {
  const loaded = loadConfigOrFail(options.cwd);
  if (!loaded.ok) return loaded.failure;
  if (!options.host) return { code: 2, stdout: "", stderr: "pr open: no exec host\n" };
  const context: Context = {
    cwd: options.cwd,
    host: options.host,
    env: options.env ?? process.env,
    http: options.http ?? defaultHttp,
    now: options.now ?? Date.now,
  };
  try {
    return { code: 0, stdout: await openTicketPr(loaded.config, context, options), stderr: "" };
  } catch (error) {
    if (error instanceof Refusal) return { code: error.code, stdout: "", stderr: `pr open: ${error.message}\n` };
    throw error;
  }
}
