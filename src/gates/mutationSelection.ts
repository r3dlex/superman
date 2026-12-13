import type { MutantLocation } from "./mutationScope.ts";

export const CHANGED_LINE_SELECTION_RULE = "changed-line (D15)";

export type ChangedLineRange = { start: number; end: number };

export type MutationFileSelection = {
  path: string;
  mode: "changed-lines" | "whole-file";
  ranges: ChangedLineRange[];
  selectors: string[];
};

export type MutationSelection = {
  rule: typeof CHANGED_LINE_SELECTION_RULE;
  files: MutationFileSelection[];
  selectedMutants: number;
  unselectedMutants?: number;
};

export function addedLineRanges(added: Iterable<number>): ChangedLineRange[] {
  const lines = [...new Set(added)].sort((left, right) => left - right);
  const ranges: ChangedLineRange[] = [];
  for (const line of lines) {
    const last = ranges.at(-1);
    if (last && line === last.end + 1) last.end = line;
    else ranges.push({ start: line, end: line });
  }
  return ranges;
}

export function changedLineSelector(path: string, range: ChangedLineRange): string {
  return `${path}:${range.start}-${range.end}`;
}

export function mutantWithinSelection(location: MutantLocation, ranges: readonly ChangedLineRange[]): boolean {
  return ranges.some((range) => range.start <= location.start.line && location.end.line <= range.end);
}
