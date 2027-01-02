/** Repositories with their worktrees, sessions and active runs, and what can be done to each. */
import type { DaemonPtySessionView, DaemonSessionMode } from "@agentrail/contracts";
import { Fragment, useId, useState } from "react";
import { RunStateBadge } from "../components/bits.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog } from "../components/ui/dialog.tsx";
import { safeHref } from "../model/links.ts";
import type { RunSummary } from "../model/types.ts";
import type { LaunchProfile } from "./desktop.ts";
import {
  MODE_TEXT,
  type RepoGroup,
  STATUS_TEXT,
  sessionTrust,
  syncText,
  TRUST_TEXT,
  unreadLabel,
  type WorktreeRow,
} from "./model.ts";

type Outcome = { ok: true } | { ok: false; error: string };
const PROFILES: { id: LaunchProfile; label: string }[] = [
  { id: "shell", label: "Shell" },
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "opencode", label: "OpenCode" },
  { id: "gemini", label: "Gemini CLI" },
];

export type SidebarProps = {
  groups: readonly RepoGroup[];
  /** Absent in a plain browser: no worktrees, sessions or local repositories. */
  local?: {
    /** The modes a session can start with. Absent while nobody knows. */
    modes?: readonly DaemonSessionMode[] | undefined;
    onAddRepo: () => void;
    /** Asks the person, in the desktop app's own dialog. */
    onAllowFullAccess: (root: string) => Promise<Outcome>;
    /** Absent where there is no Git repository to read, as in the demo. */
    onOpenChanges?: (worktreePath: string) => void;
    onCreateWorktree: (input: {
      repoRoot: string;
      branch: string;
      baseRef?: string;
    }) => Promise<Outcome>;
    onRemoveWorktree: (path: string) => Promise<Outcome>;
    onLaunch: (input: {
      repoRoot: string;
      worktreePath: string;
      profile: LaunchProfile;
      title: string;
      mode: RepoGroup["launch"];
    }) => Promise<Outcome>;
    onOpenSession: (session: DaemonPtySessionView) => void;
  };
  onOpenRun: (run: RunSummary, view: "chat" | "diff") => void;
  /** The session or run on show. */
  selected?: string;
};

export function WorktreeSidebar({ groups, local, onOpenRun, selected }: SidebarProps) {
  const [adding, setAdding] = useState<RepoGroup>();
  return (
    <nav className="ws-side" aria-label="Worktrees and runs">
      <div className="ws-side__head">
        <h2>Worktrees</h2>
        {local && (
          <Button size="sm" variant="ghost" onClick={local.onAddRepo}>
            Add repository
          </Button>
        )}
      </div>
      {groups.length === 0 && (
        <p className="sf-muted ws-side__empty">
          {local
            ? "Add a repository to work in, or start a run."
            : "No runs are active. Worktrees and terminals on your computer need the desktop app."}
        </p>
      )}
      {groups.map((group) => (
        <section key={group.key} className="ws-repo" aria-label={group.name}>
          <header className="ws-repo__head">
            <h3 title={group.root ?? group.name}>{group.name}</h3>
            {local && group.root && (
              <Button size="sm" variant="ghost" onClick={() => setAdding(group)}>
                Create a worktree
              </Button>
            )}
          </header>
          <ul>
            {group.worktrees.map((row) => (
              <WorktreeItem
                key={row.worktree.path}
                row={row}
                group={group}
                local={local}
                onOpenRun={onOpenRun}
                selected={selected}
              />
            ))}
            {group.runs.map((run) => (
              <li key={run.id} className="ws-tree">
                <RunLine run={run} onOpenRun={onOpenRun} selected={selected} />
              </li>
            ))}
          </ul>
        </section>
      ))}
      {adding && local && (
        <NewWorktreeDialog
          group={adding}
          onClose={() => setAdding(undefined)}
          onCreate={local.onCreateWorktree}
        />
      )}
    </nav>
  );
}

/** What an agent may touch. Where it works is the worktree it is started in, a separate choice. */
const ACCESS = {
  sandbox: {
    label: "This folder only",
    note: "Can't read your other files or commit. It sees its own login and can use the internet.",
  },
  local_byos: {
    label: "Full access",
    note: "Runs as you, with all your files, logins and the internet.",
  },
} as const;

/** What the sessions here may touch, as recorded. */
function TrustBadge({ of }: { of: NonNullable<WorktreeRow["trust"]> }) {
  const { label, detail } = sessionTrust(of);
  return (
    <span className="ws-mode" data-mode={of.mode} data-trust={of.trustTier} title={detail}>
      {label}
    </span>
  );
}

function WorktreeItem({
  row,
  group,
  local,
  onOpenRun,
  selected,
}: {
  row: WorktreeRow;
  group: RepoGroup;
} & Pick<SidebarProps, "local" | "onOpenRun" | "selected">) {
  const [profile, setProfile] = useState<LaunchProfile>("shell");
  const [chosen, setChosen] = useState<RepoGroup["launch"]>();
  const access =
    chosen === "local_byos" && !group.directLocal ? "sandbox" : (chosen ?? group.launch);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const { worktree, status } = row;
  const sync = syncText(status);
  const act = async (work: Promise<Outcome> | undefined) => {
    if (!work) return;
    setBusy(true);
    const result = await work;
    setBusy(false);
    setProblem(result.ok ? "" : result.error);
  };
  const offered = local?.modes?.includes(access) ?? true;
  const choose = (next: RepoGroup["launch"]) => {
    setChosen(next);
    if (next === "sandbox" || group.directLocal || !local) return;
    void act(
      local.onAllowFullAccess(group.root as string).then((result) => {
        if (!result.ok) setChosen(undefined);
        return result;
      }),
    );
  };
  const pr = status?.pr;
  const href = pr && safeHref(pr.url);
  return (
    <li className="ws-tree" data-dirty={row.dirty || undefined}>
      <div className="ws-tree__line">
        <span className="ws-tree__name" title={worktree.path}>
          {row.name}
        </span>
        {row.dirty && (
          <span className="ws-dirty" role="img" aria-label="Uncommitted changes" title="Dirty" />
        )}
        {sync && (
          <span
            className="ws-tree__sync"
            title={`${status?.ahead ?? 0} ahead, ${status?.behind ?? 0} behind`}
          >
            {sync}
          </span>
        )}
        {row.trust && <TrustBadge of={row.trust} />}
        {local?.onOpenChanges && (
          <button
            type="button"
            className="ws-link ws-tree__changes"
            aria-label={`Changes in ${row.name}`}
            onClick={() => local.onOpenChanges?.(worktree.path)}
          >
            {row.changes > 0 ? `Changes (${row.changes})` : "Changes"}
          </button>
        )}
      </div>
      <div className="ws-tree__facts">
        {status && row.changes > 0 && (
          <span>
            {status.staged} staged · {status.unstaged} unstaged
            {status.untracked > 0 && ` · ${status.untracked} new`}
            {status.conflicted > 0 && ` · ${status.conflicted} in conflict`}
          </span>
        )}
        {pr &&
          (href ? (
            <a className="ws-pill" href={href} target="_blank" rel="noreferrer">
              PR #{pr.number}
              {pr.state && ` ${pr.state.toLowerCase()}`}
            </a>
          ) : (
            <span className="ws-pill">PR #{pr.number}</span>
          ))}
        {row.run && <ChecksPill run={row.run} />}
        {worktree.stale && <span className="ws-pill">stale</span>}
      </div>
      {row.run && <RunLine run={row.run} onOpenRun={onOpenRun} selected={selected} />}
      {row.sessions.map((session) => (
        <Fragment key={session.id}>
          <button
            type="button"
            className="ws-item"
            aria-current={selected === session.id || undefined}
            onClick={() => local?.onOpenSession(session)}
          >
            <span className="ws-dot" data-status={session.status} aria-hidden="true" />
            <span className="ws-item__title">{session.title}</span>
            <span className="sf-muted">{STATUS_TEXT[session.status]}</span>
            {unreadLabel(session.unreadCount) && (
              <Badge tone="info" aria-label={`${session.unreadCount} unread`}>
                {unreadLabel(session.unreadCount)}
              </Badge>
            )}
          </button>
          {/* The badge above speaks for the first session. One that is trusted differently says so. */}
          {(!row.trust || sessionTrust(session).label !== sessionTrust(row.trust).label) && (
            <div className="ws-tree__facts">
              <TrustBadge of={session} />
            </div>
          )}
        </Fragment>
      ))}
      {local && group.root && (
        <div className="ws-start">
          <label>
            Agent
            <select
              aria-label={`Agent to start in ${row.name}`}
              value={profile}
              onChange={(e) => setProfile(e.target.value as LaunchProfile)}
            >
              {PROFILES.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Access
            <select
              aria-label={`Access in ${row.name}`}
              title={
                access === "sandbox"
                  ? TRUST_TEXT.local_isolated_subscription.detail
                  : MODE_TEXT.local_byos.detail
              }
              disabled={busy}
              value={access}
              onChange={(e) => choose(e.target.value as RepoGroup["launch"])}
            >
              {(["sandbox", "local_byos"] as const).map((mode) => (
                <option key={mode} value={mode}>
                  {ACCESS[mode].label}
                  {mode === "local_byos" && !group.directLocal && "…"}
                </option>
              ))}
            </select>
          </label>
          <p>
            {!offered && <strong>Not available in this version yet. </strong>}
            {ACCESS[access].note}
          </p>
          <div className="ws-tree__actions">
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || !offered}
              onClick={() =>
                void act(
                  local.onLaunch({
                    repoRoot: group.root as string,
                    worktreePath: worktree.path,
                    profile,
                    mode: access,
                    title: PROFILES.find((p) => p.id === profile)?.label ?? profile,
                  }),
                )
              }
            >
              Start
            </Button>
            {!worktree.main && (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || row.keep !== undefined}
                title={row.keep ?? "Removes the folder. The branch and its commits stay."}
                onClick={() => void act(local.onRemoveWorktree(worktree.path))}
              >
                Remove worktree
              </Button>
            )}
          </div>
        </div>
      )}
      {problem && (
        <p className="ws-problem" role="alert">
          {problem}
        </p>
      )}
    </li>
  );
}

function ChecksPill({ run }: { run: RunSummary }) {
  const { passed, total, failing } = run.gates;
  if (total === 0) return null;
  return (
    <span
      className="ws-pill"
      data-tone={failing > 0 ? "fail" : passed === total ? "pass" : undefined}
    >
      {failing > 0 ? `${failing} of ${total} checks failing` : `${passed}/${total} checks`}
    </span>
  );
}

function RunLine({
  run,
  onOpenRun,
  selected,
}: { run: RunSummary } & Pick<SidebarProps, "onOpenRun" | "selected">) {
  return (
    <div className="ws-run">
      <button
        type="button"
        className="ws-item"
        aria-current={selected === run.id || undefined}
        onClick={() => onOpenRun(run, "chat")}
      >
        <span className="ws-item__title">{run.title}</span>
      </button>
      <div className="ws-tree__facts">
        <RunStateBadge state={run.state} />
        <ChecksPill run={run} />
        <button type="button" className="ws-link" onClick={() => onOpenRun(run, "diff")}>
          Diff
        </button>
      </div>
    </div>
  );
}

function NewWorktreeDialog({
  group,
  onClose,
  onCreate,
}: {
  group: RepoGroup;
  onClose: () => void;
  onCreate: NonNullable<SidebarProps["local"]>["onCreateWorktree"];
}) {
  const form = useId();
  const [branch, setBranch] = useState("");
  const [base, setBase] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const submit = async () => {
    setBusy(true);
    const result = await onCreate({
      repoRoot: group.root as string,
      branch: branch.trim(),
      ...(base.trim() ? { baseRef: base.trim() } : {}),
    });
    setBusy(false);
    if (result.ok) onClose();
    else setProblem(result.error);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Create a worktree"
      description={`A separate folder of ${group.name} with its own branch. What an agent can access is a separate choice, made when you start it.`}
      size="sm"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form={form} disabled={busy || !branch.trim()}>
            {busy ? "Creating…" : "Create worktree"}
          </Button>
        </>
      }
    >
      <form
        id={form}
        className="ws-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && branch.trim()) void submit();
        }}
      >
        <label>
          Branch
          <input
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
            placeholder="fix/login-redirect"
            spellCheck={false}
            autoCapitalize="off"
          />
        </label>
        <label>
          Start from (optional)
          <input
            value={base}
            onChange={(e) => setBase(e.target.value)}
            placeholder="main"
            spellCheck={false}
            autoCapitalize="off"
          />
        </label>
        {problem && (
          <p className="ws-problem" role="alert">
            {problem}
          </p>
        )}
      </form>
    </Dialog>
  );
}
