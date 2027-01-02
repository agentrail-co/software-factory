import type { WorktreeGitStatusView } from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChangesPane, loadChanges } from "../src/workspace/ChangesPane.tsx";
import type { DaemonCall } from "../src/workspace/desktop.ts";
import { demoHost, type WorkspaceHost } from "../src/workspace/host.ts";
import {
  changedFiles,
  commitLock,
  pathsOf,
  prLock,
  pushLock,
  titleFor,
} from "../src/workspace/worktree-changes.ts";

const status = (over: Partial<WorktreeGitStatusView> = {}): WorktreeGitStatusView => ({
  branch: "fix/total",
  ahead: 0,
  behind: 0,
  staged: 0,
  unstaged: 0,
  untracked: 0,
  conflicted: 0,
  ...over,
});

const edit = `diff --git a/sum.js b/sum.js
index 1..2 100644
--- a/sum.js
+++ b/sum.js
@@ -1,2 +1,2 @@
-a - b
+a + b
 diff --git a/not b/a-header
`;
const added = `diff --git a/new dir/a b.txt b/new dir/a b.txt
new file mode 100644
--- /dev/null
+++ b/new dir/a b.txt\t
@@ -0,0 +1 @@
+--- not a header
`;
const moved = `diff --git a/old.js b/new.js
similarity index 100%
rename from old.js
rename to new.js
`;
const gone = `diff --git a/x.js b/x.js
deleted file mode 100644
--- a/x.js
+++ /dev/null
@@ -1 +0,0 @@
-x
`;
const binary = `diff --git a/a b/pic.png b/a b/pic.png
index 1..2 100644
Binary files a/a b/pic.png and b/a b/pic.png differ
`;
const quoted = `diff --git "a/tab\\there\\303\\251.txt" "b/tab\\there\\303\\251.txt"
old mode 100644
new mode 100755
`;
const conflict = `diff --cc both.js
index 1,2..0
--- a/both.js
+++ b/both.js
@@@ -1,1 -1,1 +1,5 @@@
++<<<<<<< HEAD
`;

describe("a worktree's changes", () => {
  it("reads every kind of change, and never a file's own text as a header", () => {
    const files = changedFiles("", edit + added + moved + gone + binary + quoted + conflict);
    expect(files.map((f) => [f.path, f.kind, f.unstaged?.added, f.unstaged?.removed])).toEqual([
      ["a b/pic.png", "modified", 0, 0],
      ["both.js", "conflicted", 0, 0],
      ["new dir/a b.txt", "added", 1, 0],
      ["new.js", "renamed", 0, 0],
      ["sum.js", "modified", 1, 1],
      ["tab\thereé.txt", "modified", 0, 0],
      ["x.js", "deleted", 0, 1],
    ]);
    const rename = files.find((f) => f.kind === "renamed");
    expect(rename && pathsOf(rename)).toEqual(["old.js", "new.js"]);
    expect(changedFiles("", "")).toEqual([]);
  });

  it("keeps what is staged apart from what changed since", () => {
    const [file] = changedFiles(added, added.replace("/dev/null", "a/new dir/a b.txt"));
    expect(file).toMatchObject({ kind: "added", staged: { added: 1 }, unstaged: { added: 1 } });
    expect(changedFiles(gone, added.replaceAll("new dir/a b.txt", "x.js"))).toMatchObject([
      { path: "x.js", kind: "modified" },
    ]);
  });

  it("says what each step still needs", () => {
    const staged = changedFiles(edit, "");
    expect(commitLock(status(), staged, "Fix")).toBeUndefined();
    expect(commitLock(status(), staged, " ")).toContain("message");
    expect(commitLock(status(), changedFiles("", edit), "Fix")).toContain("Choose the files");
    expect(commitLock(status({ conflicted: 1 }), staged, "Fix")).toContain("conflicts");
    expect(commitLock(status({ branch: "(detached)" }), staged, "Fix")).toContain("branch");

    expect(pushLock(status())).toBeUndefined();
    const upstream = "origin/fix/total";
    expect(pushLock(status({ upstream }))).toBe("Everything is pushed.");
    expect(pushLock(status({ upstream, ahead: 1 }))).toBeUndefined();
    expect(pushLock(status({ upstream, ahead: 1, behind: 1 }))).toContain("Pull them in");
    expect(pushLock(status({ branch: "main" }))).toContain("Create a worktree");
    // Made from origin/main, and tracking it: neither pushed nor behind anything of its own
    const fresh = status({ upstream: "origin/main", ahead: 1, behind: 4 });
    expect(pushLock(fresh)).toBeUndefined();
    expect(pushLock(status({ upstream: "origin/main" }))).toBeUndefined();
    expect(prLock(fresh)).toBe("Push the branch first.");

    expect(prLock(status())).toBe("Push the branch first.");
    expect(prLock(status({ upstream, ahead: 1 }))).toBe("Push the branch first.");
    expect(prLock(status({ upstream }))).toBeUndefined();
    expect(prLock(status({ branch: "main", upstream: "origin/main" }))).toContain("worktree");

    expect(titleFor("fix/login-redirect", "")).toBe("Fix login redirect");
    expect(titleFor("fix/x", "Fix total\n\nWhy")).toBe("Fix total");
  });

  it("asks for both diffs of one folder, and passes on what went wrong", async () => {
    const calls: DaemonCall[] = [];
    const host = (fail?: string): WorkspaceHost => ({
      ...demoHost(),
      daemon: {
        stream: () => () => {},
        call: async (call) => {
          calls.push(call);
          if (call.op === fail) return { ok: false, error: "no", status: 409 };
          if (call.op === "worktrees.status") return { ok: true, value: { status: status() } };
          const unifiedDiff = call.op === "worktrees.diff" && call.staged ? edit : added;
          return { ok: true, value: { path: "/w", unifiedDiff, truncated: false } };
        },
      },
    });
    const loaded = await loadChanges(host(), "/w");
    expect(loaded.ok && loaded.value.files.map((f) => f.path)).toEqual([
      "new dir/a b.txt",
      "sum.js",
    ]);
    expect(loaded.ok && loaded.value.stagedDiff).toBe(edit);
    expect(calls.every((c) => "path" in c && c.path === "/w")).toBe(true);
    expect(await loadChanges(host("worktrees.diff"), "/w")).toMatchObject({ ok: false });
    const html = renderToStaticMarkup(
      createElement(ChangesPane, { host: host(), path: "/w", activity: "", onChanged() {} }),
    );
    expect(html).toContain("Reading the changes");
  });
});
