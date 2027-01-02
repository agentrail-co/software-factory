/**
 * What keeps each step from a worktree's changes to a pull request from happening. Pure;
 * ChangesPane.tsx shows it, and the workspace daemon checks all of it again.
 */
import {
  isRepositoryRelativePath,
  type WorktreeChange,
  type WorktreeChangesView,
} from "@agentrail/contracts";

/** A repository inside this one. Git lists it by its folder and can't take it as files. */
export const isNested = (file: WorktreeChange): boolean => file.path.endsWith("/");
/** Names the daemon takes in a request. It refuses a whole request for one it doesn't. */
const isPlainName = (path: string) =>
  isRepositoryRelativePath(path) && !path.startsWith(":") && !/[\r\n]/.test(path);
/** Ticking a conflicted file would tell Git it is resolved, whatever it still says. */
export const canStage = (file: WorktreeChange): boolean =>
  !file.conflicted && !isNested(file) && isPlainName(file.path);

export function commitLock(view: WorktreeChangesView, message: string): string | undefined {
  if (view.operation) return `Finish the ${view.operation} in a terminal first.`;
  if (!view.branch) return "This folder isn't on a branch.";
  if (view.files.some((f) => f.conflicted)) return "Resolve the conflicts in a terminal first.";
  if (!view.tree || !view.files.some((f) => f.staged)) return "Choose the files to commit.";
  if (!message.trim()) return "Write a commit message.";
  return undefined;
}

const SHARED = /^(?:main|master)$/i;

export function pushLock({ branch, headSha, publish }: WorktreeChangesView): string | undefined {
  if (!branch) return "This folder isn't on a branch.";
  if (SHARED.test(branch))
    return `${branch} isn't pushed from here. Create a worktree to work on a branch.`;
  if (!headSha) return "Commit something first.";
  if (!publish) return "This repository has no remote to push this branch to.";
  if (!publish.pushedSha) return undefined;
  if (publish.behind > 0)
    return `The branch on ${publish.remote} has commits this one doesn't. Pull them in first.`;
  if (publish.ahead === 0) return "Everything is pushed.";
  return undefined;
}

export function prLock(view: WorktreeChangesView): string | undefined {
  const { branch, headSha, publish } = view;
  if (!branch || SHARED.test(branch) || !publish) return pushLock(view);
  return publish.pushedSha === headSha ? undefined : "Push the branch first.";
}

/** "fix/login-redirect" reads as "Fix login redirect" until someone writes a better title. */
export function titleFor(branch: string, lastMessage: string): string {
  const said = lastMessage.split("\n")[0]?.trim();
  if (said) return said;
  const words = branch.replace(/[/_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * One file's diff without its headers, every part of it: a file that became a link has two. In a
 * hunk each line starts with a mark, so only a header can start with "diff". Lines end with a
 * newline alone, since a file's own text can hold a bare carriage return.
 */
export function hunksOf(diff: string): string {
  const kept: string[] = [];
  let inside = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff ")) inside = false;
    else if (line.startsWith("@@")) inside = true;
    if (inside) kept.push(line);
  }
  return kept.join("\n");
}
