/**
 * What is uncommitted in one checkout, and committing chosen files from it.
 *
 * Committing follows T3 Code's GitVcsDriverCore (MIT, see THIRD_PARTY.md): the app keeps the
 * choice of files, and `git commit --only` makes the commit. Like T3 Code / VS Code, this is a
 * local developer Git GUI — concurrent external edits or staging in the same worktree during a
 * commit follow standard Git semantics (governed cryptographic approval belongs to factory runs).
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

/** Fingerprint of one path's working-tree state so stale reviews are refused before committing. */
export function fingerprintFile(worktreePath: string, relPath: string): string {
  const full = join(worktreePath, relPath);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(full);
  } catch {
    return "deleted";
  }
  if (stat.isSymbolicLink()) {
    return createHash("sha256").update("symlink:").update(readlinkSync(full)).digest("hex");
  }
  if (stat.isDirectory()) return "dir";
  const hash = createHash("sha256");
  hash.update(`file:${(stat.mode & 0o111) !== 0 ? "x" : "f"}:`);
  hash.update(readFileSync(full));
  return hash.digest("hex");
}

type ParsedChanges = {
  branch: string | null;
  headSha: string | null;
  files: WorktreeChange[];
  untracked: ReadonlySet<string>;
  intentToAdd: ReadonlySet<string>;
};

/** Reads `git status --porcelain=v2 --branch --no-renames -z`. */
function parseDetailed(output: string): ParsedChanges {
  let branch: string | null = null;
  let headSha: string | null = null;
  const files = new Map<string, WorktreeChange>();
  const untracked = new Set<string>();
  const intentToAdd = new Set<string>();
  for (const record of output.split("\0")) {
    const head = /^# branch\.head (.+)$/s.exec(record)?.[1];
    const oid = /^# branch\.oid ([0-9a-f]+)$/.exec(record)?.[1];
    if (head) branch = head === "(detached)" ? null : head;
    else if (oid) headSha = oid;
    else if (record.startsWith("? ")) {
      // A file deleted in the index and made again has two records, and is still one file
      const path = record.slice(2);
      untracked.add(path);
      files.set(path, { ...files.get(path), path, unstaged: "added" });
    } else if (record.startsWith("u ")) {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const path = /^u(?: \S+){9} (.+)$/s.exec(record)?.[1];
      if (path) files.set(path, { path, conflicted: true });
    } else if (record.startsWith("1 ")) {
      // 1 XY sub mH mI mW hH hI path
      const match = /^1 (.)(.) (\S+) \S+ \S+ \S+ \S+ (\S+) (.+)$/s.exec(record);
      if (!match?.[5]) continue;
      const staged = kindOf(match[1]);
      const unstaged = kindOf(match[2]);
      const sub = match[3];
      const indexOid = match[4];
      const path = match[5];
      if (match[1] === "." && match[2] === "A" && /^0+$/.test(indexOid ?? "")) {
        intentToAdd.add(path);
      }
      files.set(path, {
        path,
        ...(staged ? { staged } : {}),
        ...(unstaged ? { unstaged } : {}),
        ...(sub?.startsWith("S") ? { submodule: true } : {}),
      });
    }
  }
  return { branch, headSha, files: [...files.values()], untracked, intentToAdd };
}

export function parseChanges(output: string): {
  branch: string | null;
  headSha: string | null;
  files: WorktreeChange[];
} {
  const { branch, headSha, files } = parseDetailed(output);
  return { branch, headSha, files };
}

function existsInWorktree(worktreePath: string, file: string): boolean {
  try {
    lstatSync(join(worktreePath, file));
    return true;
  } catch {
    return false;
  }
}

export function createWorktreeChanges(git: Git) {
  async function readDetailed(path: string): Promise<DaemonResult<ParsedChanges>> {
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
    return { ok: true, value: parseDetailed(status.stdout) };
  }

  async function read(path: string): Promise<DaemonResult<ReturnType<typeof parseChanges>>> {
    const detailed = await readDetailed(path);
    if (!detailed.ok) return detailed;
    const files = detailed.value.files.map((file) =>
      file.conflicted || file.submodule
        ? file
        : { ...file, digest: fingerprintFile(path, file.path) },
    );
    return {
      ok: true,
      value: { branch: detailed.value.branch, headSha: detailed.value.headSha, files },
    };
  }

  /** One file from the last commit to the folder: what committing it would record. */
  async function fileDiff(path: string, file: string): Promise<DaemonResult<WorktreeDiffView>> {
    const head = await git(path, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    const look = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];
    const inHead = head.ok && (await git(path, ["cat-file", "-e", `HEAD:${file}`])).ok;
    const inWt = existsInWorktree(path, file);

    if (!inHead) {
      if (!inWt) {
        return {
          ok: true,
          value: {
            path,
            staged: false,
            headSha: head.ok ? head.stdout.trim() : null,
            unifiedDiff: "",
            truncated: false,
          },
        };
      }
      // Unborn branch or new file: compare /dev/null directly to the working tree file.
      const outcome = await git(path, [
        "diff",
        "--no-index",
        ...look,
        "--",
        "/dev/null",
        `./${file}`,
      ]);
      if (!outcome.ok && outcome.code !== 1)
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

    const known = await git(path, ["--literal-pathspecs", "ls-files", "-z", "--", file]);
    const inIndex = known.stdout.split("\0").includes(file);
    if (!inIndex && inWt) {
      // Staged deletion with a recreated file in the working tree: diff HEAD blob vs working file.
      const blob = await git(path, ["cat-file", "blob", `HEAD:${file}`]);
      if (!blob.ok) return problem("could not read the committed file", blob);
      const scratch = mkdtempSync(join(tmpdir(), "sf-diff-"));
      try {
        const before = join(scratch, "before");
        writeFileSync(before, blob.stdout);
        const target = join(path, file);
        const outcome = await git(path, ["diff", "--no-index", ...look, "--", before, target]);
        if (!outcome.ok && outcome.code !== 1)
          return problem("could not read the file's changes", outcome);
        const unifiedDiff = outcome.stdout
          .replace(/^diff --git [^\n]+/m, `diff --git a/${file} b/${file}`)
          .replace(/^--- [^\n]+/m, `--- a/${file}`)
          .replace(/^\+\+\+ [^\n]+/m, `+++ b/${file}`);
        return {
          ok: true,
          value: {
            path,
            staged: false,
            headSha: head.stdout.trim(),
            unifiedDiff,
            truncated: outcome.stdout.length >= CAPTURE_LIMIT,
          },
        };
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }

    const outcome = await git(path, [
      "--no-optional-locks",
      "diff",
      ...look,
      "--submodule=short",
      "--ignore-submodules=dirty",
      "HEAD",
      "--",
      `:(top,literal)${file}`,
    ]);
    if (!outcome.ok) return problem("could not read the file's changes", outcome);
    return {
      ok: true,
      value: {
        path,
        staged: false,
        headSha: head.stdout.trim(),
        unifiedDiff: outcome.stdout,
        truncated: outcome.stdout.length >= CAPTURE_LIMIT,
      },
    };
  }

  /** Makes files that Git doesn't know yet known to it, which `git commit --only` needs. */
  async function commitFiles(
    path: string,
    input: {
      message: string;
      signoff: boolean;
      files: readonly string[];
      branch?: string;
      digests?: Readonly<Record<string, string>>;
    },
    allowHooks: boolean,
    commit: (args: string[], stdin: string) => Promise<CommandOutcome>,
  ): Promise<DaemonResult<null>> {
    const now = await readDetailed(path);
    if (!now.ok) return now;
    const { branch, files, untracked } = now.value;
    if (input.branch !== undefined && branch !== input.branch)
      return fail(`${input.branch} is no longer checked out here. Nothing was committed`);
    if (files.some((f) => f.conflicted)) return fail("resolve the conflicts first");
    const changed = new Map(files.map((f) => [f.path, f]));
    const gone = input.files.find((file) => !changed.has(file));
    if (gone) return fail(`${gone} has no changes any more. Look again`);
    const sub = input.files.find((file) => changed.get(file)?.submodule);
    if (sub) return fail(`${sub} is a Git submodule. Commit it in a terminal`);
    if (input.digests) {
      for (const file of input.files) {
        const expected = Object.hasOwn(input.digests, file) ? input.digests[file] : undefined;
        if (!expected || fingerprintFile(path, file) !== expected) {
          return fail(`${file} changed since you reviewed it. Look again`);
        }
      }
    }
    const list = (names: readonly string[]) =>
      names.map((name) => `:(top,literal)${name}\0`).join("");
    const fromStdin = ["--pathspec-from-file=-", "--pathspec-file-nul"];
    // Only genuinely untracked files need intent-to-add; never touch pre-existing `git add -N` entries.
    const added = input.files.filter((file) => {
      const change = changed.get(file);
      return untracked.has(file) && !change?.staged;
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
    // Undo intent-to-add only for files we added that are still empty intent-to-add entries.
    let cleanupNote = "";
    if (added.length > 0) {
      const after = await readDetailed(path);
      if (!after.ok) {
        cleanupNote = " (could not verify temporary index cleanup)";
      } else {
        const toUndo = added.filter((file) => after.value.intentToAdd.has(file));
        if (toUndo.length > 0) {
          const undone = await git(path, ["rm", "--cached", "--quiet", "--force", ...fromStdin], {
            stdin: list(toUndo),
          });
          if (!undone.ok) cleanupNote = " (could not undo temporary index entries)";
        }
      }
    }
    const err = problem("could not commit", made);
    return cleanupNote ? fail(`${err.error}${cleanupNote}`) : err;
  }

  return { read, fileDiff, commitFiles };
}
