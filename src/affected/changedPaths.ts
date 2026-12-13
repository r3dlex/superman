/**
 * Changed-path helpers shared by the change model and every affected provider: each changed file becomes its
 * old and new repository paths, tagged so a selection reason can say how the path changed (spec §5.7).
 */
import { expandChangedPaths, type PathTouch } from "./forceFull.ts";
import type { RepoContext } from "./types.ts";

export { expandChangedPaths, type PathTouch };

/** The reason suffix for a touch: none for a plain change, otherwise `, deleted`, `, renamed-from` or `, renamed-to`. */
export function tagSuffix(tag: PathTouch["tag"]): string {
  return tag === "changed" ? "" : `, ${tag}`;
}

/** Every path a provider may own: the base and candidate files plus each touched path. */
export function repositoryFiles(repo: RepoContext, touches: readonly PathTouch[]): string[] {
  return [...new Set([...repo.baseFiles, ...repo.candidateFiles, ...touches.map((t) => t.path)])];
}
