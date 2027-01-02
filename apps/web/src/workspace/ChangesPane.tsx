/**
 * One worktree's changes, and the way from there to a pull request: choose files, commit, push,
 * open a draft. The daemon does each step in that folder as the person, whatever the agent in it
 * may do itself. A session limited to its folder can't commit, so this is how its work gets out.
 */
import type { WorktreeGitStatusView, WorktreePrView } from "@agentrail/contracts";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "../components/ui/button.tsx";
import { Checkbox } from "../components/ui/checkbox.tsx";
import { safeHref } from "../model/links.ts";
import { PlainDiff } from "./CodeDiffPane.tsx";
import { askGit, type GitAnswer, type GitCall } from "./desktop.ts";
import { diffLinesOf } from "./diff-model.ts";
import { type WorkspaceHost, worktreeStatus } from "./host.ts";
import {
  type ChangedFile,
  type ChangeKind,
  changedFiles,
  commitLock,
  pathsOf,
  prLock,
  published,
  pushLock,
  titleFor,
} from "./worktree-changes.ts";

type Loaded = {
  status: WorktreeGitStatusView;
  /** The staged diff as Git gave it: what a commit would contain, and what was reviewed. */
  stagedDiff: string;
  files: ChangedFile[];
  truncated: boolean;
};
type Answer<T> = { ok: true; value: T } | { ok: false; error: string };

export async function loadChanges(host: WorkspaceHost, path: string): Promise<Answer<Loaded>> {
  const [status, staged, unstaged] = await Promise.all([
    worktreeStatus(host, path),
    askGit(host.daemon, { op: "worktrees.diff", path, staged: true }),
    askGit(host.daemon, { op: "worktrees.diff", path }),
  ]);
  if (!status.ok) return status;
  if (!staged.ok) return staged;
  if (!unstaged.ok) return unstaged;
  return {
    ok: true,
    value: {
      status: status.value,
      stagedDiff: staged.value.unifiedDiff,
      files: changedFiles(staged.value.unifiedDiff, unstaged.value.unifiedDiff),
      truncated: staged.value.truncated || unstaged.value.truncated,
    },
  };
}

const MARK: Record<ChangeKind, { text: string; label: string }> = {
  added: { text: "A", label: "New" },
  deleted: { text: "D", label: "Deleted" },
  renamed: { text: "R", label: "Renamed" },
  modified: { text: "M", label: "Changed" },
  conflicted: { text: "!", label: "In conflict" },
};

export function ChangesPane({
  host,
  path,
  activity,
  working,
  onChanged,
}: {
  host: WorkspaceHost;
  path: string;
  /** Anything that changes when the folder may have: its status, its sessions' states. */
  activity: string;
  /** An agent that is still at work in this folder. */
  working?: string | undefined;
  onChanged: () => void;
}) {
  const id = useId();
  const [data, setData] = useState<Loaded>();
  const [pr, setPr] = useState<WorktreePrView["pr"]>();
  const [problem, setProblem] = useState("");
  const [done, setDone] = useState("");
  const [busy, setBusy] = useState<"commit" | "push" | "pr" | "stage">();
  const [open, setOpen] = useState<string>();
  const [message, setMessage] = useState("");
  const [signoff, setSignoff] = useState(false);
  const [title, setTitle] = useState<string>();
  const [body, setBody] = useState("");
  const lastMessage = useRef("");
  const turn = useRef(0);

  const load = useCallback(async () => {
    const mine = ++turn.current;
    const next = await loadChanges(host, path);
    // A later request, or another folder, has taken over
    if (mine !== turn.current) return next;
    if (next.ok) setData(next.value);
    else setProblem(next.error);
    return next;
  }, [host, path]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: activity says when to look again
  useEffect(() => {
    void load();
  }, [load, activity]);
  useEffect(() => {
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [load]);

  // The forge is asked when the branch or what was pushed changes, never on a timer
  const { branch, ahead } = data?.status ?? {};
  const onRemote = data !== undefined && published(data.status);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a push can have made it reviewable
  useEffect(() => {
    setPr(undefined);
    if (!onRemote) return;
    let current = true;
    void askGit(host.daemon, { op: "worktrees.pr.find", path }).then((answer) => {
      // Not knowing is no problem until someone opens one, which says what is wrong
      if (current && answer.ok) setPr(answer.value.pr);
    });
    return () => {
      current = false;
    };
  }, [host, path, branch, onRemote, ahead]);

  async function act<C extends GitCall>(
    what: NonNullable<typeof busy>,
    call: C,
    then: (value: GitAnswer[C["op"]]) => void,
  ) {
    setBusy(what);
    setProblem("");
    setDone("");
    const answer = await askGit(host.daemon, call);
    if (answer.ok) then(answer.value);
    else
      setProblem(
        answer.status === undefined
          ? `${answer.error}. It may have happened all the same: check below before trying again.`
          : answer.error,
      );
    await load();
    setBusy(undefined);
    onChanged();
  }

  const toggle = (files: readonly ChangedFile[], on: boolean) => {
    const wanted = files.filter((f) => (on ? f.unstaged : f.staged));
    if (wanted.length === 0) return;
    void act(
      "stage",
      {
        op: on ? "worktrees.stage" : "worktrees.unstage",
        request: { path, files: [...new Set(wanted.flatMap(pathsOf))] },
      },
      () => {},
    );
  };

  const commit = async () => {
    const reviewed = data?.stagedDiff;
    setBusy("commit");
    const now = await load();
    if (!now.ok) return setBusy(undefined);
    if (now.value.stagedDiff !== reviewed) {
      setBusy(undefined);
      setDone("");
      return setProblem("The files to commit changed since you looked. Check them, then commit.");
    }
    await act(
      "commit",
      {
        op: "worktrees.commit",
        request: { path, message: message.trim(), ...(signoff ? { signoff } : {}) },
      },
      ({ commit: sha }) => {
        lastMessage.current = message.trim();
        setMessage("");
        setDone(`Committed ${sha.slice(0, 7)}.`);
      },
    );
  };

  if (!data)
    return problem ? (
      <p className="ws-problem" role="alert">
        {problem}
      </p>
    ) : (
      <p className="sf-muted">Reading the changes…</p>
    );

  const { status, files } = data;
  const noCommit = commitLock(status, files, message);
  const noPush = pushLock(status);
  const noPr = prLock(status);
  const staged = files.filter((f) => f.staged).length;
  const allStaged = files.length > 0 && files.every((f) => f.staged && !f.unstaged);
  const href = pr && safeHref(pr.url);
  const shownTitle = title ?? titleFor(status.branch, lastMessage.current);

  return (
    <div className="ws-changes">
      <p className="ws-changes__branch">
        <code>{status.branch}</code>
        {onRemote
          ? status.ahead > 0
            ? ` · ${status.ahead} to push`
            : " · pushed"
          : " · not pushed yet"}
      </p>
      {working && (
        <p className="ws-changes__note">{working} is still working here, so files may change.</p>
      )}
      {data.truncated && (
        <p className="ws-problem" role="alert">
          These changes are too large to show in full, so some files are missing below.
        </p>
      )}
      {files.length === 0 ? (
        <p className="sf-muted">No uncommitted changes.</p>
      ) : (
        <>
          <Checkbox
            label={`${staged} of ${files.length} ${files.length === 1 ? "file" : "files"} to commit`}
            checked={allStaged}
            indeterminate={!allStaged && staged > 0}
            disabled={busy !== undefined}
            onChange={() => toggle(files, !allStaged)}
          />
          <ul className="ws-changes__files">
            {files.map((file) => (
              <FileRow
                key={file.path}
                file={file}
                open={open === file.path}
                disabled={busy !== undefined}
                onOpen={() => setOpen(open === file.path ? undefined : file.path)}
                onToggle={(on) => toggle([file], on)}
              />
            ))}
          </ul>
        </>
      )}
      {problem && (
        <p className="ws-problem" role="alert">
          {problem}
        </p>
      )}
      {done && (
        <p className="ws-changes__done" role="status">
          {done}
        </p>
      )}
      {files.length > 0 && (
        <form
          className="ws-form ws-changes__step"
          onSubmit={(e) => {
            e.preventDefault();
            if (!noCommit && !busy) void commit();
          }}
        >
          <label>
            Commit message
            <textarea
              rows={3}
              value={message}
              maxLength={65_536}
              onChange={(e) => setMessage(e.target.value)}
            />
          </label>
          <Checkbox
            label="Add a Signed-off-by line"
            checked={signoff}
            onChange={(e) => setSignoff(e.target.checked)}
          />
          <Step
            id={`${id}-commit`}
            lock={noCommit}
            busy={busy === "commit"}
            disabled={busy !== undefined}
            label="Commit"
            working="Committing…"
            submit
          />
          <p className="ws-changes__note">This repository's Git hooks don't run from here.</p>
        </form>
      )}
      <div className="ws-changes__step">
        <Step
          id={`${id}-push`}
          lock={noPush}
          busy={busy === "push"}
          disabled={busy !== undefined}
          label={onRemote ? "Push" : "Push new branch"}
          working="Pushing…"
          onClick={() =>
            void act(
              "push",
              {
                op: "worktrees.push",
                request: { path, ...(onRemote ? {} : { setUpstream: true }) },
              },
              (pushed) => setDone(`Pushed ${pushed.branch} to ${pushed.remote}.`),
            )
          }
        />
      </div>
      {pr ? (
        <p className="ws-changes__step" role="status">
          {href ? (
            <a href={href} target="_blank" rel="noreferrer">
              Open pull request #{pr.number}
            </a>
          ) : (
            `Pull request #${pr.number}`
          )}
        </p>
      ) : (
        <form
          className="ws-form ws-changes__step"
          onSubmit={(e) => {
            e.preventDefault();
            if (noPr || busy || !shownTitle.trim()) return;
            void act(
              "pr",
              {
                op: "worktrees.pr",
                request: {
                  path,
                  title: shownTitle.trim(),
                  ...(body.trim() ? { body: body.trim() } : {}),
                },
              },
              (made) => {
                setPr({ number: made.number, url: made.url, state: "OPEN" });
                setTitle(undefined);
                setBody("");
              },
            );
          }}
        >
          {!noPr && (
            <>
              <label>
                Pull request title
                <input value={shownTitle} onChange={(e) => setTitle(e.target.value)} />
              </label>
              <label>
                Description (optional)
                <textarea rows={3} value={body} onChange={(e) => setBody(e.target.value)} />
              </label>
            </>
          )}
          <Step
            id={`${id}-pr`}
            lock={noPr ?? (shownTitle.trim() ? undefined : "Give it a title.")}
            busy={busy === "pr"}
            disabled={busy !== undefined}
            label="Create draft pull request"
            working="Creating…"
            submit
          />
        </form>
      )}
    </div>
  );
}

function FileRow({
  file,
  open,
  disabled,
  onOpen,
  onToggle,
}: {
  file: ChangedFile;
  open: boolean;
  disabled: boolean;
  onOpen: () => void;
  onToggle: (on: boolean) => void;
}) {
  const { text, label } = MARK[file.kind];
  const parts = [file.staged, file.unstaged].filter((part) => part !== undefined);
  const both = parts.length === 2;
  return (
    <li>
      <div className="ws-changes__file">
        <Checkbox
          aria-label={`Commit ${file.path}`}
          checked={file.staged !== undefined && !both}
          indeterminate={both}
          disabled={disabled || file.kind === "conflicted"}
          onChange={() => onToggle(file.unstaged !== undefined)}
        />
        <button type="button" className="ws-item" aria-expanded={open} onClick={onOpen}>
          <span className="ws-changes__kind" data-kind={file.kind} title={label}>
            <span className="ws-sr">{label}</span>
            <span aria-hidden="true">{text}</span>
          </span>
          <span className="ws-item__title" title={file.path}>
            {file.from && `${file.from} → `}
            {file.path}
          </span>
          <span className="ws-changes__count">
            +{parts.reduce((n, p) => n + p.added, 0)} −{parts.reduce((n, p) => n + p.removed, 0)}
          </span>
        </button>
      </div>
      {open &&
        parts.map((part) => (
          <div key={part === file.staged ? "staged" : "unstaged"}>
            {both && (
              <p className="ws-changes__note">
                {part === file.staged
                  ? "To commit"
                  : "Changed since. Tick the file to include this too."}
              </p>
            )}
            {part.diff ? (
              <PlainDiff lines={diffLinesOf(part.diff)} />
            ) : (
              <p className="ws-changes__note">{label}. It has no lines to show.</p>
            )}
          </div>
        ))}
    </li>
  );
}

/** A button and, next to it, why it can't be used yet. */
function Step({
  id,
  lock,
  busy,
  disabled,
  label,
  working,
  submit = false,
  onClick,
}: {
  id: string;
  lock: string | undefined;
  busy: boolean;
  disabled: boolean;
  label: string;
  working: string;
  submit?: boolean;
  onClick?: () => void;
}) {
  return (
    <div className="ws-changes__do">
      <Button
        size="sm"
        variant={lock ? "secondary" : "primary"}
        type={submit ? "submit" : "button"}
        disabled={disabled || lock !== undefined}
        aria-describedby={lock ? id : undefined}
        {...(onClick ? { onClick } : {})}
      >
        {busy ? working : label}
      </Button>
      {lock && !busy && (
        <span id={id} className="sf-muted">
          {lock}
        </span>
      )}
    </div>
  );
}
