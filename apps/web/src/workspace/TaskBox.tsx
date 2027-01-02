/** Where a task starts. Sending it makes the branch and the worktree and starts the agent there. */
import type { DaemonPtySessionView } from "@agentrail/contracts";
import { PERMISSION_MODES, type PermissionMode } from "@agentrail/contracts";
import { useEffect, useRef, useState } from "react";
import type { RepoView } from "./desktop.ts";
import type { WorkspaceHost } from "./host.ts";
import { Icon, Menu } from "./Menu.tsx";
import {
  AGENTS,
  type Agent,
  loadSetup,
  PERMISSIONS,
  PLACES,
  saveSetup,
  startTask,
  type TaskSetup,
} from "./task.ts";

const baseName = (path: string) => path.split(/[\\/]/).findLast((part) => part) ?? path;

export function TaskBox({
  host,
  repos,
  repo: wanted,
  repoSeq,
  onStarted,
  onAddRepo,
}: {
  host: WorkspaceHost;
  repos: readonly RepoView[];
  /** The repository it was opened for. */
  repo?: string | undefined;
  /** Bumped each time a caller explicitly requests a project, even if it is the same root. */
  repoSeq?: number | undefined;
  onStarted: (session: DaemonPtySessionView) => void;
  onAddRepo: () => void;
}) {
  const [setup, setSetup] = useState<TaskSetup>(loadSetup);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [retryWorktree, setRetryWorktree] = useState<string>();
  const field = useRef<HTMLTextAreaElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: repoSeq forces re-selection of the same root
  useEffect(() => {
    if (wanted) {
      setSetup((s) => ({ ...s, repo: wanted }));
      setRetryWorktree(undefined);
    }
    field.current?.focus();
  }, [wanted, repoSeq]);
  const repo = repos.find((r) => r.root === setup.repo) ?? repos[0];
  const change = (part: Partial<TaskSetup>) => {
    const next = { ...setup, ...part };
    setSetup(next);
    saveSetup(next);
    if (part.repo !== undefined || part.place !== undefined) setRetryWorktree(undefined);
  };
  const send = async () => {
    if (!repo || !text.trim() || busy) return;
    setBusy(true);
    setProblem("");
    const started = await startTask(host, repo, setup, text, retryWorktree).catch(
      (error: unknown) => ({
        ok: false as const,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    setBusy(false);
    if (!started.ok) {
      if ("worktreePath" in started && started.worktreePath) setRetryWorktree(started.worktreePath);
      return setProblem(started.error);
    }
    setRetryWorktree(undefined);
    setText("");
    onStarted(started.value);
  };
  if (!repo)
    return (
      <div className="ws-start">
        <h2>Add a project to start</h2>
        <button type="button" className="ws-go" onClick={onAddRepo}>
          Add a project
        </button>
      </div>
    );
  return (
    <div className="ws-start">
      <h2>What should we build in {baseName(repo.root)}?</h2>
      <form
        className="ws-composer"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <textarea
          ref={field}
          aria-label="Task"
          rows={3}
          maxLength={16_384}
          placeholder="Describe a task"
          value={text}
          disabled={busy}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div className="ws-composer__row">
          <Menu
            label="Agent"
            value={setup.agent}
            items={Object.entries(AGENTS).map(([id, label]) => ({ id, label }))}
            onPick={(id) => change({ agent: id as Agent })}
          >
            <Icon name="agent" />
            {AGENTS[setup.agent]}
          </Menu>
          <Menu
            label="Permissions"
            value={setup.permission}
            items={PERMISSION_MODES.map((id) => ({ id, icon: id, ...PERMISSIONS[id] }))}
            onPick={(id) => change({ permission: id as PermissionMode })}
          >
            <Icon name={setup.permission} />
            {PERMISSIONS[setup.permission].label}
          </Menu>
          <span className="ws-grow" />
          <button
            type="submit"
            className="ws-send"
            aria-label={busy ? "Starting" : "Start task"}
            disabled={busy || !text.trim()}
          >
            <Icon name="up" />
          </button>
        </div>
      </form>
      <div className="ws-composer__under">
        <Menu
          label="Project"
          value={repo.root}
          items={[
            ...repos.map((r) => ({ id: r.root, label: baseName(r.root), note: r.root })),
            { id: "", label: "Add a project…" },
          ]}
          onPick={(root) => (root ? change({ repo: root }) : onAddRepo())}
        >
          <Icon name="folder" />
          {baseName(repo.root)}
        </Menu>
        <Menu
          label="Where it works"
          value={setup.place}
          items={[
            { id: "worktree", label: PLACES.worktree, note: "A folder and branch of its own." },
            { id: "checkout", label: PLACES.checkout, note: "Your files as they are now." },
          ]}
          onPick={(id) => change({ place: id as TaskSetup["place"] })}
        >
          <Icon name={setup.place === "worktree" ? "branch" : "folder"} />
          {PLACES[setup.place]}
        </Menu>
        {busy && <span role="status">Setting up…</span>}
      </div>
      {problem && (
        <p className="ws-problem" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}
