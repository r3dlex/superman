import { latestApproverReview, type PullComment, type Review } from "../forge.ts";
import { type BodySection, bodySections } from "../prBody.ts";

type AgentChoicesInput = {
  reviewer: string;
  approvers: readonly string[];
  agent: string;
  head: string;
  description: string | null | undefined;
  reviews: Review[];
  comments: PullComment[];
};

export type AgentChoicesOutcome =
  | { status: "pass" }
  | { status: "fail"; reasons: string[] }
  | { status: "n/a"; reason: string; otherApprovers: string[] };

type ChoiceRecord = PullComment & { label?: string };

const TITLE = "Agent's choices for review";
const LABELS = ["accepted", "not accepted", "standing acceptance"];
const LIST_HEADING = /^#+ agent.s choices for review/iu;

function comparedLine(line: string): string {
  return line
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^(?:> ?)+/u, "")
    .replace(/^(?:[-*+]|\d+[.)]) /u, "");
}

function comparedLines(written: string[]): string[] {
  return written.map(comparedLine).filter((line) => line !== "");
}

function firstLineSays(body: string, words: string): boolean {
  return body.trimStart().split("\n")[0].toLowerCase().includes(words);
}

function looksLikeRecord(body: string): boolean {
  return firstLineSays(body, "choice record") || body.split("\n").some((line) => LIST_HEADING.test(comparedLine(line)));
}

function choiceRecords(comments: PullComment[], agent: string): ChoiceRecord[] {
  return comments
    .filter((comment) => comment.user?.login === agent && looksLikeRecord(comment.body))
    .map((comment) => ({
      ...comment,
      label: LABELS.find((label) => comment.body.startsWith(`**Choice record: ${label}.**`)),
    }))
    .sort((left, right) => Date.parse(left.created_at) - Date.parse(right.created_at) || left.id - right.id);
}

function mayRecordDialog({ label, body }: ChoiceRecord): boolean {
  return label === undefined ? !firstLineSays(body, "standing acceptance") : label !== "standing acceptance";
}

function headApproval(reviews: Review[], login: string, head: string): Review | undefined {
  const latest = latestApproverReview(reviews, [login]);
  return latest?.state === "APPROVED" && latest.commit_id === head ? latest : undefined;
}

function countReason(where: string, sections: BodySection[]): string {
  return `condition 9: ${where} has the section "## ${TITLE}" ${sections.length} times, not once`;
}

function comparisonReasons(listed: string[], text: string, where: string): string[] {
  const sections = bodySections(text, TITLE);
  if (sections.length !== 1) return [countReason(where, sections)];
  const [{ written, followed }] = sections;
  if (followed) return [`condition 9: ${where} has another section after "## ${TITLE}"`];
  const found = comparedLines(written);
  const differing = [...listed, ...found].findIndex((_, index) => listed[index] !== found[index]);
  if (differing === -1) return [];
  return [
    `condition 9: ${where} differs from the description at line ${differing + 1} of the section, empty lines not counted`,
  ];
}

function recordReasons(listed: string[], record: ChoiceRecord, records: ChoiceRecord[]): string[] {
  const { id, label, body } = record;
  if (label === undefined) {
    return [`condition 9: comment ${id} looks like a choice record, but starts with none of the three labels`];
  }
  if (record.created_at !== record.updated_at) return [`condition 9: record ${id} was edited`];
  if (label === "not accepted") return [`condition 9: record ${id} says that the list was not accepted`];
  const dialog = label === "standing acceptance" ? records.find(mayRecordDialog) : undefined;
  if (dialog) {
    return [
      `condition 9: record ${id} is a standing acceptance, but comment ${dialog.id} is or may be the record of a dialog`,
    ];
  }
  return comparisonReasons(listed, body, `record ${id}`);
}

export function evaluateAgentChoices(input: AgentChoicesInput): AgentChoicesOutcome {
  const { reviewer, approvers, agent, head, description, reviews, comments } = input;
  const approval = headApproval(reviews, reviewer, head);
  const otherApprovers = approvers.filter((login) => login !== reviewer && headApproval(reviews, login, head));
  if (approval === undefined) {
    return { status: "n/a", reason: `${reviewer}'s latest review does not approve the head ${head}`, otherApprovers };
  }
  const sections = bodySections(description ?? "", TITLE);
  if (sections.length !== 1) return { status: "fail", reasons: [countReason("the description", sections)] };
  const [{ visible, written }] = sections;
  if (comparedLines(visible).length === 0) {
    return { status: "fail", reasons: [`condition 9: the section "## ${TITLE}" of the description is empty`] };
  }
  const listed = comparedLines(written);
  const reasons = comparisonReasons(listed, approval.body ?? "", `approval ${approval.id}`);
  const records = choiceRecords(comments, agent);
  const record = records.at(-1);
  if (record) reasons.push(...recordReasons(listed, record, records));
  else if (listed.join("\n") !== "none" && otherApprovers.length === 0) {
    reasons.push(
      `condition 9: no comment of ${agent} looks like a choice record, and no other approver has approved the head`,
    );
  }
  return reasons.length > 0 ? { status: "fail", reasons } : { status: "pass" };
}
