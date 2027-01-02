/**
 * What is uncommitted in one checkout, and committing chosen files from it.
 *
 * Committing follows T3 Code's GitVcsDriverCore (MIT, see THIRD_PARTY.md): the app keeps the
 * choice of files, and `git commit --only` makes the commit. There is no staging to keep in step
 * with an agent or a terminal, and Git does its own locking, signing and checks.
 */
import type { WorktreeChange, WorktreeChangeKind, WorktreeDiffView } from "@agentrail/contracts";
import type { CommandOutcome } from "./exec.ts";
import type { DaemonResult } from "./pty-manager.ts";

export type Git = (
  cwd: string,
  args: readonly string[],
  options?: { stdin?: string },
) => Promise<CommandOutcome>;

/** exec.ts stops capturing after this many characters. */
const CAPTURE_LIMIT = 16 * 1024 * 1024;
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

function problem(what: string, outcome: CommandOutcome) {
  const detail = outcome.timedOut ? "timed out" : outcome.stderr.trim() || outcome.stdout.trim();
  return fail(`${what}: ${detail.slice(0, 1_000) || `exit ${outcome.code}`}`);
}

const KINDS: Record<string, WorktreeChangeKind> = {
  A: "added",
  D: "deleted",
  T: "type_changed",
};
const kindOf = (letter: string | undefined): WorktreeChangeKind | undefined =>
  letter === undefined || letter === "." ? undefined : (KINDS[letter] ?? "modified");

/** Reads `git status --porcelain=v2 --branch --no-renames -z`. */
export function parseChanges(output: string): {
  branch: string | null;
  headSha: string | null;
  files: WorktreeChange[];
} {
  let branch: string | null = null;
  let headSha: string | null = null;
  const files = new Map<string, WorktreeChange>();
  for (const record of output.split("\0")) {
    const head = /^# branch\.head (.+)$/s.exec(record)?.[1];
    const oid = /^# branch\.oid ([0-9a-f]+)$/.exec(record)?.[1];
    if (head) branch = head === "(detached)" ? null : head;
    else if (oid) headSha = oid;
    else if (record.startsWith("? ")) {
      // A file deleted in the index and made again has two records, and is still one file
      const path = record.slice(2);
      files.set(path, { ...files.get(path), path, unstaged: "added" });
    } else if (record.startsWith("u ")) {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const path = /^u(?: \S+){9} (.+)$/s.exec(record)?.[1];
      if (path) files.set(path, { path, conflicted: true });
    } else if (record.startsWith("1 ")) {
      // 1 XY sub mH mI mW hH hI path
      const match = /^1 (.)(.)(?: \S+){6} (.+)$/s.exec(record);
      if (!match?.[3]) continue;
      const staged = kindOf(match[1]);
      const unstaged = kindOf(match[2]);
      files.set(match[3], {
        path: match[3],
        ...(staged ? { staged } : {}),
        ...(unstaged ? { unstaged } : {}),
      });
    }
  }
  return { branch, headSha, files: [...files.values()] };
}

export function createWorktreeChanges(git: Git) {
  async function read(path: string): Promise<DaemonResult<ReturnType<typeof parseChanges>>> {
    const status = await git(path, [
      "--no-optional-locks",
      "status",
      "--porcelain=v2",
      "--branch",
      "-z",
      "--no-renames",
      "--untracked-files=all",
      "--ignore-submodules=dirty",
    ]);
    if (!status.ok) return problem("could not read the changes", status);
    // A list that was cut off would leave out files without saying so
    if (status.stdout.length >= CAPTURE_LIMIT)
      return fail(
        "there are too many changed files to list. Is a build folder missing from .gitignore?",
      );
    return { ok: true, value: parseChanges(status.stdout) };
  }

  /** One file from the last commit to the folder: what committing it would record. */
  async function fileDiff(path: string, file: string): Promise<DaemonResult<WorktreeDiffView>> {
    const head = await git(path, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    const look = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];
    const known = await git(path, ["--literal-pathspecs", "ls-files", "-z", "--", file]);
    const inHead = head.ok && (await git(path, ["cat-file", "-e", `HEAD:${file}`])).ok;
    const isNew = !inHead && !known.stdout.split("\0").includes(file);
    const outcome = isNew
      ? // A file Git doesn't track has no diff of its own. Exit code 1 means there are differences.
        await git(path, ["diff", "--no-index", ...look, "--", "/dev/null", `./${file}`])
      : await git(path, [
          "--no-optional-locks",
          "diff",
          ...look,
          "--submodule=short",
          "--ignore-submodules=dirty",
          ...(head.ok ? ["HEAD"] : ["--cached"]),
          "--",
          `:(top,literal)${file}`,
        ]);
    if (!outcome.ok && !(isNew && outcome.code === 1))
      return problem("could not read the file's changes", outcome);
    return {
      ok: true,
      value: {
        path,
        staged: false,
        headSha: head.ok ? head.stdout.trim() : null,
        unifiedDiff: outcome.stdout,
        truncated: outcome.stdout.length >= CAPTURE_LIMIT,
      },
    };
  }

  /** Makes files that Git doesn't know yet known to it, which `git commit --only` needs. */
  async function commitFiles(
    path: string,
    input: { message: string; signoff: boolean; files: readonly string[]; branch?: string },
    allowHooks: boolean,
    commit: (args: string[], stdin: string) => Promise<CommandOutcome>,
  ): Promise<DaemonResult<null>> {
    const now = await read(path);
    if (!now.ok) return now;
    const { branch, files } = now.value;
    if (input.branch !== undefined && branch !== input.branch)
      return fail(`${input.branch} is no longer checked out here. Nothing was committed`);
    if (files.some((f) => f.conflicted)) return fail("resolve the conflicts first");
    const changed = new Map(files.map((f) => [f.path, f]));
    const gone = input.files.find((file) => !changed.has(file));
    if (gone) return fail(`${gone} has no changes any more. Look again`);
    const list = (names: readonly string[]) =>
      names.map((name) => `:(top,literal)${name}\0`).join("");
    const fromStdin = ["--pathspec-from-file=-", "--pathspec-file-nul"];
    const added = input.files.filter((file) => {
      const change = changed.get(file);
      return change?.unstaged === "added" && !change.staged;
    });
    if (added.length > 0) {
      const named = await git(path, ["add", "--intent-to-add", ...fromStdin], {
        stdin: list(added),
      });
      if (!named.ok) return problem("could not add the new files", named);
    }
    // The message goes in as an argument, since the files take standard input
    const made = await commit(
      [
        ...(allowHooks ? [] : ["--no-verify"]),
        ...(input.signoff ? ["-s"] : []),
        "-m",
        input.message,
        "--only",
        ...fromStdin,
      ],
      list(input.files),
    );
    if (made.ok) return { ok: true, value: null };
    // Leave the new files as they were: in the folder, and unknown to Git
    if (added.length > 0)
      await git(path, ["rm", "--cached", "--quiet", "--force", ...fromStdin], {
        stdin: list(added),
      });
    return problem("could not commit", made);
  }

  return { read, fileDiff, commitFiles };
}
