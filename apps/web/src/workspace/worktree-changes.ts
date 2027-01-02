/**
 * A worktree's uncommitted changes as data: which files, what is staged, and what keeps each step
 * from happening. Pure; ChangesPane.tsx shows it and the workspace daemon does the work.
 */
import type { WorktreeGitStatusView } from "@agentrail/contracts";

export type ChangeKind = "added" | "deleted" | "renamed" | "modified" | "conflicted";
/** One file's part of one diff. `diff` starts at its first hunk; empty for a mode or a binary. */
type Part = { kind: ChangeKind; from?: string; diff: string; added: number; removed: number };
export type ChangedFile = {
  path: string;
  /** The name it had, for a rename. Staging one name without the other would split it. */
  from?: string;
  kind: ChangeKind;
  staged?: Part;
  unstaged?: Part;
};

const ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/** A name Git put in quotes, with its C escapes undone. Octal escapes are UTF-8 bytes. */
function unquote(text: string): string {
  if (!text.startsWith('"')) return text;
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  const body = text.slice(1, text.endsWith('"') ? -1 : undefined);
  for (const [token] of body.matchAll(/\\[0-7]{3}|\\.|[^\\]+/gs)) {
    if (!token.startsWith("\\")) bytes.push(...encoder.encode(token));
    else if (token.length === 4) bytes.push(Number.parseInt(token.slice(1), 8));
    else bytes.push(ESCAPES[token[1] as string] ?? (token.codePointAt(1) as number));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** `a/name` or `"a/name"`; a tab after it ends a name with spaces. */
const named = (text: string) => unquote(text.replace(/\t$/, "")).replace(/^[ab]\//, "");

/** The name in `diff --git a/x b/x`, which is the same on both sides when nothing else says it. */
function sameName(rest: string): string {
  if (rest.startsWith('"')) return named(/^"(?:\\.|[^"\\])*"/.exec(rest)?.[0] ?? rest);
  return rest.slice(2, (rest.length - 1) / 2);
}

function readFile(chunk: string): [string, Part] | undefined {
  const at = chunk.search(/^@@/m);
  const head = (at === -1 ? chunk : chunk.slice(0, at)).split("\n");
  const diff = at === -1 ? "" : chunk.slice(at);
  const after = (prefix: string) =>
    head.find((line) => line.startsWith(prefix))?.slice(prefix.length);
  const first = head[0] ?? "";
  const combined = /^diff --(?:cc|combined) (.+)$/.exec(first)?.[1];
  if (combined) return [unquote(combined), { kind: "conflicted", diff, added: 0, removed: 0 }];
  const from = after("rename from ");
  const to = after("rename to ") ?? after("copy to ");
  const old = after("--- ");
  const next = after("+++ ");
  const path = to
    ? unquote(to)
    : next && next !== "/dev/null"
      ? named(next)
      : old && old !== "/dev/null"
        ? named(old)
        : sameName(first.slice("diff --git ".length));
  if (!path) return;
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  const kind: ChangeKind = from
    ? "renamed"
    : after("new file mode") !== undefined
      ? "added"
      : after("deleted file mode") !== undefined
        ? "deleted"
        : "modified";
  return [path, { kind, ...(from ? { from: unquote(from) } : {}), diff, added, removed }];
}

/** Every line of a file's own text starts with a space, `+`, `-` or `\`, so this is a header. */
function filesIn(diff: string): [string, Part][] {
  const files: [string, Part][] = [];
  for (const chunk of diff.split(/^(?=diff --(?:git|cc|combined) )/m)) {
    const file = chunk.startsWith("diff --") && readFile(chunk);
    if (file) files.push(file);
  }
  return files;
}

/** The files of both diffs by name. One can be staged and have been changed again since. */
export function changedFiles(staged: string, unstaged: string): ChangedFile[] {
  const files = new Map<string, ChangedFile>();
  for (const [side, diff] of [
    ["staged", staged],
    ["unstaged", unstaged],
  ] as const)
    for (const [path, part] of filesIn(diff)) {
      const known = files.get(path);
      // Git also lists a conflicted file as unmerged; the conflict is what matters
      const kind =
        part.kind === "conflicted" || !known
          ? part.kind
          : known.kind === "deleted" && part.kind === "added"
            ? "modified"
            : known.kind;
      const from = known?.from ?? part.from;
      files.set(path, { ...known, path, kind, ...(from ? { from } : {}), [side]: part });
    }
  return [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export const pathsOf = (file: ChangedFile): string[] =>
  file.from && file.from !== file.path ? [file.from, file.path] : [file.path];

// ---- what may happen next ---------------------------------------------------------------

/** The daemon refuses these too; saying so first saves a failed attempt. */
const SHARED = /^(?:main|master)$/i;
const onBranch = (status: WorktreeGitStatusView) =>
  status.branch !== "" && status.branch !== "(detached)";

/**
 * Whether the remote has this branch. One made from origin/main often tracks origin/main, and then
 * `ahead` and `behind` count from there and say nothing about what was pushed.
 */
export const published = (status: WorktreeGitStatusView): boolean =>
  status.upstream?.endsWith(`/${status.branch}`) ?? false;

export function commitLock(
  status: WorktreeGitStatusView,
  files: readonly ChangedFile[],
  message: string,
): string | undefined {
  if (!onBranch(status)) return "This folder isn't on a branch.";
  if (status.conflicted > 0) return "Resolve the conflicts first.";
  if (!files.some((f) => f.staged)) return "Choose the files to commit.";
  if (!message.trim()) return "Write a commit message.";
  return undefined;
}

export function pushLock(status: WorktreeGitStatusView): string | undefined {
  if (!onBranch(status)) return "This folder isn't on a branch.";
  if (SHARED.test(status.branch))
    return `${status.branch} isn't pushed from here. Create a worktree to work on a branch.`;
  if (!published(status)) return undefined;
  if (status.behind > 0)
    return "The remote branch has commits this one doesn't. Pull them in first.";
  if (status.ahead === 0) return "Everything is pushed.";
  return undefined;
}

export function prLock(status: WorktreeGitStatusView): string | undefined {
  if (!onBranch(status) || SHARED.test(status.branch)) return pushLock(status);
  if (!published(status) || status.ahead > 0) return "Push the branch first.";
  return undefined;
}

/** "fix/login-redirect" reads as "Fix login redirect" until someone writes a better title. */
export function titleFor(branch: string, lastMessage: string): string {
  const said = lastMessage.split("\n")[0]?.trim();
  if (said) return said;
  const words = branch.replace(/[/_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
