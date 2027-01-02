/**
 * Starting a task the way T3 Code does: one message, and its branch, worktree and permissions are
 * set up from it. The permission names and descriptions and the branch naming are adapted from T3
 * Code (MIT, see THIRD_PARTY.md): runtimeModeConfig.ts and packages/shared/src/git.ts at 7c850d1a.
 */
import {
  type DaemonPtySessionView,
  isPermissionMode,
  type PermissionMode,
} from "@agentrail/contracts";
import type { RepoView } from "./desktop.ts";
import { createSession, createWorktree, listWorktrees, type WorkspaceHost } from "./host.ts";

export const PERMISSIONS: Record<PermissionMode, { label: string; note: string }> = {
  supervised: { label: "Supervised", note: "Ask before commands and file changes." },
  auto_accept_edits: {
    label: "Auto-accept edits",
    note: "Auto-approve edits, ask before other actions.",
  },
  auto: { label: "Auto", note: "Approve routine actions, ask about risky ones." },
  full_access: { label: "Full access", note: "Allow commands and edits without prompts." },
};
export const AGENTS = { "claude-code": "Claude Code", codex: "Codex" } as const;
export type Agent = keyof typeof AGENTS;
export const PLACES = { worktree: "New worktree", checkout: "Current checkout" } as const;
/** What stays from one task to the next. */
export type TaskSetup = {
  agent: Agent;
  permission: PermissionMode;
  place: keyof typeof PLACES;
  repo?: string;
};

const STORE = "agentrail.task";
export function readSetup(text: string | null): TaskSetup {
  let raw: Partial<TaskSetup> = {};
  try {
    raw = (JSON.parse(text ?? "{}") ?? {}) as Partial<TaskSetup>;
  } catch {
    // Someone else's text: start from the defaults
  }
  return {
    agent: raw.agent === "codex" ? "codex" : "claude-code",
    permission: isPermissionMode(raw.permission) ? raw.permission : "auto",
    place: raw.place === "checkout" ? "checkout" : "worktree",
    ...(typeof raw.repo === "string" ? { repo: raw.repo } : {}),
  };
}
export function loadSetup(): TaskSetup {
  try {
    return readSetup(localStorage.getItem(STORE));
  } catch {
    return readSetup(null);
  }
}
export function saveSetup(setup: TaskSetup): void {
  try {
    localStorage.setItem(STORE, JSON.stringify(setup));
  } catch {
    // Remembering is a convenience
  }
}

/** The first line of the task, short enough for a tab. */
export function titleOf(prompt: string): string {
  const line = prompt.trim().split("\n")[0]?.trim() ?? "";
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
}

/** A branch named after the task, cut after a whole word; "task" when no letters survive. */
export function branchFor(prompt: string): string {
  const name = titleOf(prompt)
    .normalize("NFKD")
    .toLowerCase()
    .replace(/['"`’]|\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const short =
    name.length <= 40
      ? name
      : name
          .slice(0, 41)
          .replace(/-[^-]*$/, "")
          .slice(0, 40);
  return `agent/${short || "task"}`;
}

/** `base`, or the first of `base-2`, `base-3`… that nothing has. */
export function freeBranch(base: string, taken: ReadonlySet<string>): string {
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
  return name;
}

type Started =
  | { ok: true; value: DaemonPtySessionView }
  | { ok: false; error: string; worktreePath?: string };

const MAX_BRANCH_ATTEMPTS = 1000;
const isBranchCollision = (error: string) =>
  /\bbranch\b.*\balready exists\b|already has a worktree|is already (?:used by worktree|checked out at)/i.test(
    error,
  );

/** Makes the worktree, then starts the agent in it with the task. */
export async function startTask(
  host: WorkspaceHost,
  repo: RepoView,
  setup: TaskSetup,
  prompt: string,
  reuseWorktree?: string,
): Promise<Started> {
  // Asked once for each repository, by the desktop app itself (ADR-0030)
  if (!repo.directLocal) {
    const allowed = await host.repos.allowDirectLocal(repo.root);
    if (!allowed.ok) return allowed;
  }
  const title = titleOf(prompt);
  let worktreePath = reuseWorktree ?? repo.root;
  let createdWorktree: string | undefined = reuseWorktree;
  if (setup.place === "worktree" && !reuseWorktree) {
    const known = await listWorktrees(host, repo.root);
    if (!known.ok) return known;
    const taken = new Set(known.value.flatMap((w) => w.branch ?? []));
    let created = false;
    for (let attempt = 0; attempt < MAX_BRANCH_ATTEMPTS; attempt++) {
      const branch = freeBranch(branchFor(prompt), taken);
      const made = await createWorktree(host, { repoRoot: repo.root, branch, taskTitle: title });
      if (made.ok) {
        worktreePath = made.value.path;
        createdWorktree = made.value.path;
        created = true;
        break;
      }
      // A branch without a worktree isn't in the list above
      if (!isBranchCollision(made.error)) return made;
      taken.add(branch);
    }
    if (!created) return { ok: false, error: "Could not find a free branch name for this task." };
  }
  const session = await createSession(host, {
    profile: setup.agent,
    permissionMode: setup.permission,
    prompt: prompt.trim(),
    repoRoot: repo.root,
    worktreePath,
    mode: "local_byos",
    title,
  });
  if (!session.ok && createdWorktree) {
    return { ...session, worktreePath: createdWorktree };
  }
  return session;
}
