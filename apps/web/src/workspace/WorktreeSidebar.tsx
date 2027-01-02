/** Every project's work: the tasks in it, and the worktrees and runs that have no task open. */
import type { DaemonPtySessionView } from "@agentrail/contracts";
import { RunStateBadge } from "../components/bits.tsx";
import { toast } from "../components/ui/toaster.tsx";
import { safeHref } from "../model/links.ts";
import type { RunSummary } from "../model/types.ts";
import { Icon, Menu } from "./Menu.tsx";
import {
  type RepoGroup,
  STATUS_TEXT,
  sessionTrust,
  unreadLabel,
  type WorktreeRow,
} from "./model.ts";

type Outcome = { ok: true } | { ok: false; error: string };

export type SidebarProps = {
  groups: readonly RepoGroup[];
  /** Absent in a plain browser: no worktrees, sessions or local repositories. */
  local?: {
    onAddRepo: () => void;
    onNewTask: (repoRoot?: string) => void;
    /** A plain terminal in that folder. */
    onTerminal: (group: RepoGroup, worktreePath: string) => Promise<Outcome>;
    onRemoveWorktree: (path: string) => Promise<Outcome>;
    onOpenSession: (session: DaemonPtySessionView) => void;
    onRemoveSession: (id: string) => Promise<Outcome>;
    /** Absent where there is no Git repository to read, as in the demo. */
    onOpenChanges?: (worktreePath: string) => void;
  };
  onOpenRun: (run: RunSummary, view: "chat" | "diff") => void;
  /** The session or run on show. */
  selected?: string;
};

/** Says what went wrong where it can be seen: a menu is gone by the time the answer comes. */
const report = (what: string) => (result: Outcome) => {
  if (!result.ok) toast.error(what, { description: result.error });
};

export function WorktreeSidebar({ groups, local, onOpenRun, selected }: SidebarProps) {
  return (
    <nav className="ws-side" aria-label="Tasks">
      {local && (
        <button type="button" className="ws-new" onClick={() => local.onNewTask()}>
          <Icon name="plus" />
          New task
        </button>
      )}
      {groups.length === 0 && (
        <p className="sf-muted ws-side__empty">
          {local
            ? "Add a project to work in."
            : "No runs are active. Tasks and terminals on your computer need the desktop app."}
        </p>
      )}
      {groups.map((group) => (
        <section key={group.key} className="ws-repo" aria-label={group.name}>
          <header className="ws-repo__head">
            <h3 title={group.root ?? group.name}>{group.name}</h3>
            {local && group.root && (
              <>
                <Menu
                  label={`More for ${group.name}`}
                  align="end"
                  onPick={(id) => {
                    const root = group.root;
                    if (!root) return;
                    if (id === "changes") local.onOpenChanges?.(root);
                    else if (id === "terminal")
                      void local.onTerminal(group, root).then(report("No terminal was opened"));
                  }}
                  items={[
                    ...(local.onOpenChanges ? [{ id: "changes", label: "Changes" }] : []),
                    { id: "terminal", label: "Open a terminal here" },
                  ]}
                >
                  <Icon name="more" />
                </Menu>
                <button
                  type="button"
                  className="ws-icon-button"
                  aria-label={`New task in ${group.name}`}
                  title="New task"
                  onClick={() => local.onNewTask(group.root)}
                >
                  <Icon name="plus" />
                </button>
              </>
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
              <RunLine key={run.id} run={run} onOpenRun={onOpenRun} selected={selected} />
            ))}
          </ul>
        </section>
      ))}
      {local && (
        <button type="button" className="ws-quiet" onClick={local.onAddRepo}>
          Add a project…
        </button>
      )}
    </nav>
  );
}

/** One folder: a line for each task in it, or one for the folder when nothing was started there. */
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
  const { worktree, status, sessions } = row;
  const pr = status?.pr;
  const href = pr && safeHref(pr.url);
  const pick = (id: string, session?: DaemonPtySessionView) => {
    if (!local) return;
    if (id === "changes") local.onOpenChanges?.(worktree.path);
    else if (id === "terminal")
      void local.onTerminal(group, worktree.path).then(report("No terminal was opened"));
    else if (id === "remove")
      void local.onRemoveWorktree(worktree.path).then(report("The worktree is still there"));
    else if (id === "delete" && session)
      void local.onRemoveSession(session.id).then(report("The task is still there"));
  };
  const menu = (session?: DaemonPtySessionView) =>
    local && (
      <Menu
        label={`More for ${session?.title ?? row.name}`}
        align="end"
        onPick={(id) => pick(id, session)}
        items={[
          ...(local.onOpenChanges
            ? [{ id: "changes", label: row.changes > 0 ? `Changes (${row.changes})` : "Changes" }]
            : []),
          ...(group.root ? [{ id: "terminal", label: "Open a terminal here" }] : []),
          ...(session
            ? [
                {
                  id: "delete",
                  label: session.status === "exited" ? "Delete task" : "Stop and delete task",
                  note: "Its files and branch stay.",
                },
              ]
            : []),
          ...(worktree.main
            ? []
            : [
                {
                  id: "remove",
                  label: "Remove worktree",
                  note: "Deletes the folder. The branch and its commits stay.",
                  locked: row.keep,
                },
              ]),
        ]}
      >
        <Icon name="more" />
      </Menu>
    );
  // The main checkout is where the project itself is; show a row when it has work or unpushed commits
  if (
    sessions.length === 0 &&
    !row.run &&
    worktree.main &&
    row.changes === 0 &&
    !(status && (status.ahead > 0 || status.behind > 0))
  )
    return null;
  const changes = row.changes > 0 && (
    <span className="ws-count" title={`${row.changes} changed files`}>
      {row.changes}
    </span>
  );
  const link = href && (
    <a className="ws-pill" href={href} target="_blank" rel="noreferrer">
      #{pr.number}
    </a>
  );
  return (
    <>
      {sessions.map((session) => (
        <li
          key={session.id}
          className="ws-task"
          data-selected={selected === session.id || undefined}
        >
          <button
            type="button"
            className="ws-item"
            aria-current={selected === session.id || undefined}
            title={`${session.title}\n${row.name} · ${sessionTrust(session).label}`}
            onClick={() => local?.onOpenSession(session)}
          >
            <span className="ws-dot" data-status={session.status} aria-hidden="true" />
            <span className="ws-item__title">
              {session.title}
              <small>
                {STATUS_TEXT[session.status]} · {row.name}
              </small>
            </span>
            {unreadLabel(session.unreadCount) && session.status !== "exited" && (
              <span className="ws-unread" role="img" aria-label={`${session.unreadCount} unread`} />
            )}
            {changes}
          </button>
          {link}
          {menu(session)}
        </li>
      ))}
      {row.run && <RunLine run={row.run} onOpenRun={onOpenRun} selected={selected} />}
      {sessions.length === 0 && !row.run && (
        <li className="ws-task">
          <button
            type="button"
            className="ws-item"
            title={worktree.path}
            disabled={!local?.onOpenChanges}
            onClick={() => local?.onOpenChanges?.(worktree.path)}
          >
            <Icon name={worktree.main ? "folder" : "branch"} />
            <span className="ws-item__title">{row.name}</span>
            {changes}
          </button>
          {link}
          {menu()}
        </li>
      )}
    </>
  );
}

function RunLine({
  run,
  onOpenRun,
  selected,
}: { run: RunSummary } & Pick<SidebarProps, "onOpenRun" | "selected">) {
  const { passed, total, failing } = run.gates;
  return (
    <li className="ws-task" data-selected={selected === run.id || undefined}>
      <button
        type="button"
        className="ws-item"
        aria-current={selected === run.id || undefined}
        onClick={() => onOpenRun(run, "chat")}
      >
        <span className="ws-item__title">
          {run.title}
          <small>
            Factory run
            {total > 0 &&
              (failing > 0
                ? ` · ${failing} of ${total} checks failing`
                : ` · ${passed}/${total} checks`)}
          </small>
        </span>
        <RunStateBadge state={run.state} />
      </button>
    </li>
  );
}
