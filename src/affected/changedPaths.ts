import { expandChangedPaths, type PathTouch } from "./forceFull.ts";
import type { RepoContext } from "./types.ts";

export { expandChangedPaths, type PathTouch };

export function tagSuffix(tag: PathTouch["tag"]): string {
  return tag === "changed" ? "" : `, ${tag}`;
}

export function repositoryFiles(repo: RepoContext, touches: readonly PathTouch[]): string[] {
  return [...new Set([...repo.baseFiles, ...repo.candidateFiles, ...touches.map((t) => t.path)])];
}
