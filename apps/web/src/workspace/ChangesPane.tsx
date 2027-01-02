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
  canCommit,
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
  const [busy, setBusy] = useState<"commit" | "push" | "pr">();
  const [open, setOpen] = useState<string>();
  /** Explicit user selection mapping file path -> reviewed digest, plus any deselection notice. */
  const [selection, setSelection] = useState<{
    picked?: ReadonlyMap<string, string | undefined>;
    notice: string;
  }>({ notice: "" });
  const picked = selection.picked;
  const notice = selection.notice;
  /** HEAD commit the user has acknowledged; background refreshes never silently advance push target. */
  const [reviewedHead, setReviewedHead] = useState<string | null | undefined>(undefined);
  const [message, setMessage] = useState("");
  const [signoff, setSignoff] = useState(false);
  const [title, setTitle] = useState<string>();
  const [body, setBody] = useState("");
  const lastMessage = useRef("");
  const turn = useRef(0);
  const lookup = useRef(0);

  const load = useCallback(
    async (acceptHead = false) => {
      const mine = ++turn.current;
      const next = await askGit(host.daemon, { op: "worktrees.changes", path });
      // A later request has taken over
      if (mine !== turn.current) return;
      if (next.ok) {
        setView(next.value);
        setReviewedHead((prev) => (prev === undefined || acceptHead ? next.value.headSha : prev));
        setSelection((prev) => {
          const choosable = next.value.files.filter(canCommit);
          if (prev.picked === undefined) {
            return { picked: new Map(choosable.map((f) => [f.path, f.digest])), notice: "" };
          }
          const byPath = new Map(choosable.map((f) => [f.path, f.digest]));
          const kept = new Map<string, string | undefined>();
          let deselected = 0;
          for (const [filePath, reviewedDigest] of prev.picked) {
            if (!byPath.has(filePath)) continue;
            const currentDigest = byPath.get(filePath);
            if (reviewedDigest !== undefined && currentDigest !== reviewedDigest) {
              deselected++;
              continue;
            }
            kept.set(filePath, currentDigest);
          }
          return {
            picked: kept,
            notice:
              deselected > 0
                ? `${deselected} ${deselected === 1 ? "file" : "files"} changed on disk and ${deselected === 1 ? "was" : "were"} deselected. Review before committing.`
                : prev.notice,
          };
        });
        setReads((n) => n + 1);
      } else setProblem(next.error);
    },
    [host, path],
  );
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
  const remote = view?.publish?.remote;
  const pushedSha = view?.publish?.pushedSha;
  // biome-ignore lint/correctness/useExhaustiveDependencies: another branch or remote is another pull request
  useEffect(() => {
    lookup.current++;
    setPr(undefined);
    if (pushedSha) void findPr();
  }, [findPr, branch, remote, pushedSha]);
  // Reset the PR form whenever branch, remote, or pushed commit changes so stale fields never leak
  // biome-ignore lint/correctness/useExhaustiveDependencies: clear cached message on branch/remote switch
  useEffect(() => {
    lastMessage.current = "";
    setTitle(undefined);
    setBody("");
  }, [branch, remote]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: clear custom draft fields when pushed commit changes
  useEffect(() => {
    setTitle(undefined);
    setBody("");
  }, [pushedSha]);

  async function act<C extends GitCall>(
    what: NonNullable<typeof busy>,
    call: C,
    then: (value: GitAnswer[C["op"]]) => void,
    acceptHead = false,
  ): Promise<boolean> {
    setBusy(what);
    setProblem("");
    setDone("");
    setSelection((prev) => (prev.notice ? { ...prev, notice: "" } : prev));
    const answer = await askGit(host.daemon, call);
    if (answer.ok) then(answer.value);
    else
      setProblem(
        answer.status === undefined
          ? `${answer.error}. It may have happened all the same: check below before trying again.`
          : answer.error,
      );
    await load(answer.ok && acceptHead);
    setBusy(undefined);
    onChanged();
    return answer.ok;
  }

  if (!view)
    return problem ? (
      <p className="ws-problem" role="alert">
        {problem}
      </p>
    ) : (
      <p className="sf-muted">Reading the changes…</p>
    );

  const { files, publish } = view;
  const choosable = files.filter(canCommit);
  const chosen = new Set(choosable.map((f) => f.path).filter((name) => picked?.has(name)));
  const all = choosable.length > 0 && chosen.size === choosable.length;
  const headMoved = reviewedHead !== undefined && view.headSha !== reviewedHead;
  const noCommit = commitLock(view, chosen, message);
  const noPush =
    pushLock(view) ??
    (headMoved
      ? "New commits appeared since you looked. Refresh to review before pushing."
      : undefined);
  const noPr = prLock(view);
  const href = pr && safeHref(pr.url);
  const shownTitle = title ?? titleFor(view.branch ?? "", lastMessage.current);

  const commit = () => {
    if (!view.branch) return;
    const digests: Record<string, string> = Object.create(null);
    let digestCount = 0;
    for (const filePath of chosen) {
      const digest = picked?.get(filePath);
      if (digest) {
        digests[filePath] = digest;
        digestCount++;
      }
    }
    const committedPaths = new Set(chosen);
    void act(
      "commit",
      {
        op: "worktrees.commit",
        request: {
          path,
          message: message.trim(),
          ...(signoff ? { signoff } : {}),
          files: [...chosen],
          branch: view.branch,
          ...(digestCount === chosen.size ? { digests } : {}),
        },
      },
      ({ commit: sha }) => {
        lastMessage.current = message.trim();
        setMessage("");
        setSelection((prev) => {
          if (!prev.picked) return prev;
          const next = new Map(prev.picked);
          for (const p of committedPaths) next.delete(p);
          return { picked: next, notice: "" };
        });
        setDone(`Committed ${sha.slice(0, 7)}.`);
      },
      true,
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
            label={`${chosen.size} of ${files.length} ${files.length === 1 ? "file" : "files"}`}
            checked={all}
            indeterminate={!all && chosen.size > 0}
            disabled={busy !== undefined || choosable.length === 0}
            onChange={() => {
              setSelection({
                picked: new Map(all ? [] : choosable.map((f) => [f.path, f.digest])),
                notice: "",
              });
            }}
          />
          <ul className="ws-changes__files">
            {files.map((file) => (
              <FileRow
                key={file.path}
                file={file}
                open={open === file.path}
                disabled={busy !== undefined}
                onOpen={() => setOpen(open === file.path ? undefined : file.path)}
                chosen={chosen.has(file.path)}
                onChoose={(on) => {
                  const next = new Map(picked);
                  if (on) next.set(file.path, file.digest);
                  else next.delete(file.path);
                  setSelection({ picked: next, notice: "" });
                }}
              >
                <FileDiff host={host} path={path} file={file} read={reads} />
              </FileRow>
            ))}
          </ul>
        </>
      )}
      {notice && (
        <p className="ws-changes__note" role="status">
          {notice}
        </p>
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
        {headMoved && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy !== undefined}
            onClick={() => void load(true)}
          >
            Refresh ({view.headSha?.slice(0, 7)})
          </Button>
        )}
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
                  ...(view.branch ? { branch: view.branch } : {}),
                  ...(reviewedHead ? { headSha: reviewedHead } : {}),
                },
              },
              (pushed) => setDone(`Pushed ${pushed.branch} to ${pushed.remote}.`),
              true,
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
                  ...(view.branch ? { branch: view.branch } : {}),
                  ...(view.headSha ? { headSha: view.headSha } : {}),
                  ...(publish?.remote ? { remote: publish.remote } : {}),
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
  chosen,
  disabled,
  onOpen,
  onChoose,
  children,
}: {
  file: WorktreeChange;
  open: boolean;
  chosen: boolean;
  disabled: boolean;
  onOpen: () => void;
  onChoose: (on: boolean) => void;
  children: ReactNode;
}) {
  const kind = file.conflicted ? "conflicted" : (file.staged ?? file.unstaged ?? "modified");
  const { text, label } = MARK[kind];
  return (
    <li>
      <div className="ws-changes__file">
        <Checkbox
          aria-label={`Commit ${file.path}`}
          checked={chosen}
          disabled={disabled || !canCommit(file)}
          onChange={(e) => onChoose(e.target.checked)}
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
      {!canCommit(file) && (
        <p className="ws-changes__note">
          {file.conflicted
            ? "In conflict. Resolve it in a terminal."
            : file.submodule
              ? "A Git submodule. Commit it in a terminal."
              : isNested(file)
                ? "A Git repository of its own. It can't be committed here."
                : "This name can't be handled here. Use a terminal."}
        </p>
      )}
      {open && !isNested(file) && !file.submodule && children}
    </li>
  );
}

/** What committing one file would record, read when someone opens it. */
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
  const [diff, setDiff] = useState<{ lines: DiffLine[]; cut: boolean }>();
  const [problem, setProblem] = useState("");
  const [all, setAll] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: read says the folder was read again
  useEffect(() => {
    let current = true;
    void askGit(host.daemon, { op: "worktrees.diff", path, file: file.path }).then((answer) => {
      if (!current) return;
      setProblem(answer.ok ? "" : answer.error);
      if (answer.ok)
        setDiff({
          lines: diffLinesOf(hunksOf(answer.value.unifiedDiff)),
          cut: answer.value.truncated,
        });
    });
    return () => {
      current = false;
    };
  }, [host, path, file.path, read]);
  if (problem)
    return (
      <p className="ws-problem" role="alert">
        {problem}
      </p>
    );
  if (!diff) return <p className="ws-changes__note">Reading the file…</p>;
  const { lines, cut } = diff;
  return (
    <>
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
    </>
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
