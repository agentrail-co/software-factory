import type { DaemonPtySessionView } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import type { DaemonCall } from "../src/workspace/desktop.ts";
import type { WorkspaceHost } from "../src/workspace/host.ts";
import { branchFor, freeBranch, readSetup, startTask, titleOf } from "../src/workspace/task.ts";

describe("task setup and naming", () => {
  it("defaults to Claude Code, Auto permissions, and a new worktree", () => {
    expect(readSetup(null)).toEqual({
      agent: "claude-code",
      permission: "auto",
      place: "worktree",
    });
    expect(readSetup("not json")).toEqual({
      agent: "claude-code",
      permission: "auto",
      place: "worktree",
    });
    expect(
      readSetup(
        JSON.stringify({
          agent: "codex",
          permission: "full_access",
          place: "checkout",
          repo: "/repo",
        }),
      ),
    ).toEqual({
      agent: "codex",
      permission: "full_access",
      place: "checkout",
      repo: "/repo",
    });
  });

  it("names branches from the prompt and avoids collisions", () => {
    expect(titleOf("Fix login bug\nmore details")).toBe("Fix login bug");
    expect(branchFor("Fix OAuth's callback URL")).toBe("agent/fix-oauths-callback-url");
    expect(branchFor("!!!")).toBe("agent/task");
    expect(freeBranch("agent/fix", new Set(["agent/fix", "agent/fix-2"]))).toBe("agent/fix-3");
  });

  it("asks once for repo access, makes a worktree, and starts the agent", async () => {
    const calls: DaemonCall[] = [];
    let allowed = 0;
    const session: DaemonPtySessionView = {
      id: "s_1",
      title: "Fix login",
      repoRoot: "/repo",
      worktreePath: "/repo-wt-2",
      branch: "agent/fix-login-2",
      harness: "claude-code",
      permissionMode: "auto",
      mode: "local_byos",
      status: "running",
      unreadCount: 0,
      cols: 80,
      rows: 24,
      createdAt: "2027-01-01T00:00:00.000Z",
      lastActivityAt: "2027-01-01T00:00:00.000Z",
      queuedPrompts: 0,
    };
    const host: WorkspaceHost = {
      kind: "desktop",
      daemon: {
        async call(call) {
          calls.push(call);
          if (call.op === "worktrees.list") return { ok: true, value: { worktrees: [] } };
          if (call.op === "worktrees.create") {
            if (call.request.branch === "agent/fix-login")
              return { ok: false, error: "branch already exists" };
            return {
              ok: true,
              value: { worktree: { path: "/repo-wt-2", branch: call.request.branch, main: false } },
            };
          }
          if (call.op === "sessions.create") return { ok: true, value: { session } };
          return { ok: false, error: "unexpected" };
        },
        stream: () => () => {},
      },
      repos: {
        list: async () => [],
        add: async () => ({ ok: true, value: { root: "/repo", directLocal: false } }),
        allowDirectLocal: async () => {
          allowed++;
          return { ok: true, value: undefined };
        },
      },
    };

    const res = await startTask(
      host,
      { root: "/repo", directLocal: false },
      { agent: "claude-code", permission: "auto", place: "worktree" },
      "Fix login\nwith tests",
    );
    expect(res).toEqual({ ok: true, value: session });
    expect(allowed).toBe(1);
    expect(calls.map((c) => c.op)).toEqual([
      "worktrees.list",
      "worktrees.create",
      "worktrees.create",
      "sessions.create",
    ]);
    expect(calls[3]).toMatchObject({
      op: "sessions.create",
      profile: "claude-code",
      permissionMode: "auto",
      prompt: "Fix login\nwith tests",
      repoRoot: "/repo",
      worktreePath: "/repo-wt-2",
      mode: "local_byos",
      title: "Fix login",
    });
  });

  it("does not loop on non-collision errors and returns worktreePath when session start fails", async () => {
    let creates = 0;
    const host: WorkspaceHost = {
      kind: "desktop",
      daemon: {
        async call(call) {
          if (call.op === "worktrees.list") return { ok: true, value: { worktrees: [] } };
          if (call.op === "worktrees.create") {
            creates++;
            return { ok: false, error: 'worktree.yaml: unknown key "already exists"' };
          }
          return { ok: false, error: "unexpected" };
        },
        stream: () => () => {},
      },
      repos: {
        list: async () => [],
        add: async () => ({ ok: true, value: { root: "/repo", directLocal: true } }),
        allowDirectLocal: async () => ({ ok: true, value: undefined }),
      },
    };
    const badConfig = await startTask(
      host,
      { root: "/repo", directLocal: true },
      { agent: "claude-code", permission: "auto", place: "worktree" },
      "Example",
    );
    expect(badConfig.ok).toBe(false);
    expect(creates).toBe(1);

    const retryHost: WorkspaceHost = {
      ...host,
      daemon: {
        async call(call) {
          if (call.op === "worktrees.list") return { ok: true, value: { worktrees: [] } };
          if (call.op === "worktrees.create") {
            return {
              ok: true,
              value: { worktree: { path: "/repo-wt-once", branch: "agent/ex", main: false } },
            };
          }
          if (call.op === "sessions.create") return { ok: false, error: "agent failed" };
          return { ok: false, error: "unexpected" };
        },
        stream: () => () => {},
      },
    };
    const failed = await startTask(
      retryHost,
      { root: "/repo", directLocal: true },
      { agent: "claude-code", permission: "auto", place: "worktree" },
      "Ex",
    );
    expect(failed).toEqual({ ok: false, error: "agent failed", worktreePath: "/repo-wt-once" });
  });
});
