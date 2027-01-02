import { isRepositoryRelativePath } from "./api.ts";
import type { GateRow, GitSha } from "./generated/index.ts";
import { isBoundedText, isClosedArray, isId, isPlainClosedRecord, isRunId } from "./mobile.ts";

export type DaemonSessionStatus = "starting" | "running" | "waiting_input" | "idle" | "exited";
/** A sandbox may use local OS isolation, a container or a microVM. */
export type DaemonSessionMode = "sandbox" | "local_byos" | "ssh";

/** How much an agent does without asking. The names and meanings are T3 Code's. */
export const PERMISSION_MODES = ["supervised", "auto_accept_edits", "auto", "full_access"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];
export const isPermissionMode = (value: unknown): value is PermissionMode =>
  PERMISSION_MODES.some((mode) => mode === value);

const trustTiers = [
  "governed",
  "local_isolated_subscription",
  "direct_local",
  "cloud_microvm",
] as const;
export type DaemonTrustTier = (typeof trustTiers)[number];

export function isDaemonTrustTier(value: unknown): value is DaemonTrustTier {
  return trustTiers.some((tier) => tier === value);
}

export type DaemonPtySessionView = {
  id: string;
  title: string;
  repoRoot: string;
  worktreePath: string;
  branch?: string;
  harness?: string;
  /** What its agent was started to do without asking. */
  permissionMode?: PermissionMode;
  mode: DaemonSessionMode;
  /** Reported by the host. Older sessions omit it, so never infer it from mode. */
  trustTier?: DaemonTrustTier;
  /** Present while the watchdog reports a stall. Only include redacted terminal output. */
  stall?: { since: string; tail: string };
  status: DaemonSessionStatus;
  unreadCount: number;
  cols: number;
  rows: number;
  createdAt: string;
  lastActivityAt: string;
  exitCode?: number;
  runId?: string;
  hostId?: string;
  queuedPrompts: number;
};

/** A single connection can attach to multiple sessions. Sequence numbers are per session. */
export type PtyClientFrame =
  | { kind: "input"; sessionId: string; data: string }
  | { kind: "resize"; sessionId: string; cols: number; rows: number }
  | { kind: "attach"; sessionId: string; sinceSeq?: number }
  | { kind: "detach"; sessionId: string }
  | { kind: "queue_prompt"; sessionId: string; prompt: string }
  | { kind: "interrupt"; sessionId: string }
  | { kind: "ping" };

export type PtyServerFrame =
  | { kind: "snapshot"; session: DaemonPtySessionView; seq: number; data: string }
  | { kind: "output"; sessionId: string; seq: number; data: string }
  | { kind: "status"; sessionId: string; status: DaemonSessionStatus }
  | { kind: "idle"; sessionId: string }
  | { kind: "exit"; sessionId: string; exitCode: number }
  | { kind: "error"; sessionId?: string; message: string }
  | { kind: "pong" };

function isDimension(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 1000;
}

export function parsePtyClientFrame(value: unknown): PtyClientFrame | undefined {
  if (!value || typeof value !== "object") return;
  const kind: unknown = Object.getOwnPropertyDescriptor(value, "kind")?.value;
  switch (kind) {
    case "ping":
      if (isPlainClosedRecord(value, ["kind"])) return { kind };
      return;
    case "interrupt":
    case "detach":
      if (isPlainClosedRecord(value, ["kind", "sessionId"]) && isId(value.sessionId))
        return { kind, sessionId: value.sessionId };
      return;
    case "attach": {
      if (
        !isPlainClosedRecord(value, ["kind", "sessionId"], ["sinceSeq"]) ||
        !isId(value.sessionId)
      )
        return;
      const { sessionId, sinceSeq } = value;
      if (!Object.hasOwn(value, "sinceSeq")) return { kind, sessionId };
      if (typeof sinceSeq === "number" && Number.isSafeInteger(sinceSeq) && sinceSeq >= 0)
        return { kind, sessionId, sinceSeq };
      return;
    }
    case "input": {
      if (!isPlainClosedRecord(value, ["kind", "sessionId", "data"])) return;
      const { sessionId, data } = value;
      // Spaces, newlines and terminal control characters are valid input.
      if (isId(sessionId) && typeof data === "string" && data.length > 0 && data.length <= 65_536)
        return { kind, sessionId, data };
      return;
    }
    case "resize": {
      if (!isPlainClosedRecord(value, ["kind", "sessionId", "cols", "rows"])) return;
      const { sessionId, cols, rows } = value;
      if (isId(sessionId) && isDimension(cols) && isDimension(rows))
        return { kind, sessionId, cols, rows };
      return;
    }
    case "queue_prompt": {
      if (!isPlainClosedRecord(value, ["kind", "sessionId", "prompt"])) return;
      const { sessionId, prompt } = value;
      if (isId(sessionId) && isBoundedText(prompt, 16_384)) return { kind, sessionId, prompt };
      return;
    }
  }
}

/** A checkout the owner has added to the daemon. */
export type DaemonRepoView = { root: string; directLocal: boolean };

/** A unified diff for one checkout, against HEAD (index) or the index (working tree). */
export type WorktreeDiffView = {
  path: string;
  headSha: GitSha | null;
  staged: boolean;
  unifiedDiff: string;
  truncated: boolean;
};

/** Shared by stage and unstage. Files are relative to the selected worktree. */
export type WorktreeStageRequest = { path: string; files: string[] };
export type WorktreeStageResult = { path: string; status: WorktreeGitStatusView };
export type WorktreeChangeKind = "added" | "deleted" | "modified" | "type_changed";
/** One file that differs, from HEAD to the index and from the index to the folder. */
export type WorktreeChange = {
  path: string;
  staged?: WorktreeChangeKind;
  unstaged?: WorktreeChangeKind;
  /** Left by a merge. Neither side counts until someone resolves it. */
  conflicted?: true;
  /** A registered Git submodule; commit it in a terminal. */
  submodule?: true;
  /** Working-tree fingerprint at the time this snapshot was read. */
  digest?: string;
};
/** What is uncommitted in a checkout, and where its branch is pushed. */
export type WorktreeChangesView = {
  path: string;
  /** Null when HEAD is on no branch. */
  branch: string | null;
  /** Null before the first commit. */
  headSha: GitSha | null;
  files: WorktreeChange[];
  /** Null when the branch can't be pushed, such as main. */
  publish: {
    remote: string;
    /** The branch on that remote when it was last seen. Null: never pushed there. */
    pushedSha: GitSha | null;
    ahead: number;
    behind: number;
  } | null;
};
export type WorktreeCommitRequest = {
  path: string;
  message: string;
  all?: boolean;
  signoff?: boolean;
  /** Commits these files as they are in the folder, and nothing else, whatever is staged. */
  files?: string[];
  /** Refused when another branch is checked out by now. */
  branch?: string;
  /** Reviewed working-tree digests for `files`. Refused if any file changed since review. */
  digests?: Record<string, string>;
};
export type WorktreePushRequest = {
  path: string;
  remote?: string;
  setUpstream?: boolean;
  /** Refused when another branch is checked out by now. */
  branch?: string;
  /** Refused when HEAD moved since review; pushes this exact commit. */
  headSha?: GitSha;
};
export type WorktreePushResult = { path: string; remote: string; branch: string; headSha: GitSha };
export type WorktreeDraftPrRequest = {
  path: string;
  title: string;
  body?: string;
  baseRef?: string;
  /** Refused when another branch, commit, or remote is active by now. */
  branch?: string;
  headSha?: GitSha;
  remote?: string;
};
export type WorktreeDraftPrResult = { path: string; number: number; url: string; headSha: GitSha };
/** The open pull request of the checkout's branch, as the forge knows it. */
export type WorktreePrView = {
  path: string;
  /** `headSha` is the commit the pull request is at, which can be behind this checkout. */
  pr: { number: number; url: string; state: string; headSha: GitSha } | null;
};
export type WorktreeGateRunRequest = { path: string; gates?: string[] };
export type WorktreeGateRunResult = { path: string; headSha: GitSha; gates: GateRow[] };

/** Hook consent is always a host decision. */
export function parseWorktreeCommitRequest(value: unknown): WorktreeCommitRequest | undefined {
  if (
    !isPlainClosedRecord(
      value,
      ["path", "message"],
      ["all", "signoff", "files", "branch", "digests"],
    )
  )
    return;
  const { path, message } = value;
  if (
    !isBoundedText(path, 4096) ||
    path.includes("\0") ||
    !isBoundedText(message, 65_536) ||
    message.includes("\0")
  )
    return;
  const request: WorktreeCommitRequest = { path, message };
  for (const key of ["all", "signoff"] as const) {
    if (!Object.hasOwn(value, key)) continue;
    if (typeof value[key] !== "boolean") return;
    request[key] = value[key];
  }
  const { files, branch, digests } = value;
  if (Object.hasOwn(value, "files")) {
    if (!isClosedArray(files, 100_000, isRepositoryRelativePath) || !files.length || request.all)
      return;
    request.files = files;
  }
  if (Object.hasOwn(value, "branch")) {
    if (!isRef(branch)) return;
    request.branch = branch;
  }
  if (Object.hasOwn(value, "digests")) {
    if (!request.files || !digests || typeof digests !== "object" || Array.isArray(digests)) return;
    const keys = Object.keys(digests);
    if (keys.length > 100_000 || !isPlainClosedRecord(digests, keys)) return;
    const parsed: Record<string, string> = Object.create(null);
    for (const key of keys) {
      const digest = (digests as Record<string, unknown>)[key];
      if (
        !isRepositoryRelativePath(key) ||
        typeof digest !== "string" ||
        !/^(?:[0-9a-f]{64}|deleted|dir)$/.test(digest)
      )
        return;
      parsed[key] = digest;
    }
    request.digests = parsed;
  }
  return request;
}

export type WorktreeCreateRequest = {
  repoRoot: string;
  branch: string;
  baseRef?: string;
  taskTitle?: string;
  runId?: string;
  sparsePaths?: string[];
  copyCaches?: boolean;
};

/**
 * What a new worktree needs, kept beside the factory's configuration. The workspace daemon reads
 * it. It is not a factory document, so whatever reads those leaves it out.
 */
export const WORKTREE_CONFIG_FILE = "worktree.yaml";
/** `rel` is relative to `.factory/`. Case differs on a disk that ignores it. */
export const isWorktreeConfigFile = (rel: string): boolean =>
  rel.toLowerCase() === WORKTREE_CONFIG_FILE;

export type WorktreeHookConfig = {
  postCreate?: string[];
  preRemove?: string[];
  envCopy?: string[];
  sharedCaches?: { path: string; strategy?: "cow" | "symlink" | "copy" }[];
};

export type WorktreeGitStatusView = {
  branch: string;
  ahead: number;
  behind: number;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  pr?: { number: number; url: string; state?: string };
};

function isRef(value: unknown): value is string {
  return (
    isBoundedText(value, 512) &&
    value !== "@" &&
    !value.startsWith("-") &&
    !value.includes("..") &&
    !value.includes("@{") &&
    !value.endsWith(".") &&
    !/[\s~^:?*[\\]/.test(value) &&
    !Array.from(value).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) &&
    value.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"))
  );
}

function isSparsePath(value: unknown): value is string {
  return isRepositoryRelativePath(value) && !value.startsWith("-") && !/[\r\n]/.test(value);
}

/** Validate input syntax here. The daemon must authorize and resolve the repo root locally. */
export function parseWorktreeCreateRequest(value: unknown): WorktreeCreateRequest | undefined {
  if (
    !isPlainClosedRecord(
      value,
      ["repoRoot", "branch"],
      ["baseRef", "taskTitle", "runId", "sparsePaths", "copyCaches"],
    )
  )
    return;
  const { repoRoot, branch } = value;
  if (
    !isBoundedText(repoRoot, 4096) ||
    !/^(?:\/|[A-Za-z]:[\\/])/.test(repoRoot) ||
    /[\r\n]/.test(repoRoot) ||
    repoRoot.includes("\0") ||
    repoRoot.split(/[\\/]/).includes("..") ||
    !isRef(branch) ||
    branch === "HEAD"
  )
    return;
  const result: WorktreeCreateRequest = { repoRoot, branch };
  if (Object.hasOwn(value, "baseRef")) {
    if (!isRef(value.baseRef)) return;
    result.baseRef = value.baseRef;
  }
  if (Object.hasOwn(value, "taskTitle")) {
    if (!isBoundedText(value.taskTitle, 512)) return;
    result.taskTitle = value.taskTitle;
  }
  if (Object.hasOwn(value, "runId")) {
    if (!isRunId(value.runId)) return;
    result.runId = value.runId;
  }
  if (Object.hasOwn(value, "sparsePaths")) {
    if (!isClosedArray(value.sparsePaths, 256, isSparsePath)) return;
    result.sparsePaths = value.sparsePaths;
  }
  if (Object.hasOwn(value, "copyCaches")) {
    if (typeof value.copyCaches !== "boolean") return;
    result.copyCaches = value.copyCaches;
  }
  return result;
}

export type SessionVaultQuery = {
  q: string;
  harness?: string;
  repo?: string;
  limit?: number;
  cursor?: string;
};

export type SessionVaultHit = {
  id: string;
  source: "run" | "pty" | "context";
  title: string;
  snippet: string;
  harness?: string;
  repo?: string;
  runId?: string;
  sessionId?: string;
  updatedAt: string;
};

export type DesignModeElementPayload = {
  url: string;
  selector: string;
  tagName: string;
  textExcerpt?: string;
  htmlSnippet: string;
  computedStyles: Record<string, string>;
  boundingBox: { x: number; y: number; width: number; height: number };
  screenshotPngBase64?: string;
  annotationNote?: string;
};

function isStyles(styles: unknown): styles is Record<string, string> {
  if (!styles || typeof styles !== "object") return false;
  const keys = Object.keys(styles);
  if (keys.length > 512 || !isPlainClosedRecord(styles, keys)) return false;
  return keys.every(
    (key) =>
      isBoundedText(key, 128) &&
      !Object.hasOwn(Object.prototype, key) &&
      typeof styles[key] === "string" &&
      styles[key].length <= 4096,
  );
}

function isBox(box: unknown): box is DesignModeElementPayload["boundingBox"] {
  if (!isPlainClosedRecord(box, ["x", "y", "width", "height"])) return false;
  return (
    Object.values(box).every(Number.isFinite) &&
    typeof box.width === "number" &&
    box.width >= 0 &&
    typeof box.height === "number" &&
    box.height >= 0
  );
}

function isScreenshot(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 8_388_608 &&
    value.length % 4 === 0 &&
    value.startsWith("iVBORw0KGgo") &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(value)
  );
}

export function parseDesignModeElementPayload(
  value: unknown,
): DesignModeElementPayload | undefined {
  if (
    !isPlainClosedRecord(
      value,
      ["url", "selector", "tagName", "htmlSnippet", "computedStyles", "boundingBox"],
      ["textExcerpt", "screenshotPngBase64", "annotationNote"],
    )
  )
    return;
  const { url, selector, tagName, htmlSnippet, computedStyles, boundingBox } = value;
  if (
    !isBoundedText(url, 8192) ||
    !/^https?:\/\//.test(url) ||
    /[\s\\]/.test(url) ||
    !URL.canParse(url) ||
    !isBoundedText(selector, 4096) ||
    !isBoundedText(tagName, 128) ||
    !/^[A-Za-z][A-Za-z0-9:._-]*$/.test(tagName) ||
    !isBoundedText(htmlSnippet, 65_536) ||
    !isStyles(computedStyles) ||
    !isBox(boundingBox)
  )
    return;
  const parsed = new URL(url);
  if (parsed.username || parsed.password) return;
  const result: DesignModeElementPayload = {
    url,
    selector,
    tagName,
    htmlSnippet,
    computedStyles,
    boundingBox,
  };
  if (Object.hasOwn(value, "textExcerpt")) {
    if (typeof value.textExcerpt !== "string" || value.textExcerpt.length > 4096) return;
    result.textExcerpt = value.textExcerpt;
  }
  if (Object.hasOwn(value, "annotationNote")) {
    if (!isBoundedText(value.annotationNote, 4000)) return;
    result.annotationNote = value.annotationNote;
  }
  if (Object.hasOwn(value, "screenshotPngBase64")) {
    if (!isScreenshot(value.screenshotPngBase64)) return;
    result.screenshotPngBase64 = value.screenshotPngBase64;
  }
  return result;
}
