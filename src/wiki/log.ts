import { readFileSync } from "node:fs";
import { asObject, nonEmptyText } from "../core/json.ts";
import { type ExecHost, exec } from "../exec.ts";
import { WIKI_LOG_PATH } from "../vault.ts";
import { type FenceState, isClosingFence, parseOpeningFence, stripInlineCodeSpans } from "./markdown.ts";
import { parseIsoDate } from "./timestamp.ts";
import type { WikiFailure, WikiPrIdentity, YamlValue } from "./types.ts";
import { extractFrontmatter } from "./yaml.ts";

export function isLogArchivePage(file: string, frontmatter?: YamlValue): boolean {
  const fmObj = asObject(frontmatter);
  const typeVal = fmObj && Object.hasOwn(fmObj, "type") ? fmObj.type : undefined;
  if (typeVal === "log-archive" || typeVal === "log_archive") return true;
  return /(?:^|\/)log-[^/]+\.md$/u.test(file) || /^wiki\/logs\/.+\.md$/u.test(file);
}

type LogEntry = {
  prNumber: number;
  date: string;
  line: number;
  text: string;
};

export type ActiveLogParse = {
  entries: Map<number, LogEntry>;
  failures: WikiFailure[];
};

const FORGE_TIMEOUT_MS = 30_000;

function hasFakeFutureMergeMetadata(text: string): boolean {
  const normalized = text.replace(/\s+/gu, " ");
  const patterns = [
    /\b(?:merged_at|merge_sha|squash_sha|merged_sha|merge_commit) ?[:=]/iu,
    /\bmerged (?:at|on) \d{4}-\d{2}-\d{2}/iu,
    /\b(?:squash|merge) (?:commit|sha) ?[:=]? ?[0-9a-f]{7,64}\b/iu,
    /\bmerged ?[:=] ?(?:\d{4}-\d{2}-\d{2}|[0-9a-f]{7,64})\b/iu,
  ];
  return patterns.some((pattern) => pattern.test(normalized));
}

function advanceFence(line: string, current: FenceState | undefined): { next: FenceState | undefined; skip: boolean } {
  if (current) {
    return { next: isClosingFence(line, current) ? undefined : current, skip: true };
  }
  const opening = parseOpeningFence(line);
  return opening ? { next: opening, skip: true } : { next: undefined, skip: false };
}

type NonFenceLine = { lineNumber: number; lineText: string; afterBlank: boolean };
type EntryLead = { kind: "bullet" | "heading"; indent: number };

function iterateNonFenceLines(content: string, startLine = 1): NonFenceLine[] {
  const lines = content.replaceAll("\r\n", "\n").split("\n");
  const out: NonFenceLine[] = [];
  let fence: FenceState | undefined;
  let afterBlank = true;
  for (const [i, lineText] of lines.entries()) {
    const toggled = advanceFence(lineText, fence);
    fence = toggled.next;
    if (toggled.skip || lineText.trim() === "") {
      afterBlank = true;
      continue;
    }
    out.push({ lineNumber: startLine + i, lineText, afterBlank });
    afterBlank = false;
  }
  return out;
}

function parseLogEntryLead(lineText: string): EntryLead | undefined {
  const match = /^([ \t]*)(?:([-*+])|(#{3,6}))[ \t]/u.exec(lineText);
  if (!match) return undefined;
  return { kind: match[2] !== undefined ? "bullet" : "heading", indent: (match[1] as string).length };
}

function extractPrToken(lineText: string): string | undefined {
  const match = /\bPR\s+#(0\d+|[1-9]\d*)\b/u.exec(stripInlineCodeSpans(lineText));
  return match ? (match[1] as string) : undefined;
}

function continuesLogEntry(
  active: EntryLead,
  lineText: string,
  afterBlank: boolean,
  prLead: EntryLead | undefined,
): boolean {
  const isHeading = /^ {0,3}#{1,6}[ \t]/u.test(lineText);
  if (active.kind === "heading") {
    return !isHeading && !(prLead !== undefined && prLead.indent <= active.indent);
  }
  const leadingIndent = (/^[ \t]*/u.exec(lineText) as RegExpExecArray)[0].length;
  const isBullet = /^[ \t]*[-*+][ \t]/u.test(lineText);
  return leadingIndent > active.indent || (!afterBlank && !isHeading && !isBullet);
}

function isIndentedCodeAfterBlank(afterBlank: boolean, lineText: string): boolean {
  return afterBlank && /^(?: {4}|\t)/u.test(lineText);
}

export function parseActiveLog(content: string, file = WIKI_LOG_PATH): ActiveLogParse {
  const failures: WikiFailure[] = [];
  const entries = new Map<number, LogEntry>();
  const fm = extractFrontmatter(content);
  if (!fm.ok || fm.hasFrontmatter) {
    failures.push({
      file,
      line: 1,
      code: "malformed-reserved-file",
      message: `${file} must be frontmatter-free`,
      fix: `remove YAML frontmatter from ${file} and keep newest-first YYYY-MM-DD headings`,
    });
    return { entries, failures };
  }

  let currentDate: string | undefined;
  let previousDate: string | undefined;
  let activeEntry: (LogEntry & { kind: "bullet" | "heading"; indent: number }) | undefined;

  const flushActiveEntry = (): void => {
    if (!activeEntry) return;
    if (hasFakeFutureMergeMetadata(activeEntry.text)) {
      failures.push({
        file,
        line: activeEntry.line,
        code: "fake-merge-metadata",
        message: `PR #${activeEntry.prNumber} log entry contains disallowed merge SHA or merge timestamp metadata`,
        fix: "record the preparation date and PR number only; never invent a future squash SHA or merge timestamp",
      });
    }
    entries.set(activeEntry.prNumber, {
      prNumber: activeEntry.prNumber,
      date: activeEntry.date,
      line: activeEntry.line,
      text: activeEntry.text,
    });
    activeEntry = undefined;
  };

  for (const { lineNumber, lineText, afterBlank } of iterateNonFenceLines(content)) {
    const h2 = /^ {0,3}##[ \t]+(.+?)[ \t]*#*[ \t]*$/u.exec(lineText);
    if (h2) {
      flushActiveEntry();
      const heading = h2[1] as string;
      const parsedDate = parseIsoDate(heading);
      if (!parsedDate.ok) {
        failures.push({
          file,
          line: lineNumber,
          code: "malformed-log-heading",
          message: `log heading "## ${heading}" is not a valid YYYY-MM-DD date (${parsedDate.reason})`,
          fix: "use a calendar-valid YYYY-MM-DD date heading without time or offset",
        });
        currentDate = undefined;
        continue;
      }
      if (previousDate !== undefined && !(heading < previousDate)) {
        failures.push({
          file,
          line: lineNumber,
          code: "log-date-order",
          message: `log date heading "## ${heading}" violates newest-first order after "## ${previousDate}"`,
          fix: "order YYYY-MM-DD headings strictly newest-first without duplicate date headings",
        });
      }
      previousDate = heading;
      currentDate = heading;
      continue;
    }

    const entryLead = parseLogEntryLead(lineText);
    const rawNum = entryLead ? extractPrToken(lineText) : undefined;
    if (activeEntry) {
      if (continuesLogEntry(activeEntry, lineText, afterBlank, rawNum !== undefined ? entryLead : undefined)) {
        activeEntry.text += `\n${lineText}`;
        continue;
      }
      flushActiveEntry();
    }

    if (isIndentedCodeAfterBlank(afterBlank, lineText)) continue;
    if (!entryLead || rawNum === undefined) continue;
    if (rawNum.startsWith("0")) {
      failures.push({
        file,
        line: lineNumber,
        code: "malformed-log-entry",
        message: `PR log entry "PR #${rawNum}" must use a canonical positive integer without leading zeros`,
        fix: `replace "PR #${rawNum}" with the canonical positive PR number`,
      });
      continue;
    }
    const prNumber = Number.parseInt(rawNum, 10);
    if (!currentDate) {
      failures.push({
        file,
        line: lineNumber,
        code: "malformed-log-entry",
        message: `PR #${prNumber} log entry appears outside a valid "## YYYY-MM-DD" preparation date heading`,
        fix: `place the PR #${prNumber} entry under a newest-first "## YYYY-MM-DD" heading`,
      });
      continue;
    }
    if (entries.has(prNumber)) {
      failures.push({
        file,
        line: lineNumber,
        code: "duplicate-pr-log-entry",
        message: `duplicate log entry for PR #${prNumber} in ${file}`,
        fix: `keep a single unique entry for PR #${prNumber} across ${file} and indexed archives`,
      });
      continue;
    }
    activeEntry = {
      prNumber,
      date: currentDate,
      line: lineNumber,
      text: lineText,
      kind: entryLead.kind,
      indent: entryLead.indent,
    };
  }
  flushActiveEntry();

  return { entries, failures };
}

export type ArchiveBodyInput = string | { body: string; bodyStartLine: number };

export function extractArchivedPrEntries(archiveBodies: ReadonlyMap<string, ArchiveBodyInput>): {
  entries: Map<number, string>;
  failures: WikiFailure[];
} {
  const entries = new Map<number, string>();
  const failures: WikiFailure[] = [];
  for (const [file, input] of archiveBodies.entries()) {
    const { body, bodyStartLine } = typeof input === "string" ? { body: input, bodyStartLine: 1 } : input;
    let activeEntry: EntryLead | undefined;
    for (const { lineNumber, lineText, afterBlank } of iterateNonFenceLines(body, bodyStartLine)) {
      const entryLead = parseLogEntryLead(lineText);
      const rawNum = entryLead ? extractPrToken(lineText) : undefined;
      if (activeEntry) {
        if (continuesLogEntry(activeEntry, lineText, afterBlank, rawNum !== undefined ? entryLead : undefined)) {
          continue;
        }
        activeEntry = undefined;
      }
      if (isIndentedCodeAfterBlank(afterBlank, lineText)) continue;
      if (!entryLead || rawNum === undefined || rawNum.startsWith("0")) continue;
      const prNumber = Number.parseInt(rawNum, 10);
      const existing = entries.get(prNumber);
      if (existing !== undefined) {
        failures.push({
          file,
          line: lineNumber,
          code: "duplicate-pr-log-entry",
          message:
            existing === file
              ? `duplicate log entry for PR #${prNumber} in indexed log archive ${file}`
              : `PR #${prNumber} is duplicated across indexed log archives (${existing} and ${file})`,
          fix: `keep PR #${prNumber} in a single log location`,
        });
      } else {
        entries.set(prNumber, file);
      }
      activeEntry = entryLead;
    }
  }
  return { entries, failures };
}

export function validatePrLogTransition(params: {
  prIdentity: WikiPrIdentity;
  headLog: ActiveLogParse;
  baseLog?: ActiveLogParse;
  baseArchivedPrs: ReadonlyMap<number, string>;
  headArchivedPrs: ReadonlyMap<number, string>;
  headArchiveFailures: readonly WikiFailure[];
}): WikiFailure[] {
  const failures: WikiFailure[] = [...params.headLog.failures, ...params.headArchiveFailures];

  for (const [prNumber, entry] of params.headLog.entries.entries()) {
    const archiveFile = params.headArchivedPrs.get(prNumber);
    if (archiveFile !== undefined) {
      failures.push({
        file: WIKI_LOG_PATH,
        line: entry.line,
        code: "duplicate-pr-log-entry",
        message: `PR #${prNumber} appears in both ${WIKI_LOG_PATH} and indexed archive ${archiveFile}`,
        fix: `remove the duplicate PR #${prNumber} entry from either ${WIKI_LOG_PATH} or ${archiveFile}`,
      });
    }
  }

  const preservedBasePrs = new Set<number>([
    ...(params.baseLog ? params.baseLog.entries.keys() : []),
    ...params.baseArchivedPrs.keys(),
  ]);
  for (const basePr of preservedBasePrs) {
    if (!params.headLog.entries.has(basePr) && !params.headArchivedPrs.has(basePr)) {
      failures.push({
        file: params.baseArchivedPrs.get(basePr) ?? WIKI_LOG_PATH,
        code: "rewritten-log-entry",
        message: `existing PR #${basePr} log entry was removed or rewritten without archiving it in an indexed archive`,
        fix: `preserve PR #${basePr} in ${WIKI_LOG_PATH} or move it into an indexed concept archive`,
      });
    }
  }

  if (!params.prIdentity.required) return failures;
  if (!params.prIdentity.verified || params.prIdentity.number === undefined) {
    failures.push({
      file: WIKI_LOG_PATH,
      code: "unverified-pr-identity",
      message: params.prIdentity.reason ?? "cannot verify current PR number against forge context",
      fix: "verify the open PR number against GitHub Actions pull_request context or gh api",
    });
    return failures;
  }

  const prNum = params.prIdentity.number;
  if (params.baseLog?.entries.has(prNum) || params.baseArchivedPrs.has(prNum)) {
    failures.push({
      file: WIKI_LOG_PATH,
      code: "old-pr-log-entry",
      message: `PR #${prNum} already existed in base history; an old entry cannot satisfy the current PR`,
      fix: `add a newly prepared entry for the current forge-verified PR number in ${WIKI_LOG_PATH}`,
    });
    return failures;
  }

  if (!params.headLog.entries.has(prNum)) {
    failures.push({
      file: WIKI_LOG_PATH,
      code: "missing-pr-log-entry",
      message: `missing newly prepared log entry for forge-verified PR #${prNum} in ${WIKI_LOG_PATH}`,
      fix: `add "- PR #${prNum}: <summary or no-promotion reason>" under a newest-first "## YYYY-MM-DD" heading in ${WIKI_LOG_PATH}`,
    });
  }

  return failures;
}

export type PrIdentityResolution =
  { ok: true; identity: WikiPrIdentity } | { ok: false; kind: "missing-tool" | "failed-command"; message: string };

function readEventPrNumber(eventPath: string): { ok: true; number: number } | { ok: false; reason: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(eventPath, "utf8"));
  } catch {
    return { ok: false, reason: `cannot read pull_request event payload at ${eventPath}` };
  }
  const pr = asObject(asObject(raw)?.pull_request);
  const num = pr?.number;
  if (!Number.isSafeInteger(num) || (num as number) < 1) {
    return { ok: false, reason: "pull_request event payload is missing a valid positive pull_request.number" };
  }
  return { ok: true, number: num as number };
}

function isPullRequestEvent(eventName: string | undefined): boolean {
  return eventName === "pull_request" || eventName === "pull_request_target";
}

function isReleaseOrMainContext(params: {
  stage: "pre-commit" | "pre-pr" | "ci" | "nightly" | "wiki-check";
  branch: string;
  baseBranch: string;
  env: Record<string, string | undefined>;
}): boolean {
  if (params.stage === "nightly") return true;
  const eventName = params.env.GITHUB_EVENT_NAME;
  if (isPullRequestEvent(eventName)) return false;
  if (eventName === "schedule" || eventName === "workflow_dispatch" || eventName === "release") return true;
  if (params.env.GITHUB_REF?.startsWith("refs/tags/")) return true;
  if (params.branch === params.baseBranch) return true;
  if (eventName === "push" && params.env.GITHUB_REF === `refs/heads/${params.baseBranch}`) {
    return true;
  }
  return false;
}

export async function resolveWikiPrIdentity(params: {
  cwd: string;
  repo: string;
  branch: string;
  baseBranch: string;
  stage: "pre-commit" | "pre-pr" | "ci" | "nightly" | "wiki-check";
  staged: boolean;
  claimedPr?: number;
  host?: ExecHost;
  env: Record<string, string | undefined>;
}): Promise<PrIdentityResolution> {
  if (params.staged && params.claimedPr === undefined) {
    return {
      ok: true,
      identity: {
        required: false,
        source: "none",
        verified: false,
        reason: "staged pre-commit check needs no PR number",
      },
    };
  }

  if (
    params.claimedPr === undefined &&
    isReleaseOrMainContext({
      stage: params.stage,
      branch: params.branch,
      baseBranch: params.baseBranch,
      env: params.env,
    })
  ) {
    return {
      ok: true,
      identity: {
        required: false,
        source: "none",
        verified: false,
        reason: "main, nightly, or release context does not invent a new PR",
      },
    };
  }

  const eventPath = nonEmptyText(params.env.GITHUB_EVENT_PATH);
  if (eventPath && (isPullRequestEvent(params.env.GITHUB_EVENT_NAME) || params.stage === "ci")) {
    const parsed = readEventPrNumber(eventPath);
    if (!parsed.ok) {
      return {
        ok: true,
        identity: { required: true, source: "github-event", verified: false, reason: parsed.reason },
      };
    }
    if (params.claimedPr !== undefined && params.claimedPr !== parsed.number) {
      return {
        ok: true,
        identity: {
          required: true,
          number: parsed.number,
          source: "github-event",
          verified: false,
          reason: `claimed --pr #${params.claimedPr} does not match forge-verified pull_request.number #${parsed.number}`,
        },
      };
    }
    return {
      ok: true,
      identity: { required: true, number: parsed.number, source: "github-event", verified: true },
    };
  }

  if (params.stage === "ci") {
    return {
      ok: true,
      identity: {
        required: true,
        source: "github-event",
        verified: false,
        reason: "CI pull-request run is missing GITHUB_EVENT_PATH for forge PR verification",
      },
    };
  }

  if (params.branch === "") {
    return {
      ok: true,
      identity: {
        required: true,
        source: "forge-api",
        verified: false,
        reason: "detached HEAD cannot verify a PR number without pull_request event or explicit release/main context",
      },
    };
  }

  const owner = params.repo.split("/")[0] as string;
  const query = `repos/${params.repo}/pulls?head=${encodeURIComponent(`${owner}:${params.branch}`)}&state=open`;
  const result = await exec(
    ["gh", "api", query],
    { cwd: params.cwd, env: params.env, timeoutMs: FORGE_TIMEOUT_MS },
    params.host,
  );
  if (result.error?.code === "ENOENT") {
    return { ok: false, kind: "missing-tool", message: "gh CLI is missing; cannot verify PR number against forge" };
  }
  if (result.error || result.status !== 0) {
    return {
      ok: false,
      kind: "failed-command",
      message: `gh api failed while verifying PR number for branch ${params.branch}: ${result.error?.message ?? result.stderr.trim()}`,
    };
  }
  let pullsRaw: unknown;
  try {
    pullsRaw = JSON.parse(result.stdout);
  } catch {
    return { ok: false, kind: "failed-command", message: "gh api returned unreadable JSON while verifying PR number" };
  }
  if (!Array.isArray(pullsRaw)) {
    return {
      ok: false,
      kind: "failed-command",
      message: "gh api returned non-array payload while verifying PR number",
    };
  }
  const matching: number[] = [];
  for (const item of pullsRaw) {
    const obj = asObject(item);
    const num = obj?.number;
    const headRef = nonEmptyText(asObject(obj?.head)?.ref);
    if (Number.isSafeInteger(num) && (num as number) >= 1 && (!headRef || headRef === params.branch)) {
      matching.push(num as number);
    }
  }
  if (matching.length === 0) {
    return {
      ok: true,
      identity: {
        required: true,
        source: "forge-api",
        verified: false,
        reason: `no open forge PR found for branch "${params.branch}"; open a draft PR first to obtain a verified PR number`,
      },
    };
  }
  if (matching.length > 1) {
    return {
      ok: true,
      identity: {
        required: true,
        source: "forge-api",
        verified: false,
        reason: `multiple open forge PRs found for branch "${params.branch}": ${matching.join(", ")}`,
      },
    };
  }
  const verifiedNumber = matching[0] as number;
  if (params.claimedPr !== undefined && params.claimedPr !== verifiedNumber) {
    return {
      ok: true,
      identity: {
        required: true,
        number: verifiedNumber,
        source: "forge-api",
        verified: false,
        reason: `claimed --pr #${params.claimedPr} does not match forge-verified PR #${verifiedNumber} for branch "${params.branch}"`,
      },
    };
  }
  return {
    ok: true,
    identity: { required: true, number: verifiedNumber, source: "forge-api", verified: true },
  };
}
