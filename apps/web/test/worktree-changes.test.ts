import type { WorktreeChange, WorktreeChangesView } from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChangesPane } from "../src/workspace/ChangesPane.tsx";
import { diffLinesOf } from "../src/workspace/diff-model.ts";
import { demoHost } from "../src/workspace/host.ts";
import {
  canStage,
  commitLock,
  hunksOf,
  isNested,
  prLock,
  pushLock,
  titleFor,
} from "../src/workspace/worktree-changes.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const staged: WorktreeChange = { path: "sum.js", staged: "modified" };
const view = (over: Partial<WorktreeChangesView> = {}): WorktreeChangesView => ({
  path: "/w",
  branch: "fix/total",
  headSha: A,
  tree: B,
  files: [staged],
  operation: null,
  publish: { remote: "origin", pushedSha: null, ahead: 0, behind: 0 },
  ...over,
});
const at = (pushedSha: string, ahead = 0, behind = 0) =>
  view({ publish: { remote: "fork", pushedSha, ahead, behind } });

describe("a worktree's changes", () => {
  it("says what a commit still needs", () => {
    expect(commitLock(view(), "Fix")).toBeUndefined();
    expect(commitLock(view(), " ")).toContain("message");
    expect(commitLock(view({ files: [{ path: "a", unstaged: "added" }] }), "Fix")).toContain(
      "Choose the files",
    );
    const conflict: WorktreeChange = { path: "a", conflicted: true };
    expect(commitLock(view({ files: [staged, conflict], tree: null }), "Fix")).toContain(
      "conflicts",
    );
    expect(commitLock(view({ operation: "rebase" }), "Fix")).toContain("Finish the rebase");
    expect(commitLock(view({ branch: null }), "Fix")).toContain("branch");
    expect(canStage(staged)).toBe(true);
    expect(canStage(conflict)).toBe(false);
    for (const path of [":(glob)*", "a\nb"])
      expect(canStage({ path, unstaged: "added" })).toBe(false);
    expect(isNested({ path: "vendor/other/" })).toBe(true);
    expect(canStage({ path: "vendor/other/", unstaged: "added" })).toBe(false);
  });

  it("says what a push and a pull request still need", () => {
    expect(pushLock(view())).toBeUndefined();
    expect(pushLock(at(A))).toBe("Everything is pushed.");
    expect(pushLock(at(B, 1))).toBeUndefined();
    expect(pushLock(at(B, 1, 1))).toContain("on fork has commits");
    expect(pushLock(view({ publish: null }))).toContain("no remote");
    expect(pushLock(view({ headSha: null, publish: null }))).toContain("Commit something");
    expect(pushLock(view({ branch: "main", publish: null }))).toContain("Create a worktree");

    expect(prLock(view())).toBe("Push the branch first.");
    expect(prLock(at(B, 1))).toBe("Push the branch first.");
    expect(prLock(at(A))).toBeUndefined();
    expect(prLock(view({ branch: "main", publish: null }))).toContain("worktree");

    expect(titleFor("fix/login-redirect", "")).toBe("Fix login redirect");
    expect(titleFor("fix/x", "Fix total\n\nWhy")).toBe("Fix total");
  });

  it("shows every part of a file's diff, and its own text as text", () => {
    const became = [
      "diff --git a/link b/link",
      "deleted file mode 100644",
      "--- a/link",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-file",
      "diff --git a/link b/link",
      "new file mode 120000",
      "--- /dev/null",
      "+++ b/link",
      "@@ -0,0 +1 @@",
      "+one\rdiff --git a/x b/x",
      "+--- a/x",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    expect(diffLinesOf(hunksOf(became)).map((l) => `${l.kind} ${l.text}`)).toEqual([
      "hunk @@ -1 +0,0 @@",
      "del file",
      "hunk @@ -0,0 +1 @@",
      "add one\rdiff --git a/x b/x",
      "add --- a/x",
    ]);
    expect(hunksOf("diff --git a/x b/x\nold mode 100644\nnew mode 100755\n")).toBe("");
  });

  it("starts by reading the folder", () => {
    const html = renderToStaticMarkup(
      createElement(ChangesPane, { host: demoHost(), path: "/w", activity: "", onChanged() {} }),
    );
    expect(html).toContain("Reading the changes");
  });
});
