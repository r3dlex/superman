/**
 * G8 ticket traceability, brought-ticket resolution, and GC09 tracker
 * validation (derived readiness, requirement ownership, and citation
 * integrity; spec §5.2–§5.4).
 */
import { posix } from "node:path";
import { exec } from "../exec.ts";
import { type GitTarget, parseLsTreeZ, showBlob, type TreeEntry } from "../git.ts";
import { compileTicketBranch, parseTicketBranch } from "../glob.ts";

export type TicketTreeEntry = { number: number; rawNumber: string; path: string; mode: string };
export type TicketKind = "behavior" | "refactor" | "knowledge";
export type TicketKindResult = { ok: true; kind: TicketKind } | { ok: false; reason: string };

export type TraceabilityInput = {
  cwd: string;
  branch: string;
  baseSha: string;
  candidateSha: string;
  trackerRoot?: string;
  ticketTemplate?: string;
  target?: GitTarget;
};

export type TicketResolution = {
  ticket: string;
  kind: TicketKind;
  brought: boolean;
  slug: string;
  number: number;
};

export type TraceabilityResult = { ok: true; resolution: TicketResolution } | { ok: false; errors: string[] };

export type TicketStatus = "open" | "blocked" | "ready-for-agent" | "resolved" | "post-v0";

export type ReadinessTicket = {
  number: number;
  path: string;
  content: string;
};

export type DerivedReadinessInput = {
  tickets: readonly ReadinessTicket[];
  resolvedTickets: ReadonlySet<number>;
  satisfiedSelectors: ReadonlySet<string>;
  gate1Satisfied: boolean;
  ticketMap?: ReadonlyMap<number, string>;
};

export type TraceabilityFinding = {
  file?: string;
  line?: number;
  message: string;
};

export type TraceabilityCheckResult = {
  ok: boolean;
  findings: TraceabilityFinding[];
};

const REGULAR_FILE = "100644";
const DEFAULT_TRACKER_ROOT = ".scratch";
const DEFAULT_TICKET_TEMPLATE = "ticket/{slug}-{nn}";
const MAX_GIT_BYTES = 16_777_216;
const ISSUE_FILENAME = /^(\d+)-[^/]*\.md$/u;
const STATUS_DIFF_LINE = /^[+-](?:\*\*)?Status:(?:\*\*)?\s/u;
const TICKET_KINDS = new Set<string>(["behavior", "refactor", "knowledge"]);
const TICKET_STATUSES = new Set<string>(["open", "blocked", "ready-for-agent", "resolved", "post-v0"]);
const TICKET_ID_BLOCKER = /^\d{2,}$/u;
const SPEC_SELECTOR_BLOCKER = /^spec\/[A-Za-z0-9._-]+$/u;
const GATE1_BOOTSTRAP = "Gate 1 bootstrap";
const EXPLICIT_UNOWNED = /^(?:none|n\/a|tbd|unowned|-|—)$/iu;
const UNOWNED_WORD = /\b(?:unowned|tbd)\b/iu;
const REVIEWED_OWNER_REF = /\bspec\/[A-Za-z0-9._-]+(?=$|[\s`),;.])|\b(?:Done|Gate 1|cutover)\b/u;
const TICKET_REF_LIST = /\btickets?\s+(\d+(?:(?:\s*[,/–-]\s*|\s+and\s+)\d+)*)/giu;
const TICKET_REF_TOKEN = /(\d+)\s*[–-]\s*(\d+)|(\d+)/gu;
const MARKDOWN_LINK = /(?<!!)\[[^\]]*\]\(([^)]+)\)/gu;
const EXTERNAL_SCHEME = /^(?:https?:|mailto:|file:)/iu;
const EXTERNAL_URL = /\b(?:https?|file):\/\/[^\s)>\]`"']+|\bmailto:[^\s)>\]`"']+/giu;
const INLINE_CITATION = /(?<![A-Za-z0-9_./:-])([A-Za-z0-9._/-]+\.[A-Za-z][A-Za-z0-9]*):(\d+)(?![A-Za-z0-9_:])/gu;

type FenceState = { char: "`" | "~"; length: number } | undefined;

type ResolvedContext = {
  input: TraceabilityInput;
  trackerRoot: string;
  slug: string;
  number: number;
  rawNumber: string;
  baseEntries: TreeEntry[];
  candidateEntries: TreeEntry[];
};

type SourceLocation = { file: string; line: number };

type CitationIndex = {
  files: ReadonlyMap<string, string>;
  keys: readonly string[];
  anchors: Map<string, Set<string>>;
  lines: Map<string, string[]>;
  findings: TraceabilityFinding[];
};

function normalizeRoot(trackerRoot: string): string {
  return trackerRoot.replace(/\/+$/u, "");
}

function extractFieldLines(markdown: string, label: string): string[] {
  const pattern = new RegExp(`^(?:\\*\\*)?${label}:(?:\\*\\*)?[ \\t]*(.*)$`, "u");
  const values: string[] = [];
  for (const line of markdown.split(/\r?\n/u)) {
    const match = pattern.exec(line);
    if (match) values.push(match[1].trim());
  }
  return values;
}

function nextFence(line: string, current: FenceState): FenceState {
  if (!current) {
    const open = /^\s*(`{3,}|~{3,})/u.exec(line);
    return open ? { char: open[1][0] as "`" | "~", length: open[1].length } : undefined;
  }
  const close = /^\s*(`{3,}|~{3,})\s*$/u.exec(line);
  return close && close[1][0] === current.char && close[1].length >= current.length ? undefined : current;
}

function splitTableRow(line: string): string[] | undefined {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return undefined;
  return trimmed
    .replace(/^\|/u, "")
    .replace(/\|$/u, "")
    .split(/(?<!\\)\|/u)
    .map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const cells = splitTableRow(line);
  if (!cells) return false;
  return cells.every((cell) => /^:?-{3,}:?$/u.test(cell));
}

async function runGitStdout(cwd: string, args: readonly string[], target?: GitTarget): Promise<string | undefined> {
  const options = target === undefined ? {} : "Command" in target ? { host: target } : target;
  const result = await exec(
    ["git", ...args],
    { cwd, env: { ...(options.env ?? process.env) }, maxBytes: MAX_GIT_BYTES },
    options.host,
  );
  return result.error || result.status !== 0 ? undefined : result.stdout;
}

async function readTree(cwd: string, revision: string, target?: GitTarget): Promise<TreeEntry[] | undefined> {
  const stdout = await runGitStdout(cwd, ["ls-tree", "-r", "-z", revision], target);
  return stdout === undefined ? undefined : parseLsTreeZ(stdout);
}

async function changedTrackerFiles(input: TraceabilityInput, trackerRoot: string): Promise<string[] | undefined> {
  const stdout = await runGitStdout(
    input.cwd,
    [
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      `${input.baseSha}...${input.candidateSha}`,
      "--",
      trackerRoot,
    ],
    input.target,
  );
  return stdout === undefined ? undefined : stdout.split("\0").filter(Boolean);
}

/**
 * Direct Markdown ticket files under `<trackerRoot>/<slug>/issues/`.
 * G8 and G9 share this exact counter so nested files and non-Markdown files
 * never count as tickets.
 */
export function listTicketFiles(entries: readonly TreeEntry[], trackerRoot: string, slug: string): TicketTreeEntry[] {
  const prefix = `${normalizeRoot(trackerRoot)}/${slug}/issues/`;
  const tickets: TicketTreeEntry[] = [];
  for (const entry of entries) {
    if (!entry.path.startsWith(prefix)) continue;
    const match = ISSUE_FILENAME.exec(entry.path.slice(prefix.length));
    if (!match) continue;
    tickets.push({ number: Number(match[1]), rawNumber: match[1], path: entry.path, mode: entry.mode });
  }
  return tickets;
}

/**
 * Verifies that a unified diff touches at least one content line and that
 * every changed content line is a `Status:` / `**Status:**` field edit.
 */
export function onlyStatusLineChanged(diffText: string): boolean {
  const changed = diffText
    .split(/\r?\n/u)
    .filter(
      (line) => (line.startsWith("+") || line.startsWith("-")) && !line.startsWith("+++ ") && !line.startsWith("--- "),
    );
  return changed.length > 0 && changed.every((line) => STATUS_DIFF_LINE.test(line));
}

/**
 * Parses a ticket's `Kind:` declaration strictly: fails closed when missing,
 * repeated, empty, or outside `behavior | refactor | knowledge`.
 */
export function parseTicketKind(markdown: string): TicketKindResult {
  const kinds = extractFieldLines(markdown, "Kind");
  if (kinds.length === 0) return { ok: false, reason: "missing Kind line" };
  if (kinds.length > 1) return { ok: false, reason: `multiple Kind lines (${kinds.join(", ")})` };
  const kind = kinds[0];
  if (!TICKET_KINDS.has(kind)) {
    return { ok: false, reason: `invalid Kind "${kind}" (expected behavior, refactor, or knowledge)` };
  }
  return { ok: true, kind: kind as TicketKind };
}

async function checkNormalTrackerChanges(
  input: TraceabilityInput,
  ticketPath: string,
  trackerRoot: string,
  errors: string[],
): Promise<void> {
  const changed = await changedTrackerFiles(input, trackerRoot);
  if (changed === undefined) {
    errors.push(`G8: cannot diff ${trackerRoot} between ${input.baseSha} and ${input.candidateSha}`);
    return;
  }
  for (const file of changed) {
    if (file !== ticketPath) {
      errors.push(`G8: ticket PR may not change tracker path ${file}`);
      continue;
    }
    const diff = await runGitStdout(
      input.cwd,
      ["diff", "-U0", "--no-ext-diff", `${input.baseSha}...${input.candidateSha}`, "--", ticketPath],
      input.target,
    );
    if (diff === undefined) {
      errors.push(`G8: cannot diff ${ticketPath}`);
    } else if (!onlyStatusLineChanged(diff)) {
      errors.push(`G8: ticket PR may only edit the Status line of ${ticketPath}`);
    }
  }
}

async function resolveNormalTicket(
  ctx: ResolvedContext,
  baseTicket: TicketTreeEntry,
  errors: string[],
): Promise<TraceabilityResult> {
  if (baseTicket.rawNumber !== ctx.rawNumber) {
    errors.push(`G8: ticket ${baseTicket.path} does not match branch spelling ${ctx.rawNumber}`);
  }
  if (baseTicket.mode !== REGULAR_FILE) {
    errors.push(`G8: base ticket ${baseTicket.path} must have mode ${REGULAR_FILE}, got ${baseTicket.mode}`);
  }
  const candidateTicket = ctx.candidateEntries.find((entry) => entry.path === baseTicket.path);
  if (!candidateTicket) {
    errors.push(`G8: ticket ${baseTicket.path} was deleted or renamed on candidate`);
  } else if (candidateTicket.mode !== REGULAR_FILE) {
    errors.push(`G8: candidate ticket ${baseTicket.path} must have mode ${REGULAR_FILE}, got ${candidateTicket.mode}`);
  }
  let kind: TicketKind | undefined;
  const content = await showBlob(ctx.input.cwd, ctx.input.baseSha, baseTicket.path, ctx.input.target);
  if (content === undefined) {
    errors.push(`G8: cannot read ${baseTicket.path} on ${ctx.input.baseSha}`);
  } else {
    const parsedKind = parseTicketKind(content);
    if (!parsedKind.ok) errors.push(`G8: ${baseTicket.path}: ${parsedKind.reason}`);
    else kind = parsedKind.kind;
  }
  await checkNormalTrackerChanges(ctx.input, baseTicket.path, ctx.trackerRoot, errors);
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    resolution: {
      ticket: baseTicket.path,
      kind: kind as TicketKind,
      brought: false,
      slug: ctx.slug,
      number: ctx.number,
    },
  };
}

async function readBroughtKind(
  input: TraceabilityInput,
  brought: TicketTreeEntry,
  errors: string[],
): Promise<TicketKind | undefined> {
  if (brought.mode !== REGULAR_FILE) {
    errors.push(`G8: brought ticket ${brought.path} must have mode ${REGULAR_FILE}, got ${brought.mode}`);
    return undefined;
  }
  const content = await showBlob(input.cwd, input.candidateSha, brought.path, input.target);
  if (content === undefined) {
    errors.push(`G8: cannot read brought ticket ${brought.path} on ${input.candidateSha}`);
    return undefined;
  }
  const parsedKind = parseTicketKind(content);
  if (!parsedKind.ok) {
    errors.push(`G8: brought ticket ${brought.path}: ${parsedKind.reason}`);
    return undefined;
  }
  if (parsedKind.kind === "knowledge") {
    errors.push(`G8: brought ticket ${brought.path} cannot declare Kind: knowledge`);
    return undefined;
  }
  return parsedKind.kind;
}

async function checkMergeBaseForBrought(ctx: ResolvedContext, errors: string[]): Promise<boolean> {
  const mergeBaseRaw = await runGitStdout(
    ctx.input.cwd,
    ["merge-base", ctx.input.baseSha, ctx.input.candidateSha],
    ctx.input.target,
  );
  const mergeBaseSha = mergeBaseRaw?.trim();
  if (!mergeBaseSha) {
    errors.push(`G8: cannot resolve merge-base of ${ctx.input.baseSha} and ${ctx.input.candidateSha}`);
    return false;
  }
  const mergeBaseEntries =
    mergeBaseSha === ctx.input.baseSha
      ? ctx.baseEntries
      : await readTree(ctx.input.cwd, mergeBaseSha, ctx.input.target);
  if (!mergeBaseEntries) {
    errors.push(`G8: cannot read tree for merge-base ${mergeBaseSha}`);
    return false;
  }
  const mergeBaseMatches = listTicketFiles(mergeBaseEntries, ctx.trackerRoot, ctx.slug).filter(
    (entry) => entry.number === ctx.number,
  );
  if (mergeBaseMatches.length > 0) {
    errors.push(`G8: merge-base already holds ticket ${ctx.number}, so this PR cannot bring it`);
  }
  return true;
}

async function resolveBroughtTicket(ctx: ResolvedContext, errors: string[]): Promise<TraceabilityResult> {
  if (!(await checkMergeBaseForBrought(ctx, errors))) return { ok: false, errors };
  const candidateMatches = listTicketFiles(ctx.candidateEntries, ctx.trackerRoot, ctx.slug).filter(
    (entry) => entry.number === ctx.number,
  );
  const brought = candidateMatches.length === 1 ? candidateMatches[0] : undefined;
  let kind: TicketKind | undefined;
  if (!brought) {
    errors.push(
      `G8: expected exactly one brought ticket file for ticket ${ctx.number}, found ${candidateMatches.length}`,
    );
  } else {
    if (brought.rawNumber !== ctx.rawNumber) {
      errors.push(`G8: brought ticket ${brought.path} does not match branch spelling ${ctx.rawNumber}`);
    }
    kind = await readBroughtKind(ctx.input, brought, errors);
  }
  const changed = await changedTrackerFiles(ctx.input, ctx.trackerRoot);
  if (changed === undefined) {
    errors.push(`G8: cannot diff ${ctx.trackerRoot} between ${ctx.input.baseSha} and ${ctx.input.candidateSha}`);
  } else {
    for (const file of changed) {
      if (file !== brought?.path) errors.push(`G8: brought ticket PR may not change tracker path ${file}`);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    resolution: {
      ticket: (brought as TicketTreeEntry).path,
      kind: kind as TicketKind,
      brought: true,
      slug: ctx.slug,
      number: ctx.number,
    },
  };
}

/**
 * Full G8 ticket traceability resolver for approved-base and brought tickets.
 */
export async function resolveTicketTraceability(input: TraceabilityInput): Promise<TraceabilityResult> {
  const compiled = compileTicketBranch(input.ticketTemplate ?? DEFAULT_TICKET_TEMPLATE);
  if (!compiled) return { ok: false, errors: ["G8: invalid ticket branch template"] };
  const parsed = parseTicketBranch(compiled, input.branch);
  if (!parsed) return { ok: false, errors: [`G8: branch "${input.branch}" does not match ticket branch template`] };
  const rawNumber = compiled.pattern.exec(input.branch)?.[compiled.nnGroup] as string;

  const [baseEntries, candidateEntries] = await Promise.all([
    readTree(input.cwd, input.baseSha, input.target),
    readTree(input.cwd, input.candidateSha, input.target),
  ]);
  if (!baseEntries) return { ok: false, errors: [`G8: cannot read tree for ${input.baseSha}`] };
  if (!candidateEntries) return { ok: false, errors: [`G8: cannot read tree for ${input.candidateSha}`] };

  const trackerRoot = normalizeRoot(input.trackerRoot ?? DEFAULT_TRACKER_ROOT);
  const errors: string[] = [];
  const specPath = `${trackerRoot}/${parsed.slug}/spec.md`;
  if (!baseEntries.some((entry) => entry.path === specPath)) {
    errors.push(`G8: ${specPath} does not exist on ${input.baseSha}`);
  }

  const baseMatches = listTicketFiles(baseEntries, trackerRoot, parsed.slug).filter(
    (entry) => entry.number === parsed.number,
  );
  if (baseMatches.length > 1) {
    errors.push(
      `G8: base holds multiple files for ticket ${parsed.number}: ${baseMatches.map((m) => m.path).join(", ")}`,
    );
    return { ok: false, errors };
  }

  const ctx: ResolvedContext = {
    input,
    trackerRoot,
    slug: parsed.slug,
    number: parsed.number,
    rawNumber,
    baseEntries,
    candidateEntries,
  };
  return baseMatches.length === 1
    ? resolveNormalTicket(ctx, baseMatches[0], errors)
    : resolveBroughtTicket(ctx, errors);
}

type BlockerParseResult = { ok: true; blockers: string[] } | { ok: false; reason: string };

function parseBlockedByValue(raw: string): BlockerParseResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "Blocked by value is empty" };
  if (/^none$/iu.test(trimmed)) return { ok: true, blockers: [] };
  const blockers: string[] = [];
  for (const part of trimmed.split(",")) {
    const token = part.trim();
    if (TICKET_ID_BLOCKER.test(token) || SPEC_SELECTOR_BLOCKER.test(token) || token === GATE1_BOOTSTRAP) {
      blockers.push(token);
      continue;
    }
    return { ok: false, reason: `invalid Blocked by token "${token}"` };
  }
  return { ok: true, blockers };
}

function blockerSatisfied(token: string, input: DerivedReadinessInput): boolean {
  if (TICKET_ID_BLOCKER.test(token)) return input.resolvedTickets.has(Number(token));
  if (SPEC_SELECTOR_BLOCKER.test(token)) return input.satisfiedSelectors.has(token);
  return input.gate1Satisfied;
}

function sameBlockers(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((token, index) => token === right[index]);
}

function validateTicketReadiness(
  ticket: ReadinessTicket,
  input: DerivedReadinessInput,
  findings: TraceabilityFinding[],
): string[] | undefined {
  const statuses = extractFieldLines(ticket.content, "Status");
  const blockedLines = extractFieldLines(ticket.content, "Blocked by");
  let status: TicketStatus | undefined;
  if (statuses.length !== 1 || !TICKET_STATUSES.has(statuses[0])) {
    findings.push({ file: ticket.path, message: `invalid or missing Status (${statuses.join(", ") || "none"})` });
  } else {
    status = statuses[0] as TicketStatus;
  }
  if (blockedLines.length !== 1) {
    findings.push({ file: ticket.path, message: `expected exactly one Blocked by line, found ${blockedLines.length}` });
    return undefined;
  }
  const parsed = parseBlockedByValue(blockedLines[0]);
  if (!parsed.ok) {
    findings.push({ file: ticket.path, message: parsed.reason });
    return undefined;
  }
  if (status === "blocked") {
    if (parsed.blockers.every((token) => blockerSatisfied(token, input))) {
      findings.push({ file: ticket.path, message: "declared Status: blocked but all blockers are satisfied" });
    }
  } else if (status === "ready-for-agent" || status === "resolved") {
    if (!parsed.blockers.every((token) => blockerSatisfied(token, input))) {
      findings.push({ file: ticket.path, message: `declared Status: ${status} with unsatisfied blockers` });
    }
  }
  return parsed.blockers;
}

function checkTicketMapEntry(
  ticket: ReadinessTicket,
  blockers: readonly string[],
  ticketMap: ReadonlyMap<number, string>,
  findings: TraceabilityFinding[],
): void {
  const mapEntry = ticketMap.get(ticket.number);
  if (mapEntry === undefined) {
    findings.push({ file: ticket.path, message: `ticket ${ticket.number} is missing from ticketMap` });
    return;
  }
  const parsedMap = parseBlockedByValue(mapEntry);
  if (!parsedMap.ok) {
    findings.push({ file: ticket.path, message: `ticketMap entry invalid: ${parsedMap.reason}` });
  } else if (!sameBlockers(blockers, parsedMap.blockers)) {
    findings.push({
      file: ticket.path,
      message: `ticketMap blockers "${parsedMap.blockers.join(", ")}" disagree with ticket "${blockers.join(", ")}"`,
    });
  }
}

/**
 * GC09 derived-readiness check (spec §5.2/§5.3): verifies each ticket's
 * declared `Status:` agrees with its `Blocked by:` grammar and optional
 * `ticketMap` entries.
 */
export function checkDerivedReadiness(input: DerivedReadinessInput): TraceabilityCheckResult {
  const findings: TraceabilityFinding[] = [];
  const seenNumbers = new Set<number>();

  for (const ticket of input.tickets) {
    seenNumbers.add(ticket.number);
    const blockers = validateTicketReadiness(ticket, input, findings);
    if (input.ticketMap && blockers !== undefined) {
      checkTicketMapEntry(ticket, blockers, input.ticketMap, findings);
    }
  }

  if (input.ticketMap) {
    for (const number of input.ticketMap.keys()) {
      if (!seenNumbers.has(number)) {
        findings.push({ file: "ticketMap", message: `ticketMap references missing ticket ${number}` });
      }
    }
  }

  return { ok: findings.length === 0, findings };
}

function ownerColumnIndex(headers: readonly string[]): number | undefined {
  const direct = headers.findIndex((cell) => /\b(?:owner|disposition)\b/iu.test(cell));
  if (direct >= 0) return direct;
  const hasRequirement = headers.some((cell) => /\brequirement\b/iu.test(cell));
  if (!hasRequirement) return undefined;
  const ticketCol = headers.findIndex((cell) => /\btickets?\b/iu.test(cell));
  return ticketCol >= 0 ? ticketCol : undefined;
}

function checkTicketRefToken(
  token: RegExpExecArray,
  lineNumber: number,
  validTicketIds: ReadonlySet<number>,
  findings: TraceabilityFinding[],
): void {
  if (token[1] === undefined) {
    const id = Number(token[3]);
    if (!validTicketIds.has(id)) findings.push({ line: lineNumber, message: `unknown ticket ID ${id}` });
    return;
  }
  const start = Number(token[1]);
  const end = Number(token[2]);
  if (end < start) {
    findings.push({ line: lineNumber, message: `invalid ticket range ${start}-${end}` });
    return;
  }
  for (const id of Array.from({ length: end - start + 1 }, (_, offset) => start + offset)) {
    if (!validTicketIds.has(id)) findings.push({ line: lineNumber, message: `unknown ticket ID ${id}` });
  }
}

function checkOwnerCell(
  cell: string,
  lineNumber: number,
  validTicketIds: ReadonlySet<number>,
  findings: TraceabilityFinding[],
): void {
  if (cell === "" || EXPLICIT_UNOWNED.test(cell) || UNOWNED_WORD.test(cell)) {
    findings.push({ line: lineNumber, message: `unowned requirement cell "${cell || "(empty)"}"` });
    return;
  }
  if (TICKET_ID_BLOCKER.test(cell)) {
    const id = Number(cell);
    if (!validTicketIds.has(id)) findings.push({ line: lineNumber, message: `unknown ticket ID ${id}` });
    return;
  }
  let matchedTicket = false;
  for (const listMatch of cell.matchAll(TICKET_REF_LIST)) {
    matchedTicket = true;
    for (const token of listMatch[1].matchAll(TICKET_REF_TOKEN)) {
      checkTicketRefToken(token, lineNumber, validTicketIds, findings);
    }
  }
  if (!matchedTicket && !REVIEWED_OWNER_REF.test(cell)) {
    findings.push({ line: lineNumber, message: `unowned requirement cell "${cell}"` });
  }
}

/**
 * GC09 requirement-ownership check (spec §5.3): verifies disposition and
 * requirement tables reference valid ticket IDs and contain no unowned/TBD/none
 * entries.
 */
export function checkRequirementOwnership(
  specMarkdown: string,
  validTicketIds: ReadonlySet<number>,
): TraceabilityCheckResult {
  const findings: TraceabilityFinding[] = [];
  const lines = specMarkdown.split(/\r?\n/u);
  let fence: FenceState;
  let ownerCol: number | undefined;
  let prevCells: string[] | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    fence = nextFence(line, fence);
    if (fence) continue;
    const cells = splitTableRow(line);
    if (!cells) {
      ownerCol = undefined;
      prevCells = undefined;
      continue;
    }
    if (ownerCol !== undefined) {
      checkOwnerCell(cells[ownerCol] ?? "", index + 1, validTicketIds, findings);
    } else if (prevCells && isTableSeparator(line)) {
      ownerCol = ownerColumnIndex(prevCells);
      prevCells = undefined;
    } else {
      prevCells = cells;
    }
  }

  return { ok: findings.length === 0, findings };
}

function headingSlug(rawHeading: string): string {
  const plain = rawHeading
    .trim()
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/[`*~]/gu, "");
  return plain
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replaceAll(" ", "-");
}

function extractHeadingAnchors(lines: readonly string[]): Set<string> {
  const anchors = new Set<string>();
  const counts = new Map<string, number>();
  let fence: FenceState;
  for (const line of lines) {
    fence = nextFence(line, fence);
    if (fence) continue;
    const match = /^#{1,6}[ \t](.+)/u.exec(line);
    if (!match) continue;
    const base = headingSlug(match[1]);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    anchors.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return anchors;
}

function resolveRelativeLinkPath(loc: SourceLocation, rawPath: string, index: CitationIndex): string | undefined {
  const isDir = rawPath.endsWith("/");
  const normalized = posix.normalize(posix.join(posix.dirname(loc.file), rawPath)).replace(/\/$/u, "");
  if (normalized === ".." || normalized.startsWith("../")) {
    index.findings.push({ file: loc.file, line: loc.line, message: `link escapes repository root: ${rawPath}` });
    return undefined;
  }
  if (isDir) {
    if (!index.keys.some((key) => key.startsWith(`${normalized}/`))) {
      index.findings.push({ file: loc.file, line: loc.line, message: `unresolved directory link: ${rawPath}` });
    }
    return undefined;
  }
  if (!index.files.has(normalized)) {
    index.findings.push({ file: loc.file, line: loc.line, message: `unresolved link target: ${rawPath}` });
    return undefined;
  }
  return normalized;
}

function checkRelativeLink(loc: SourceLocation, rawTarget: string, index: CitationIndex): void {
  const trimmed = rawTarget.trim();
  const target = trimmed.startsWith("<") && trimmed.endsWith(">") ? trimmed.slice(1, -1) : trimmed.split(/\s/u)[0];
  if (EXTERNAL_SCHEME.test(target)) return;
  const hashIndex = target.indexOf("#");
  const rawPath = hashIndex < 0 ? target : target.slice(0, hashIndex);
  const anchor = hashIndex < 0 ? undefined : target.slice(hashIndex + 1);
  const targetPath = rawPath === "" ? loc.file : resolveRelativeLinkPath(loc, rawPath, index);
  if (targetPath === undefined) return;
  if (anchor !== undefined && !index.anchors.get(targetPath)?.has(anchor.toLowerCase())) {
    index.findings.push({
      file: loc.file,
      line: loc.line,
      message: `unresolved anchor #${anchor} in ${targetPath}`,
    });
  }
}

function resolveCitedFile(
  sourcePath: string,
  citedPath: string,
  files: ReadonlyMap<string, string>,
): string | undefined {
  const relative = posix.normalize(posix.join(posix.dirname(sourcePath), citedPath));
  if (files.has(relative)) return relative;
  const rootRelative = posix.normalize(citedPath);
  return files.has(rootRelative) ? rootRelative : undefined;
}

function checkInlineCitations(loc: SourceLocation, line: string, index: CitationIndex): void {
  const withoutUrls = line.replace(EXTERNAL_URL, "");
  for (const match of withoutUrls.matchAll(INLINE_CITATION)) {
    const citedPath = match[1];
    const citedLineNumber = Number(match[2]);
    const resolved = resolveCitedFile(loc.file, citedPath, index.files);
    if (!resolved) {
      index.findings.push({ file: loc.file, line: loc.line, message: `unresolved citation target: ${citedPath}` });
      continue;
    }
    const targetLines = index.lines.get(resolved) as string[];
    if (citedLineNumber < 1 || citedLineNumber > targetLines.length) {
      index.findings.push({
        file: loc.file,
        line: loc.line,
        message: `citation ${citedPath}:${citedLineNumber} is out of range (1..${targetLines.length})`,
      });
      continue;
    }
    const citedLine = targetLines[citedLineNumber - 1];
    if (citedLine.trim() === "") {
      index.findings.push({
        file: loc.file,
        line: loc.line,
        message: `citation ${citedPath}:${citedLineNumber} is blank`,
      });
    } else if (isTableSeparator(citedLine)) {
      index.findings.push({
        file: loc.file,
        line: loc.line,
        message: `citation ${citedPath}:${citedLineNumber} is a table separator`,
      });
    }
  }
}

/**
 * GC09 citation-integrity check (C4): validates relative Markdown links,
 * GitHub-style heading anchors, and inline `path:line` citations resolve to
 * existing files, valid anchors, and non-blank / non-table-separator lines.
 */
export function checkMarkdownCitations(files: ReadonlyMap<string, string>): TraceabilityCheckResult {
  const linesMap = new Map<string, string[]>();
  const anchorsMap = new Map<string, Set<string>>();
  for (const [path, content] of files) {
    const split = content.split(/\r?\n/u);
    linesMap.set(path, split);
    if (path.endsWith(".md")) anchorsMap.set(path, extractHeadingAnchors(split));
  }
  const index: CitationIndex = {
    files,
    keys: [...files.keys()],
    anchors: anchorsMap,
    lines: linesMap,
    findings: [],
  };

  for (const sourcePath of index.keys) {
    if (!sourcePath.endsWith(".md")) continue;
    const lines = linesMap.get(sourcePath) as string[];
    let fence: FenceState;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      fence = nextFence(line, fence);
      if (fence) continue;
      const loc: SourceLocation = { file: sourcePath, line: i + 1 };
      const outsideCode = line.replace(/`[^`]*`/gu, "");
      for (const linkMatch of outsideCode.matchAll(MARKDOWN_LINK)) {
        checkRelativeLink(loc, linkMatch[1], index);
      }
      checkInlineCitations(loc, line, index);
    }
  }

  return { ok: index.findings.length === 0, findings: index.findings };
}
