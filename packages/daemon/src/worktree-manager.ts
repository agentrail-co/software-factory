/**
 * Git worktrees for parallel work: create one per task with the caches and local files it needs,
 * read and change its Git state, and remove it without losing anything.
 *
 * Commands from `.factory/worktree.yaml` are code from the repository. They run only when the
 * caller passes `allowHooks`, and the file is read from the main checkout's HEAD commit, so the
 * branch being worked on can't change them (ADR-0030, condition 5).
 */
import {
  appendFileSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  isBoundedText,
  isGitSha,
  isRepositoryRelativePath,
  parseWorktreeCreateRequest,
  type ResourcesResponse,
  type WorktreeChangesView,
  type WorktreeCommitRequest,
  type WorktreeDiffView,
  type WorktreeDraftPrRequest,
  type WorktreeDraftPrResult,
  type WorktreeGitStatusView,
  type WorktreeHookConfig,
  type WorktreePrView,
  type WorktreePushRequest,
  type WorktreePushResult,
  type WorktreeResourceView,
} from "@agentrail/contracts";
import {
  materializeSharedCaches,
  parseWorktreePorcelain,
  type SharedCacheEntryResult,
  scanWorktreesAndDisk,
} from "@agentrail/sandbox/shared-caches";
import { type CommandOutcome, runCommand } from "./exec.ts";
import type { DaemonResult } from "./pty-manager.ts";
import { createWorktreeChanges } from "./worktree-changes.ts";
import { hooksDigest, parseWorktreeConfig, WORKTREE_CONFIG_PATH } from "./worktree-config.ts";

const GIT_TIMEOUT_MS = 60_000;
const FETCH_TIMEOUT_MS = 30_000;
const HOOK_OUTPUT_CHARS = 16 * 1024;

export type WorktreeManagerOptions = {
  /** Where new worktrees go, each as `<worktreeBaseDir>/<slug>`. */
  worktreeBaseDir: string;
  /** Longest one hook command may run. Default 10 minutes. */
  hookTimeoutMs?: number;
  /** Replace the forge process in tests. Git operations always use the granted checkout. */
  runGh?: typeof runCommand;
};

export type HookConsent = {
  /**
   * Run the hooks in `.factory/worktree.yaml`, and let the repository's own Git hooks run.
   * Default false.
   */
  allowHooks?: boolean;
  /** The digest the person agreed to. If the commands have changed since, nothing runs. */
  hooksDigest?: string;
};

export type HookResult = {
  command: string;
  ok: boolean;
  exitCode?: number;
  timedOut: boolean;
  /** The end of what the command printed. */
  output: string;
};

export type WorktreeView = WorktreeResourceView & {
  /** Has uncommitted or untracked files. Absent when Git can't tell. */
  dirty?: boolean;
};

export type CreatedWorktree = {
  path: string;
  branch: string;
  head: string;
  caches: SharedCacheEntryResult[];
  envCopied: string[];
  hooks: HookResult[];
  /** Commands that did not run because `allowHooks` was off, for the person to review. */
  hooksSkipped?: { digest: string; postCreate: string[] };
  /** What went wrong without making the worktree unusable. */
  warnings: string[];
};

export interface WorktreeManager {
  readConfig(repoRoot: string): Promise<DaemonResult<WorktreeHookConfig>>;
  listWorktrees(
    repoRoot: string,
  ): Promise<DaemonResult<Omit<ResourcesResponse, "worktrees"> & { worktrees: WorktreeView[] }>>;
  /** The worktree at `path` if it belongs to this repository, by its real path. */
  findWorktree(
    repoRoot: string,
    path: string,
  ): Promise<{ path: string; main: boolean; branch?: string } | undefined>;
  createWorktree(
    /** A `WorktreeCreateRequest`, validated here. */
    request: unknown,
    options?: HookConsent & { /** Update from `origin` first. Default true. */ fetch?: boolean },
  ): Promise<DaemonResult<CreatedWorktree>>;
  getGitStatus(path: string): Promise<DaemonResult<WorktreeGitStatusView>>;
  /** All tracked changes, or one file's, which may also be a file Git doesn't track yet. */
  diff(path: string, staged: boolean, file?: string): Promise<DaemonResult<WorktreeDiffView>>;
  getChanges(path: string): Promise<DaemonResult<WorktreeChangesView>>;
  push(input: WorktreePushRequest): Promise<DaemonResult<WorktreePushResult>>;
  /** Opens a draft, or answers with the branch's open pull request when it already has one. */
  draftPr(input: WorktreeDraftPrRequest): Promise<DaemonResult<WorktreeDraftPrResult>>;
  /** Asks the forge, so call it when someone looks, not on every poll. */
  findPr(path: string): Promise<DaemonResult<WorktreePrView>>;
  stageFiles(path: string, files: readonly string[]): Promise<DaemonResult<null>>;
  unstageFiles(path: string, files: readonly string[]): Promise<DaemonResult<null>>;
  /** Commits what is staged, everything with `all`, or only the given `files`. */
  commitWorktree(
    path: string,
    input: Omit<WorktreeCommitRequest, "path"> & Pick<HookConsent, "allowHooks">,
  ): Promise<DaemonResult<{ commit: string }>>;
  /** Refuses the main checkout, and work that would be lost unless `force` is true. */
  removeWorktree(
    path: string,
    options?: HookConsent & { force?: boolean },
  ): Promise<DaemonResult<{ hooks: HookResult[] }>>;
}

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** The caller's environment without the `GIT_*` variables that would point Git elsewhere. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|PREFIX|OBJECT_DIRECTORY)$/.test(key)) {
      env[key] = value;
    }
  }
  return { ...env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
}

function git(
  cwd: string,
  args: readonly string[],
  options: { allowHooks?: boolean; timeoutMs?: number; stdin?: string } = {},
): Promise<CommandOutcome> {
  // A repository can point core.hooksPath at files in its own tree.
  const hooks = options.allowHooks ? [] : ["-c", "core.hooksPath=/dev/null"];
  return runCommand(
    ["git", "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", ...hooks, ...args],
    {
      cwd,
      env: gitEnv(),
      timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    },
  );
}

/** Whether a worktree has uncommitted or untracked changes without inspecting submodule worktrees. */
async function isWorktreeDirtySafe(path: string): Promise<boolean> {
  const outcome = await git(path, [
    "--no-optional-locks",
    "--git-dir=.git",
    "status",
    "--porcelain",
    "--untracked-files=normal",
    "--ignore-submodules=dirty",
  ]);
  if (!outcome.ok) throw new Error(problem("could not read the status", outcome).error);
  return outcome.stdout.trim() !== "";
}

function problem(what: string, outcome: CommandOutcome): { ok: false; error: string } {
  const detail = outcome.timedOut ? "timed out" : outcome.stderr.trim() || outcome.stdout.trim();
  return fail(`${what}: ${detail.slice(0, 1_000) || `exit ${outcome.code}`}`);
}

/**
 * Why a push was refused, in words that name what to do. What Git printed stays here: it can hold
 * the remote's address, and an address can hold a password.
 */
function pushProblem(outcome: CommandOutcome, remote: string): { ok: false; error: string } {
  const said = outcome.stderr;
  const why = outcome.timedOut
    ? "it took too long"
    : /non-fast-forward|fetch first|stale info/i.test(said)
      ? "the remote branch has commits this one doesn't. Pull them in first"
      : /protected branch|GH006|GH013|hook declined/i.test(said)
        ? "the remote's rules refused it"
        : /Authentication failed|could not read (?:Username|Password)|terminal prompts disabled|Permission denied|403/i.test(
              said,
            )
          ? `Git isn't signed in to ${remote}, or this account can't push there`
          : /Could not resolve host|unable to access|Connection (?:refused|timed out|closed)/i.test(
                said,
              )
            ? `${remote} can't be reached`
            : "Git refused it. Push from a terminal to see why";
  return fail(`could not push the branch: ${why}`);
}

/** The same for `gh`. */
function ghProblem(what: string, outcome: CommandOutcome): { ok: false; error: string } {
  const said = outcome.stderr;
  const why = outcome.timedOut
    ? "GitHub took too long to answer"
    : outcome.code === undefined && /ENOENT/.test(said)
      ? "the GitHub CLI (gh) isn't installed, or isn't on your PATH"
      : // gh says this one with advice to run `gh auth login`, so it is read first
        /none of the git remotes|no git remotes/i.test(said)
        ? "this repository has no GitHub remote"
        : /gh auth login|not logged in|HTTP 401/i.test(said)
          ? "the GitHub CLI isn't signed in. Run `gh auth login`"
          : /No commits between/i.test(said)
            ? "this branch has no commits of its own yet"
            : "GitHub refused it. Try `gh pr create` in a terminal to see why";
  return fail(`${what}: ${why}`);
}

function realPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && rel !== path;
}

export function worktreeSlug(text: string): string {
  const slug = text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 60)
    .replace(/^-+|-+$/g, "");
  return slug || "worktree";
}

/** Reads `git status --porcelain=v2 --branch`. */
export function parseGitStatus(output: string): WorktreeGitStatusView {
  const view: WorktreeGitStatusView = {
    branch: "",
    ahead: 0,
    behind: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
  };
  for (const line of output.split("\n")) {
    if (line.startsWith("# branch.head ")) view.branch = line.slice("# branch.head ".length);
    else if (line.startsWith("# branch.ab ")) {
      const counts = /\+(\d+) -(\d+)/.exec(line);
      view.ahead = Number(counts?.[1] ?? 0);
      view.behind = Number(counts?.[2] ?? 0);
    } else if (line.startsWith("1 ") || line.startsWith("2 ")) {
      if (line[2] !== ".") view.staged++;
      if (line[3] !== ".") view.unstaged++;
    } else if (line.startsWith("u ")) view.conflicted++;
    else if (line.startsWith("? ")) view.untracked++;
  }
  return view;
}

export function createWorktreeManager(options: WorktreeManagerOptions): WorktreeManager {
  const baseDir = resolve(options.worktreeBaseDir);
  const hookTimeoutMs = options.hookTimeoutMs ?? 10 * 60_000;

  async function readConfig(repoRoot: string): Promise<DaemonResult<WorktreeHookConfig>> {
    const listed = await git(repoRoot, ["ls-tree", "HEAD", "--", WORKTREE_CONFIG_PATH]);
    // No such file, or no commit yet.
    if (!listed.ok || !listed.stdout.trim()) return { ok: true, value: {} };
    const shown = await git(repoRoot, ["cat-file", "blob", `HEAD:${WORKTREE_CONFIG_PATH}`]);
    if (!shown.ok) return problem(`could not read ${WORKTREE_CONFIG_PATH}`, shown);
    return parseWorktreeConfig(shown.stdout);
  }

  /** Runs commands in order and stops at the first that fails. */
  async function runHooks(
    commands: readonly string[],
    path: string,
    repoRoot: string,
  ): Promise<HookResult[]> {
    const results: HookResult[] = [];
    for (const command of commands) {
      const outcome = await runCommand(["/bin/sh", "-c", command], {
        cwd: path,
        env: { ...gitEnv(), FACTORY_WORKTREE_PATH: path, FACTORY_REPO_ROOT: repoRoot },
        timeoutMs: hookTimeoutMs,
      });
      results.push({
        command,
        ok: outcome.ok,
        ...(outcome.code === undefined ? {} : { exitCode: outcome.code }),
        timedOut: outcome.timedOut,
        output: (outcome.stdout + outcome.stderr).slice(-HOOK_OUTPUT_CHARS),
      });
      if (!outcome.ok) break;
    }
    return results;
  }

  function checkConsent(consent: HookConsent, config: WorktreeHookConfig) {
    if (!consent.allowHooks || consent.hooksDigest === undefined) return undefined;
    if (consent.hooksDigest === hooksDigest(config)) return undefined;
    return fail(`the commands in ${WORKTREE_CONFIG_PATH} have changed; review them again`);
  }

  /** Copies local files such as `.env`. Links must not lead the copy out of either tree. */
  function copyEnv(repoRoot: string, path: string, files: readonly string[]) {
    const copied: string[] = [];
    const warnings: string[] = [];
    for (const file of files) {
      const source = realPath(join(repoRoot, file));
      const target = join(path, file);
      let parent = dirname(target);
      while (!existsSync(parent)) parent = dirname(parent);
      const reason = !source
        ? "not found"
        : !isInside(repoRoot, source) || !isInside(path, realPath(parent) ?? "/")
          ? "leads outside the repository"
          : !statSync(source).isFile()
            ? "not a file"
            : existsSync(target)
              ? "already in the worktree"
              : undefined;
      if (reason || !source) {
        warnings.push(`envCopy ${file}: ${reason}`);
        continue;
      }
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target, constants.COPYFILE_EXCL);
      copied.push(file);
    }
    return { copied, warnings };
  }

  function freePath(slug: string): string | undefined {
    for (let i = 1; i <= 100; i++) {
      const path = join(baseDir, i === 1 ? slug : `${slug}-${i}`);
      if (!existsSync(path) || readdirSync(path).length === 0) return path;
    }
    return undefined;
  }

  async function worktreesOf(cwd: string) {
    const listed = await git(cwd, ["worktree", "list", "--porcelain"]);
    if (!listed.ok) return [];
    return parseWorktreePorcelain(listed.stdout).map((entry, index) => ({
      path: realPath(entry.path) ?? resolve(entry.path),
      main: index === 0,
      ...(entry.branch ? { branch: entry.branch } : {}),
    }));
  }

  function checkFiles(files: readonly string[]) {
    const valid = files.length > 0 && files.length <= 10_000;
    return valid && files.every(isRepositoryRelativePath)
      ? undefined
      : fail("files must be paths inside the worktree");
  }

  async function topicBranch(path: string) {
    const ref = await git(path, ["symbolic-ref", "--quiet", "HEAD"]);
    const branch = ref.stdout.trim().replace(/^refs\/heads\//, "");
    if (
      !ref.ok ||
      !ref.stdout.startsWith("refs/heads/") ||
      /^(main|master)$/i.test(branch) ||
      !parseWorktreeCreateRequest({ repoRoot: path, branch })
    )
      return;
    const head = await git(path, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
    if (head.ok) return { branch, headSha: head.stdout.trim() };
  }

  const changes = createWorktreeChanges(git);

  const gh = (cwd: string, args: readonly string[], stdin = "") =>
    (options.runGh ?? runCommand)(["gh", ...args], {
      cwd,
      env: { ...gitEnv(), GH_PROMPT_DISABLED: "1" },
      timeoutMs: GIT_TIMEOUT_MS,
      stdin,
    });

  /** The remote Git itself would push this branch to. Undefined when that isn't a named one. */
  async function pushRemote(path: string, branch: string): Promise<string | undefined> {
    const remotes = (await git(path, ["remote"])).stdout.split("\n").filter(Boolean);
    for (const key of [
      `branch.${branch}.pushRemote`,
      "remote.pushDefault",
      `branch.${branch}.remote`,
    ]) {
      const name = (await git(path, ["config", "--get", key])).stdout.trim();
      // A branch made from a local one tracks ".", this repository, which says nothing about pushing
      if (name === "." && key.endsWith(".remote")) continue;
      if (name) return remotes.includes(name) ? name : undefined;
    }
    return remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : undefined;
  }

  /**
   * Where the branch goes and what is there, always under its own name. What it tracks is another
   * question: a branch made from origin/main tracks that, and was never pushed.
   */
  async function publishTarget(
    path: string,
    branch: string,
    headSha: string,
  ): Promise<WorktreeChangesView["publish"]> {
    if (/^(main|master)$/i.test(branch)) return null;
    const remote = await pushRemote(path, branch);
    if (!remote) return null;
    const seen = await git(path, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/remotes/${remote}/${branch}^{commit}`,
    ]);
    if (!seen.ok) return { remote, pushedSha: null, ahead: 0, behind: 0 };
    const pushedSha = seen.stdout.trim();
    const counts = await git(path, [
      "rev-list",
      "--left-right",
      "--count",
      `${pushedSha}...${headSha}`,
    ]);
    const [behind = 0, ahead = 0] = counts.stdout.trim().split(/\s+/).map(Number);
    return { remote, pushedSha, ahead, behind };
  }

  /** Whose repository a remote is, read from its address. The address itself goes nowhere. */
  async function repoOf(path: string, remote: string) {
    const url = (await git(path, ["remote", "get-url", "--push", "--", remote])).stdout.trim();
    // git@host:owner/name or scheme://host/owner/name. A folder on this computer has no owner.
    const match =
      /^(?:[\w.+-]+:\/\/[^/]+\/|[^/@:]+@[^/:]+:\/?)([^/:@]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
    return match?.[1] && match[2] ? { owner: match[1], name: match[2] } : undefined;
  }

  const manager: WorktreeManager = {
    readConfig,

    async listWorktrees(repoRoot) {
      const root = realPath(repoRoot);
      if (!root || (await worktreesOf(root)).length === 0) return fail("not a Git repository");
      const config = await readConfig(root);
      const scan = await scanWorktreesAndDisk({
        repoRoot: root,
        sharedCaches: config.ok ? (config.value.sharedCaches ?? []) : [],
      });
      const worktrees = await Promise.all(
        scan.worktrees.map(async (worktree): Promise<WorktreeView> => {
          try {
            return { ...worktree, dirty: await isWorktreeDirtySafe(worktree.path) };
          } catch {
            return worktree;
          }
        }),
      );
      return { ok: true, value: { ...scan, worktrees } };
    },

    async findWorktree(repoRoot, path) {
      const real = realPath(path);
      if (!real) return;
      const entry = (await worktreesOf(repoRoot)).find((worktree) => worktree.path === real);
      if (!entry || real === realPath(repoRoot)) return entry;
      // A stale registration survives replacing a linked checkout with a different repo.
      // Confirm both still use the same Git metadata. Never search the candidate's parents.
      const args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
      const [granted, candidate] = await Promise.all([
        git(repoRoot, args),
        git(real, ["--git-dir=.git", ...args]),
      ]);
      const common = granted.ok && realPath(granted.stdout.trimEnd());
      return common && candidate.ok && common === realPath(candidate.stdout.trimEnd())
        ? entry
        : undefined;
    },

    async createWorktree(raw, consent = {}) {
      const request = parseWorktreeCreateRequest(raw);
      if (!request) return fail("invalid worktree request");
      const { branch } = request;
      const repoRoot = realPath(request.repoRoot);
      const top = repoRoot ? await git(repoRoot, ["rev-parse", "--show-toplevel"]) : undefined;
      if (!repoRoot || !top?.ok || realPath(top.stdout.trim()) !== repoRoot) {
        return fail("repoRoot is not the root of a Git checkout");
      }

      // Everything that can be refused is refused before anything is created.
      const config = await readConfig(repoRoot);
      if (!config.ok) return config;
      const changed = checkConsent(consent, config.value);
      if (changed) return changed;

      const warnings: string[] = [];
      if (consent.fetch !== false) {
        const remotes = await git(repoRoot, ["remote"]);
        if (remotes.stdout.split("\n").includes("origin")) {
          const fetched = await git(repoRoot, ["fetch", "--quiet", "origin"], {
            timeoutMs: FETCH_TIMEOUT_MS,
          });
          if (!fetched.ok) warnings.push(problem("could not fetch origin", fetched).error);
        }
      }

      const baseRef = request.baseRef ?? "HEAD";
      const base = await git(repoRoot, [
        "rev-parse",
        "--verify",
        "--quiet",
        "--end-of-options",
        `${baseRef}^{commit}`,
      ]);
      if (!base.ok) return fail(`no such base: ${baseRef}`);
      const head = base.stdout.trim();
      const ref = `refs/heads/${branch}`;
      if ((await git(repoRoot, ["show-ref", "--verify", "--quiet", ref])).ok) {
        return fail(`branch ${branch} already exists`);
      }
      const path = freePath(worktreeSlug(request.taskTitle ?? branch));
      if (!path) return fail("too many worktrees with this name");
      mkdirSync(baseDir, { recursive: true });

      const { allowHooks = false } = consent;
      const sparse = request.sparsePaths ?? [];
      const add = ["worktree", "add", "--quiet", "--no-track", "-b", branch];
      const added = await git(
        repoRoot,
        [...add, ...(sparse.length > 0 ? ["--no-checkout"] : []), path, head],
        { allowHooks, timeoutMs: 10 * GIT_TIMEOUT_MS },
      );
      if (!added.ok) return problem("could not create the worktree", added);
      const undo = async () => {
        await git(repoRoot, ["worktree", "remove", "--force", path]);
        await git(repoRoot, ["branch", "-D", "--", branch]);
      };

      if (sparse.length > 0) {
        // Anchored, with the characters a pattern would treat specially escaped.
        const patterns = sparse.map((item) => `/${item.replace(/[\\*?[\]]/g, "\\$&")}`);
        const steps = [
          ["sparse-checkout", "set", "--no-cone", ...patterns],
          ["checkout", "--quiet", branch, "--"],
        ];
        for (const step of steps) {
          const outcome = await git(path, step, { allowHooks });
          if (!outcome.ok) {
            await undo();
            return problem("could not limit the checkout", outcome);
          }
        }
      }

      const { sharedCaches = [], envCopy = [], postCreate = [] } = config.value;
      const result: CreatedWorktree = {
        path: realPath(path) ?? path,
        branch,
        head,
        caches: [],
        envCopied: [],
        hooks: [],
        warnings,
      };
      try {
        if (request.copyCaches !== false && sharedCaches.length > 0) {
          result.caches = await materializeSharedCaches({
            sourceRoot: repoRoot,
            targetRoot: result.path,
            caches: sharedCaches,
          });
          const linked = result.caches
            .filter((entry) => entry.strategyUsed === "symlink")
            .map((entry) => entry.path.replaceAll("\\", "/").replace(/^\/+/, ""));
          if (linked.length > 0) {
            const exclude = await git(result.path, ["rev-parse", "--git-path", "info/exclude"]);
            if (exclude.ok) {
              const excludePath = resolve(result.path, exclude.stdout.trim());
              mkdirSync(dirname(excludePath), { recursive: true });
              const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
              const lines = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
              const missing = linked.filter((p) => !lines.has(p) && !lines.has(`/${p}`));
              if (missing.length > 0) {
                const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
                appendFileSync(excludePath, `${prefix}${missing.map((p) => `/${p}`).join("\n")}\n`);
              }
            }
          }
        }
        const env = copyEnv(repoRoot, result.path, envCopy);
        result.envCopied = env.copied;
        warnings.push(...env.warnings);
      } catch (error) {
        await undo();
        return fail(`could not prepare the worktree: ${(error as Error).message}`);
      }

      const digest = hooksDigest(config.value);
      if (postCreate.length > 0 && !allowHooks && digest) {
        result.hooksSkipped = { digest, postCreate };
      } else if (allowHooks) {
        result.hooks = await runHooks(postCreate, result.path, repoRoot);
        const failed = result.hooks.find((hook) => !hook.ok);
        if (failed) warnings.push(`postCreate failed: ${failed.command}`);
      }
      return { ok: true, value: result };
    },

    async getGitStatus(path) {
      const outcome = await git(path, [
        "--no-optional-locks",
        "status",
        "--porcelain=v2",
        "--branch",
        "--untracked-files=all",
        "--ignore-submodules=dirty",
      ]);
      if (!outcome.ok) return problem("could not read the status", outcome);
      return { ok: true, value: parseGitStatus(outcome.stdout) };
    },

    async diff(path, staged, file) {
      if (file !== undefined) return changes.fileDiff(path, file);
      const head = await git(path, ["rev-parse", "--verify", "--quiet", "HEAD"]);
      const headSha = head.ok ? head.stdout.trim() : null;
      const result = await git(path, [
        "--no-optional-locks",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--ignore-submodules=dirty",
        ...(staged ? ["--cached", ...(headSha ? [headSha] : [])] : []),
        "--",
      ]);
      if (!result.ok) return problem("could not read diff", result);
      // exec.ts stops capturing after this many characters (including the last chunk).
      const captureLimit = 16 * 1024 * 1024;
      return {
        ok: true,
        value: {
          path,
          staged,
          headSha,
          unifiedDiff: result.stdout,
          truncated: result.stdout.length >= captureLimit,
        },
      };
    },

    async getChanges(path) {
      const read = await changes.read(path);
      if (!read.ok) return read;
      const { branch, headSha } = read.value;
      const publish = branch && headSha ? await publishTarget(path, branch, headSha) : null;
      return { ok: true, value: { path, ...read.value, publish } };
    },

    async push({ path, remote: asked, setUpstream = false, branch, headSha }) {
      const topic = await topicBranch(path);
      if (branch !== undefined && topic?.branch !== branch)
        return fail(`could not push: ${branch} is no longer checked out here`);
      if (!topic)
        return fail("could not push: main, master and a detached HEAD aren't pushed from here");
      if (headSha !== undefined && topic.headSha !== headSha)
        return fail("could not push: new commits were added since you reviewed this branch");
      const remote = asked ?? (await pushRemote(path, topic.branch));
      if (!remote)
        return fail("could not push: this repository has no remote to push this branch to");
      if (
        !/^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(remote) ||
        !(await git(path, ["remote", "get-url", "--push", "--", remote])).ok
      )
        return fail(`could not push: this repository has no remote named ${remote}`);
      const ref = `refs/heads/${topic.branch}`;
      const result = await git(path, [
        "-c",
        "push.followTags=false",
        "-c",
        `remote.${remote}.mirror=false`,
        "push",
        "--no-force",
        "--no-recurse-submodules",
        "--",
        remote,
        `${topic.headSha}:${ref}`,
      ]);
      if (!result.ok) return pushProblem(result, remote);
      if (setUpstream) {
        await git(path, ["config", `branch.${topic.branch}.remote`, remote]);
        await git(path, ["config", `branch.${topic.branch}.merge`, ref]);
      }
      // Narrow fetch refspecs don't update refs/remotes/<remote>/<branch> on push; keep it in sync.
      const updatedRef = await git(path, [
        "update-ref",
        `refs/remotes/${remote}/${topic.branch}`,
        topic.headSha,
      ]);
      if (!updatedRef.ok)
        return problem(
          `pushed ${topic.branch} to ${remote}, but could not update local tracking ref`,
          updatedRef,
        );
      const current = await topicBranch(path);
      if (current?.branch !== topic.branch || current.headSha !== topic.headSha)
        return fail("branch changed during push");
      return { ok: true, value: { path, remote, ...topic } };
    },

    async draftPr({ path, title, body = "", baseRef, branch, headSha, remote: expectedRemote }) {
      const topic = await topicBranch(path);
      if (branch !== undefined && topic?.branch !== branch)
        return fail(`could not open a pull request: ${branch} is no longer checked out here`);
      if (!topic)
        return fail("could not open a pull request: switch to a branch other than main first");
      if (headSha !== undefined && topic.headSha !== headSha)
        return fail(
          "could not open a pull request: new commits were added since you reviewed this branch",
        );
      const target = await publishTarget(path, topic.branch, topic.headSha);
      if (expectedRemote !== undefined && target?.remote !== expectedRemote)
        return fail("could not open a pull request: the publish remote changed");
      if (target?.pushedSha !== topic.headSha)
        return fail("push the current commit before opening a draft PR");
      // A bare branch name means the repository the pull request goes to. From a fork, the
      // branch is somewhere else, and has to be named with its owner.
      const base = await gh(path, ["repo", "view", "--json", "nameWithOwner"]);
      const into = base.ok && /"nameWithOwner":"([^"]+)"/.exec(base.stdout)?.[1];
      if (!into) return ghProblem("could not open a pull request", base);
      const from = await repoOf(path, target.remote);
      const fork = from && `${from.owner}/${from.name}`.toLowerCase() !== into.toLowerCase();
      const result = await gh(
        path,
        [
          "pr",
          "create",
          "--draft",
          "--head",
          fork ? `${from.owner}:${topic.branch}` : topic.branch,
          "--title",
          title,
          "--body-file",
          "-",
          ...(baseRef ? ["--base", baseRef] : []),
        ],
        body,
      );
      if (!result.ok && /already exists/i.test(result.stderr)) {
        const found = await manager.findPr(path);
        if (found.ok && found.value.pr) {
          const { number, url, headSha } = found.value.pr;
          return { ok: true, value: { path, number, url, headSha } };
        }
      }
      if (!result.ok) return ghProblem("could not open a pull request", result);
      const url = result.stdout.trim();
      const number = Number(
        /^https:\/\/[^\s/@]+\/[^\s/]+\/[^\s/]+\/pull\/([1-9]\d*)$/.exec(url)?.[1],
      );
      if (!Number.isSafeInteger(number)) return fail("could not confirm draft pull request");
      return { ok: true, value: { path, number, url, headSha: topic.headSha } };
    },

    async findPr(path) {
      const none = { ok: true, value: { path, pr: null } } as const;
      const topic = await topicBranch(path);
      const target = topic && (await publishTarget(path, topic.branch, topic.headSha));
      if (!topic || !target?.pushedSha) return none;
      const from = await repoOf(path, target.remote);
      const fields =
        "number,url,state,headRefName,headRefOid,headRepositoryOwner,headRepository,isCrossRepository";
      const result = await gh(path, [
        "pr",
        "list",
        "--head",
        topic.branch,
        "--state",
        "open",
        "--limit",
        "100",
        "--json",
        fields,
      ]);
      if (!result.ok) return ghProblem("could not look for a pull request", result);
      let rows: unknown;
      try {
        rows = JSON.parse(result.stdout);
      } catch {
        return fail("could not look for a pull request: gh answered with something unexpected");
      }
      const same = (a: unknown, b: string) =>
        typeof a === "string" && a.toLowerCase() === b.toLowerCase();
      for (const row of Array.isArray(rows) ? rows : []) {
        const { number, url, state, headRefOid: headSha } = row ?? {};
        // `--head` knows only the branch's name, and anybody's fork can have one like it
        const ours = from
          ? same(row?.headRepositoryOwner?.login, from.owner) &&
            same(row?.headRepository?.name, from.name)
          : row?.isCrossRepository === false;
        if (
          ours &&
          row.headRefName === topic.branch &&
          Number.isSafeInteger(number) &&
          typeof url === "string" &&
          url.startsWith("https://") &&
          typeof state === "string" &&
          isGitSha(headSha)
        )
          return { ok: true, value: { path, pr: { number, url, state, headSha } } };
      }
      return none;
    },

    async stageFiles(path, files) {
      const invalid = checkFiles(files);
      if (invalid) return invalid;
      const outcome = await git(path, ["--literal-pathspecs", "add", "--all", "--", ...files]);
      return outcome.ok ? { ok: true, value: null } : problem("could not stage", outcome);
    },

    async unstageFiles(path, files) {
      const invalid = checkFiles(files);
      if (invalid) return invalid;
      const outcome = await git(path, ["--literal-pathspecs", "reset", "--quiet", "--", ...files]);
      return outcome.ok ? { ok: true, value: null } : problem("could not unstage", outcome);
    },

    async commitWorktree(path, input) {
      const {
        message,
        all = false,
        signoff = false,
        allowHooks = false,
        files,
        branch,
        digests,
      } = input;
      if (!isBoundedText(message, 65_536)) return fail("the commit message is empty or too long");
      if (files) {
        const made = await changes.commitFiles(
          path,
          {
            message,
            signoff,
            files,
            ...(branch === undefined ? {} : { branch }),
            ...(digests === undefined ? {} : { digests }),
          },
          allowHooks,
          (args, stdin) => git(path, ["commit", "--quiet", ...args], { allowHooks, stdin }),
        );
        if (!made.ok) return made;
        const tip = await git(path, ["rev-parse", "HEAD"]);
        return tip.ok
          ? { ok: true, value: { commit: tip.stdout.trim() } }
          : problem("could not read the new commit", tip);
      }
      if (branch !== undefined) {
        const current = await git(path, ["symbolic-ref", "--short", "--quiet", "HEAD"]);
        const actual = current.ok ? current.stdout.trim() : null;
        if (actual !== branch)
          return fail(`${branch} is no longer checked out here. Nothing was committed`);
      }
      if (all) {
        const staged = await git(path, ["add", "--all"]);
        if (!staged.ok) return problem("could not stage", staged);
      }
      if ((await git(path, ["diff", "--cached", "--quiet"])).ok) return fail("nothing is staged");
      const committed = await git(
        path,
        ["commit", "--quiet", ...(signoff ? ["-s"] : []), "--file=-"],
        {
          allowHooks,
          stdin: message,
        },
      );
      if (!committed.ok) return problem("could not commit", committed);
      const head = await git(path, ["rev-parse", "HEAD"]);
      if (!head.ok) return problem("could not read the new commit", head);
      return { ok: true, value: { commit: head.stdout.trim() } };
    },

    async removeWorktree(path, { force = false, ...consent } = {}) {
      const real = realPath(path);
      const worktrees = real ? await worktreesOf(real) : [];
      const target = worktrees.find((worktree) => worktree.path === real);
      const main = worktrees[0];
      if (!target || !main) return fail("not a Git worktree");
      if (target.main) return fail("the main checkout can't be removed");

      if (!force) {
        try {
          if (await isWorktreeDirtySafe(target.path))
            return fail("worktree has uncommitted changes");
        } catch (error) {
          return fail(`could not check for uncommitted changes: ${(error as Error).message}`);
        }
        // Removing a worktree keeps its branch, but a detached HEAD's commits belong to none.
        const all = ["--branches", "--remotes", "--tags"];
        const only = await git(target.path, ["rev-list", "-n", "1", "HEAD", "--not", ...all]);
        if (!only.ok) return problem("could not check for unsaved commits", only);
        if (only.stdout.trim()) return fail("worktree has commits that are on no branch");
      }

      let hooks: HookResult[] = [];
      if (consent.allowHooks) {
        const config = await readConfig(main.path);
        if (!config.ok && !force) return config;
        if (config.ok) {
          const changed = checkConsent(consent, config.value);
          if (changed) return changed;
          hooks = await runHooks(config.value.preRemove ?? [], target.path, main.path);
          const failed = hooks.find((hook) => !hook.ok);
          if (failed && !force) return fail(`preRemove failed: ${failed.command}`);
        }
      }
      // Without --force Git checks again, which covers a file written since the check above.
      const flags = force ? ["--force"] : [];
      const removed = await git(main.path, ["worktree", "remove", ...flags, "--", target.path]);
      if (!removed.ok) return problem("could not remove the worktree", removed);
      return { ok: true, value: { hooks } };
    },
  };
  return manager;
}
