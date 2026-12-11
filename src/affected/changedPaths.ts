/**
 * Changed-path expansion shared by the change model and every affected provider: each changed file becomes its
 * old and new repository paths, tagged so a selection reason can say how the path changed (spec §5.7).
 */
import { normalizeRepoPath } from "./forceFull.ts";
import type { ChangedFile, RepoContext } from "./types.ts";

export type PathTouch = { path: string; tag: "changed" | "deleted" | "renamed-from" | "renamed-to" };

/** Expands each changed file into both old and new paths so base + candidate ownership merge cleanly. */
export function expandChangedPaths(changed: readonly ChangedFile[]): PathTouch[] {
  const touches: PathTouch[] = [];
  for (const entry of changed) {
    if (entry.oldPath) {
      touches.push({ path: normalizeRepoPath(entry.oldPath), tag: "renamed-from" });
      touches.push({ path: normalizeRepoPath(entry.path), tag: "renamed-to" });
    } else {
      touches.push({ path: normalizeRepoPath(entry.path), tag: entry.status === "D" ? "deleted" : "changed" });
    }
  }
  return touches;
}

/** The reason suffix for a touch: none for a plain change, otherwise `, deleted`, `, renamed-from` or `, renamed-to`. */
export function tagSuffix(tag: PathTouch["tag"]): string {
  return tag === "changed" ? "" : `, ${tag}`;
}

/** Every path a provider may own: the base and candidate files plus each touched path. */
export function repositoryFiles(repo: RepoContext, touches: readonly PathTouch[]): string[] {
  return [...new Set([...repo.baseFiles, ...repo.candidateFiles, ...touches.map((t) => t.path)])];
}
