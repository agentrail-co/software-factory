/**
 * What is uncommitted in one checkout, and committing exactly what somebody reviewed.
 *
 * File names and states come from Git's NUL-delimited records, never from the text of a diff, which
 * a file's own content can imitate. Everything in a view is read through one copy of the index, so
 * an agent staging files at the same moment can't make its parts disagree, and the copy means that
 * looking never takes the index lock from that agent.
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  WorktreeChange,
  WorktreeChangeKind,
  WorktreeChangesView,
  WorktreeCommitRequest,
  WorktreeDiffView,
} from "@agentrail/contracts";
import type { CommandOutcome } from "./exec.ts";
import type { DaemonResult } from "./pty-manager.ts";

export type Git = (
  cwd: string,
  args: readonly string[],
  options?: { stdin?: string; indexFile?: string },
) => Promise<CommandOutcome>;

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
const done = { ok: true, value: null } as const;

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
  const files: WorktreeChange[] = [];
  const deletions = new Map<string, WorktreeChange>();
  for (const record of output.split("\0")) {
    const head = /^# branch\.head (.+)$/s.exec(record)?.[1];
    const oid = /^# branch\.oid ([0-9a-f]+)$/.exec(record)?.[1];
    if (head) branch = head === "(detached)" ? null : head;
    else if (oid) headSha = oid;
    else if (record.startsWith("? ")) {
      // A file deleted in the index and made again has two records, and is still one file
      const path = record.slice(2);
      const deleted = deletions.get(path);
      if (deleted) deleted.unstaged = "added";
      else files.push({ path, unstaged: "added" });
    } else if (record.startsWith("u ")) {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const path = /^u(?: \S+){9} (.+)$/s.exec(record)?.[1];
      if (path) files.push({ path, conflicted: true });
    } else if (record.startsWith("1 ")) {
      // 1 XY sub mH mI mW hH hI path
      const match = /^1 (.)(.)(?: \S+){6} (.+)$/s.exec(record);
      if (!match?.[3]) continue;
      const staged = kindOf(match[1]);
      const unstaged = kindOf(match[2]);
      const file: WorktreeChange = {
        path: match[3],
        ...(staged ? { staged } : {}),
        ...(unstaged ? { unstaged } : {}),
      };
      files.push(file);
      if (staged === "deleted") deletions.set(file.path, file);
    }
  }
  return { branch, headSha, files };
}

export function createWorktreeChanges(git: Git) {
  /** Runs `work` with a private copy of the index, or none when the checkout has none yet. */
  async function withIndex<T>(
    path: string,
    work: (indexFile: string) => Promise<DaemonResult<T>>,
  ): Promise<DaemonResult<T>> {
    const found = await git(path, ["rev-parse", "--git-path", "index"]);
    if (!found.ok) return problem("could not find the index", found);
    const source = resolve(path, found.stdout.replace(/\n$/, ""));
    const dir = mkdtempSync(join(tmpdir(), "sf-index-"));
    const copy = join(dir, "index");
    try {
      if (existsSync(source)) {
        copyFileSync(source, copy);
        // Git re-reads a file only when it is as new as the index. A copy made later would look
        // newer than an edit from the same moment, and hide it. Earlier is the safe direction.
        const at = new Date(Math.floor(statSync(source).mtimeMs) - 1);
        utimesSync(copy, at, at);
      }
      return await work(copy);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The merge, rebase or the like that Git is in the middle of here. */
  async function operation(path: string): Promise<string | null> {
    const names = {
      MERGE_HEAD: "merge",
      CHERRY_PICK_HEAD: "cherry-pick",
      REVERT_HEAD: "revert",
      "rebase-merge": "rebase",
      "rebase-apply": "rebase",
    };
    const files = Object.keys(names);
    const found = await git(path, ["rev-parse", ...files.flatMap((f) => ["--git-path", f])]);
    const paths = found.stdout.split("\n");
    const at = files.findIndex((_, i) => paths[i] && existsSync(resolve(path, paths[i])));
    return Object.values(names)[at] ?? null;
  }

  async function read(path: string): Promise<DaemonResult<Omit<WorktreeChangesView, "publish">>> {
    return withIndex(path, async (indexFile) => {
      const status = await git(
        path,
        [
          "--no-optional-locks",
          "status",
          "--porcelain=v2",
          "--branch",
          "-z",
          // A rename would be one row for two files that are staged one by one
          "--no-renames",
          "--untracked-files=all",
          "--ignore-submodules=dirty",
        ],
        { indexFile },
      );
      if (!status.ok) return problem("could not read the changes", status);
      const view = parseChanges(status.stdout);
      // Names what a commit would contain. Git has no tree for an index with conflicts.
      const tree = view.files.some((f) => f.conflicted)
        ? undefined
        : await git(path, ["write-tree"], { indexFile });
      if (tree && !tree.ok) return problem("could not read what is staged", tree);
      return {
        ok: true,
        value: {
          path,
          ...view,
          tree: tree?.stdout.trim() ?? null,
          operation: await operation(path),
        },
      };
    });
  }

  /** One file's diff. Its text is for reading only: nothing is decided from it. */
  async function fileDiff(
    path: string,
    file: string,
    staged: boolean,
  ): Promise<DaemonResult<WorktreeDiffView>> {
    const head = await git(path, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    const look = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];
    const tracked = staged
      ? undefined
      : await git(path, ["--literal-pathspecs", "ls-files", "-z", "--", file]);
    const isNew = tracked?.ok && !tracked.stdout.split("\0").includes(file);
    const outcome = isNew
      ? // A file Git doesn't track has no diff of its own. Exit code 1 means there are differences.
        await git(path, ["diff", "--no-index", ...look, "--", "/dev/null", `./${file}`])
      : await git(path, [
          "--no-optional-locks",
          "diff",
          ...look,
          "--submodule=short",
          "--ignore-submodules=dirty",
          ...(staged ? ["--cached"] : []),
          "--",
          `:(top,literal)${file}`,
          // The name of a file that became a folder would match everything in it too
          `:(top,literal,exclude)${file}/`,
        ]);
    if (!outcome.ok && !(isNew && outcome.code === 1))
      return problem("could not read the file's changes", outcome);
    return {
      ok: true,
      value: {
        path,
        staged,
        headSha: head.ok ? head.stdout.trim() : null,
        unifiedDiff: outcome.stdout,
        // exec.ts stops capturing after this many characters
        truncated: outcome.stdout.length >= 16 * 1024 * 1024,
      },
    };
  }

  /** Stages exactly these files. `git add` would take a folder's whole content for its name. */
  async function stage(path: string, files: readonly string[]): Promise<DaemonResult<null>> {
    const unmerged = await git(path, ["ls-files", "--unmerged", "-z"]);
    if (!unmerged.ok) return problem("could not stage", unmerged);
    const conflicts = new Set(unmerged.stdout.split("\0").map((r) => r.split("\t")[1]));
    // Staging is how Git is told that a conflict is resolved, whatever the file still says
    const conflict = files.find((file) => conflicts.has(file));
    if (conflict)
      return fail(`could not stage: ${conflict} is in conflict. Resolve it in a terminal first`);
    const outcome = await git(
      path,
      ["update-index", "--add", "--remove", "--replace", "-z", "--stdin"],
      { stdin: files.map((file) => `${file}\0`).join("") },
    );
    return outcome.ok ? done : problem("could not stage", outcome);
  }

  /** Puts exactly these files back in the index as the last commit has them. */
  async function unstage(path: string, files: readonly string[]): Promise<DaemonResult<null>> {
    const raw = await git(path, [
      "diff",
      "--cached",
      "--raw",
      "-z",
      "--no-renames",
      "--no-abbrev",
      "--ignore-submodules=none",
    ]);
    if (!raw.ok) return problem("could not unstage", raw);
    const wanted = new Set(files);
    const removed: string[] = [];
    const restored: string[] = [];
    const fields = raw.stdout.split("\0");
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [mode, , sha, , letter] = (fields[i] as string).slice(1).split(" ");
      const file = fields[i + 1] as string;
      if (!wanted.has(file) || letter === "U") continue;
      (letter === "A" ? removed : restored).push(
        `${letter === "A" ? "0" : mode} ${sha}\t${file}\0`,
      );
    }
    if (removed.length + restored.length === 0) return done;
    const outcome = await git(
      path,
      ["update-index", "--add", "--replace", "-z", "--index-info"],
      // A new file can stand where a folder was: it goes before the folder's files come back
      { stdin: [...removed, ...restored].join("") },
    );
    return outcome.ok ? done : problem("could not unstage", outcome);
  }

  /**
   * Commits the tree that was reviewed onto the commit it was reviewed on, or nothing. The branch
   * moves only if it is still where it was, and whatever is staged meanwhile stays staged. Git
   * hooks don't run: one could change what was reviewed.
   */
  async function commitReviewed(
    path: string,
    { message, signoff, expect }: WorktreeCommitRequest & { expect: object },
  ): Promise<DaemonResult<{ commit: string }>> {
    const now = await read(path);
    if (!now.ok) return now;
    const { branch, headSha, tree } = now.value;
    if (now.value.operation)
      return fail(`could not commit: finish the ${now.value.operation} in a terminal first`);
    if (!branch || !tree) return fail("could not commit: resolve the conflicts first");
    if (branch !== expect.branch || headSha !== expect.headSha || tree !== expect.tree)
      return fail("something changed since you looked. Check the files, then commit again");
    if (headSha) {
      const before = await git(path, ["rev-parse", "--verify", `${headSha}^{tree}`]);
      if (before.stdout.trim() === tree) return fail("nothing is staged");
    }
    let text = `${message.trim()}\n`;
    if (signoff) {
      const who = await git(path, ["var", "GIT_COMMITTER_IDENT"]);
      const ident = /^(.+>) \d+ [+-]\d+$/.exec(who.stdout.trim())?.[1];
      if (!who.ok || !ident) return problem("could not commit", who);
      const signed = await git(
        path,
        [
          "interpret-trailers",
          "--if-exists",
          "addIfDifferent",
          "--trailer",
          `Signed-off-by: ${ident}`,
        ],
        { stdin: text },
      );
      if (!signed.ok) return problem("could not sign off", signed);
      text = signed.stdout;
    }
    const sign = await git(path, ["config", "--type=bool", "--get", "commit.gpgSign"]);
    const made = await git(
      path,
      [
        "commit-tree",
        tree,
        ...(headSha ? ["-p", headSha] : []),
        ...(sign.stdout.trim() === "true" ? ["-S"] : []),
        "-F",
        "-",
      ],
      { stdin: text },
    );
    if (!made.ok) return problem("could not commit", made);
    const commit = made.stdout.trim();
    const moved = await git(path, [
      "update-ref",
      "-m",
      `commit: ${text.split("\n")[0]}`,
      `refs/heads/${branch}`,
      commit,
      headSha ?? "0".repeat(commit.length),
    ]);
    if (!moved.ok)
      return fail("the branch moved while this was being committed. Nothing was committed");
    return { ok: true, value: { commit } };
  }

  return { read, fileDiff, stage, unstage, commitReviewed };
}
