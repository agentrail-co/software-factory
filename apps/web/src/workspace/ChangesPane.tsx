/**
 * One worktree's changes, and the way from there to a pull request: choose files, commit, push,
 * open a draft. The daemon does each step in that folder as the person, whatever the agent in it
 * may do itself. A session limited to its folder can't commit, so this is how its work gets out.
 */
import type {
  WorktreeChange,
  WorktreeChangeKind,
  WorktreeChangesView,
  WorktreePrView,
} from "@agentrail/contracts";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "../components/ui/button.tsx";
import { Checkbox } from "../components/ui/checkbox.tsx";
import { safeHref } from "../model/links.ts";
import { PlainDiff } from "./CodeDiffPane.tsx";
import { askGit, type GitAnswer, type GitCall } from "./desktop.ts";
import { type DiffLine, diffLinesOf } from "./diff-model.ts";
import type { WorkspaceHost } from "./host.ts";
import {
  canStage,
  commitLock,
  hunksOf,
  isNested,
  prLock,
  pushLock,
  titleFor,
} from "./worktree-changes.ts";

const MARK: Record<WorktreeChangeKind | "conflicted", { text: string; label: string }> = {
  added: { text: "A", label: "New" },
  deleted: { text: "D", label: "Deleted" },
  modified: { text: "M", label: "Changed" },
  type_changed: { text: "T", label: "Became another kind of file" },
  conflicted: { text: "!", label: "In conflict" },
};
/** The daemon takes a limited request, and a folder can have very many new files. */
const BATCH = 1000;
/** Lines drawn at first. The rest is a click away, so one huge file doesn't freeze the window. */
const FIRST_LINES = 2000;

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
  const [view, setView] = useState<WorktreeChangesView>();
  /** Counts the times the folder was read, so that an open file's diff is read again with it. */
  const [reads, setReads] = useState(0);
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
  const lookup = useRef(0);

  const load = useCallback(async () => {
    const mine = ++turn.current;
    const next = await askGit(host.daemon, { op: "worktrees.changes", path });
    // A later request has taken over
    if (mine !== turn.current) return;
    if (next.ok) {
      setView(next.value);
      setReads((n) => n + 1);
    } else setProblem(next.error);
  }, [host, path]);
  /** Only the latest lookup counts. One from before a pull request was made knows nothing of it. */
  const findPr = useCallback(async () => {
    const mine = ++lookup.current;
    const answer = await askGit(host.daemon, { op: "worktrees.pr.find", path });
    // Not knowing is no problem until someone opens one, which says what is wrong
    if (mine === lookup.current && answer.ok) setPr(answer.value.pr);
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
  const branch = view?.branch;
  const pushedSha = view?.publish?.pushedSha;
  // biome-ignore lint/correctness/useExhaustiveDependencies: another branch is another pull request
  useEffect(() => {
    lookup.current++;
    setPr(undefined);
    if (pushedSha) void findPr();
  }, [findPr, branch, pushedSha]);

  async function act<C extends GitCall>(
    what: NonNullable<typeof busy>,
    call: C,
    then: (value: GitAnswer[C["op"]]) => void,
  ): Promise<boolean> {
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
    return answer.ok;
  }

  const stage = async (files: readonly WorktreeChange[], on: boolean) => {
    const names = files
      .filter((f) => canStage(f) && (on ? f.unstaged : f.staged))
      .map((f) => f.path);
    for (let i = 0; i < names.length; i += BATCH) {
      const worked = await act(
        "stage",
        {
          op: on ? "worktrees.stage" : "worktrees.unstage",
          request: { path, files: names.slice(i, i + BATCH) },
        },
        () => {},
      );
      if (!worked) return;
    }
  };

  if (!view)
    return problem ? (
      <p className="ws-problem" role="alert">
        {problem}
      </p>
    ) : (
      <p className="sf-muted">Reading the changes…</p>
    );

  const { files, publish } = view;
  const noCommit = commitLock(view, message);
  const noPush = pushLock(view);
  const noPr = prLock(view);
  const choosable = files.filter(canStage);
  const staged = files.filter((f) => f.staged).length;
  const allStaged = choosable.length > 0 && choosable.every((f) => f.staged && !f.unstaged);
  const href = pr && safeHref(pr.url);
  const shownTitle = title ?? titleFor(view.branch ?? "", lastMessage.current);

  const commit = () => {
    const { branch: on, headSha, tree } = view;
    if (!on || !tree) return;
    void act(
      "commit",
      {
        op: "worktrees.commit",
        request: {
          path,
          message: message.trim(),
          ...(signoff ? { signoff } : {}),
          // What is on the screen. The daemon commits this or refuses.
          expect: { branch: on, headSha, tree },
        },
      },
      ({ commit: sha }) => {
        lastMessage.current = message.trim();
        setMessage("");
        setDone(`Committed ${sha.slice(0, 7)}.`);
      },
    );
  };

  return (
    <div className="ws-changes">
      <p className="ws-changes__branch">
        <code>{view.branch ?? "No branch"}</code>
        {publish &&
          (publish.pushedSha
            ? publish.ahead > 0
              ? ` · ${publish.ahead} to push to ${publish.remote}`
              : ` · pushed to ${publish.remote}`
            : " · not pushed yet")}
      </p>
      {working && (
        <p className="ws-changes__note">{working} is still working here, so files may change.</p>
      )}
      {files.length === 0 ? (
        <p className="sf-muted">No uncommitted changes.</p>
      ) : (
        <>
          <Checkbox
            label={`${staged} of ${files.length} ${files.length === 1 ? "file" : "files"} to commit`}
            checked={allStaged}
            indeterminate={!allStaged && staged > 0}
            disabled={busy !== undefined || choosable.length === 0}
            onChange={() => void stage(files, !allStaged)}
          />
          <ul className="ws-changes__files">
            {files.map((file) => (
              <FileRow
                key={file.path}
                file={file}
                open={open === file.path}
                disabled={busy !== undefined}
                onOpen={() => setOpen(open === file.path ? undefined : file.path)}
                onStage={(on) => void stage([file], on)}
              >
                <FileDiff host={host} path={path} file={file} read={reads} />
              </FileRow>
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
            if (!noCommit && !busy) commit();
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
          label={publish?.pushedSha ? "Push" : "Push new branch"}
          working="Pushing…"
          onClick={() =>
            void act(
              "push",
              {
                op: "worktrees.push",
                request: {
                  path,
                  ...(publish ? { remote: publish.remote } : {}),
                  ...(publish?.pushedSha ? {} : { setUpstream: true }),
                },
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
              ({ number, url, headSha }) => {
                lookup.current++;
                setPr({ number, url, headSha, state: "OPEN" });
                setTitle(undefined);
                setBody("");
              },
            ).then((made) => {
              // It can exist all the same, when only the answer was lost
              if (!made) void findPr();
            });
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
  onStage,
  children,
}: {
  file: WorktreeChange;
  open: boolean;
  disabled: boolean;
  onOpen: () => void;
  onStage: (on: boolean) => void;
  children: ReactNode;
}) {
  const kind = file.conflicted ? "conflicted" : (file.staged ?? file.unstaged ?? "modified");
  const { text, label } = MARK[kind];
  const both = file.staged !== undefined && file.unstaged !== undefined;
  return (
    <li>
      <div className="ws-changes__file">
        <Checkbox
          aria-label={`Commit ${file.path}`}
          checked={file.staged !== undefined && !both}
          indeterminate={both}
          disabled={disabled || !canStage(file)}
          onChange={() => onStage(file.unstaged !== undefined)}
        />
        <button type="button" className="ws-item" aria-expanded={open} onClick={onOpen}>
          <span className="ws-changes__kind" data-kind={kind} title={label}>
            <span className="ws-sr">{label}</span>
            <span aria-hidden="true">{text}</span>
          </span>
          <span className="ws-item__title" title={file.path}>
            {file.path}
          </span>
        </button>
      </div>
      {both && (
        <p className="ws-changes__note">
          Changed again after you chose it.{" "}
          <button
            type="button"
            className="ws-link"
            disabled={disabled}
            onClick={() => onStage(true)}
          >
            Include the later edits
          </button>{" "}
          or{" "}
          <button
            type="button"
            className="ws-link"
            disabled={disabled}
            onClick={() => onStage(false)}
          >
            leave the file out
          </button>
          .
        </p>
      )}
      {file.conflicted && (
        <p className="ws-changes__note">In conflict. Resolve it in a terminal.</p>
      )}
      {isNested(file) ? (
        <p className="ws-changes__note">A Git repository of its own. It can't be committed here.</p>
      ) : (
        !file.conflicted &&
        !canStage(file) && (
          <p className="ws-changes__note">This name can't be handled here. Use a terminal.</p>
        )
      )}
      {open && !isNested(file) && children}
    </li>
  );
}

type Shown = { side: "staged" | "unstaged"; lines: DiffLine[]; cut: boolean };

/** What is different in one file, read when someone opens it. */
function FileDiff({
  host,
  path,
  file,
  read,
}: {
  host: WorkspaceHost;
  path: string;
  file: WorktreeChange;
  read: number;
}) {
  const [parts, setParts] = useState<Shown[]>();
  const [problem, setProblem] = useState("");
  const [all, setAll] = useState(false);
  const { staged, unstaged, conflicted } = file;
  // biome-ignore lint/correctness/useExhaustiveDependencies: read says the folder was read again
  useEffect(() => {
    let current = true;
    const sides = [
      ...(staged ? (["staged"] as const) : []),
      ...(unstaged || conflicted ? (["unstaged"] as const) : []),
    ];
    void Promise.all(
      sides.map((side) =>
        askGit(host.daemon, {
          op: "worktrees.diff",
          path,
          file: file.path,
          ...(side === "staged" ? { staged: true } : {}),
        }),
      ),
    ).then((answers) => {
      if (!current) return;
      const failed = answers.find((a) => !a.ok);
      setProblem(failed && !failed.ok ? failed.error : "");
      setParts(
        answers.flatMap((a, i) =>
          a.ok
            ? {
                side: sides[i] as Shown["side"],
                lines: diffLinesOf(hunksOf(a.value.unifiedDiff)),
                cut: a.value.truncated,
              }
            : [],
        ),
      );
    });
    return () => {
      current = false;
    };
  }, [host, path, file.path, staged, unstaged, conflicted, read]);
  if (problem)
    return (
      <p className="ws-problem" role="alert">
        {problem}
      </p>
    );
  if (!parts) return <p className="ws-changes__note">Reading the file…</p>;
  return parts.map(({ side, lines, cut }) => (
    <div key={side}>
      {parts.length > 1 && (
        <p className="ws-changes__note">{side === "staged" ? "To commit" : "Changed since"}</p>
      )}
      {lines.length > 0 ? (
        <PlainDiff lines={all ? lines : lines.slice(0, FIRST_LINES)} />
      ) : (
        <p className="ws-changes__note">There are no lines to show for this change.</p>
      )}
      {!all && lines.length > FIRST_LINES && (
        <Button size="sm" variant="ghost" onClick={() => setAll(true)}>
          Show all {lines.length.toLocaleString("en")} lines
        </Button>
      )}
      {cut && (
        <p className="ws-problem" role="alert">
          This file's diff is too large to show to the end.
        </p>
      )}
    </div>
  ));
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
