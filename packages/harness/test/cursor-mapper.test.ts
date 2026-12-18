import { describe, expect, it } from "vitest";
import { createCursorStreamJsonMapper, cursorUsage } from "../src/index.ts";

const session = "c0a1b2c3-d4e5-4678-9abc-def012345678";

function textDelta(text: string, at: number) {
  return {
    type: "assistant",
    timestamp_ms: at,
    message: { role: "assistant", content: [{ type: "text", text }] },
    session_id: session,
  };
}

describe("Cursor stream-json mapper", () => {
  it("reuses one message id for contiguous deltas and the result that replaces them", () => {
    const mapper = createCursorStreamJsonMapper();
    const first = mapper.map(textDelta("Hel", 1));
    const second = mapper.map(textDelta("lo", 2));
    const done = mapper.map({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Hello",
      session_id: session,
      usage: { inputTokens: 3, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    expect(first.events).toEqual([
      { type: "message.delta", messageId: "assistant#1", channel: "text", text: "Hel" },
    ]);
    expect(second.events).toEqual([
      { type: "message.delta", messageId: "assistant#1", channel: "text", text: "lo" },
    ]);
    expect(done.events).toEqual([
      { type: "message.completed", messageId: "assistant#1", channel: "text", text: "Hello" },
    ]);
    expect(done.terminal?.usage).toMatchObject({ inputTokens: 3, outputTokens: 1 });
  });

  it("starts a new message after a tool call and keeps a result that is not already shown", () => {
    const mapper = createCursorStreamJsonMapper();
    mapper.map(textDelta("I'll edit the file. ", 1));
    const tool = mapper.map({
      type: "tool_call",
      subtype: "started",
      call_id: "toolu_edit_1",
      tool_call: { editToolCall: { args: { path: "src/slug.ts" } } },
      session_id: session,
    });
    const after = mapper.map(textDelta("Done.", 2));
    const done = mapper.map({
      type: "result",
      subtype: "success",
      result: "Added slugify.",
      session_id: session,
    });
    expect(tool.events.map((event) => event.type)).toEqual(["message.completed", "tool.started"]);
    expect(tool.events[0]).toMatchObject({
      messageId: "assistant#1",
      text: "I'll edit the file. ",
    });
    expect(after.events[0]).toMatchObject({ messageId: "assistant#2", text: "Done." });
    expect(
      done.events.map((event) => ("messageId" in event ? event.messageId : event.type)),
    ).toEqual(["assistant#2", "assistant#3"]);
    expect(done.events[1]).toMatchObject({ text: "Added slugify." });
  });

  it("treats a rejected MCP call as a denial and keeps its reason", () => {
    const mapper = createCursorStreamJsonMapper();
    const started = mapper.map({
      type: "tool_call",
      subtype: "started",
      call_id: "toolu_mcp_1",
      tool_call: {
        mcpToolCall: { args: { server: "factory", tool: "ask", question: "Which name?" } },
      },
    });
    const completed = mapper.map({
      type: "tool_call",
      subtype: "completed",
      call_id: "toolu_mcp_1",
      tool_call: {
        mcpToolCall: {
          args: { server: "factory", tool: "ask" },
          result: { rejected: { reason: "needs approval" } },
        },
      },
    });
    expect(started.events[0]).toMatchObject({ type: "tool.started", name: "mcp__factory__ask" });
    expect(completed.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "tool.completed",
          status: "denied",
          output: "needs approval",
        }),
        expect.objectContaining({
          type: "permission.requested",
          resolution: { decision: "deny", decidedBy: "harness", reason: "needs approval" },
        }),
      ]),
    );
  });

  it("marks an edit as an add only when the diff creates the file", () => {
    const mapper = createCursorStreamJsonMapper();
    const created = mapper.map({
      type: "tool_call",
      subtype: "completed",
      call_id: "toolu_new",
      tool_call: {
        editToolCall: {
          args: { path: "count.txt" },
          result: {
            success: {
              path: "count.txt",
              linesAdded: 1,
              linesRemoved: 1,
              diffString: "--- /dev/null\n+++ count.txt\n+1\n",
            },
          },
        },
      },
    });
    const edited = mapper.map({
      type: "tool_call",
      subtype: "completed",
      call_id: "toolu_old",
      tool_call: {
        editToolCall: {
          args: { path: "count.txt" },
          result: {
            success: {
              path: "count.txt",
              linesAdded: 1,
              linesRemoved: 0,
              diffString: "+2\n",
            },
          },
        },
      },
    });
    expect(created.events.find((event) => event.type === "file.changed")).toMatchObject({
      kind: "add",
    });
    expect(edited.events.find((event) => event.type === "file.changed")).toMatchObject({
      kind: "update",
    });
  });

  it("reads camelCase usage and still accepts snake_case", () => {
    expect(
      cursorUsage({
        inputTokens: 10,
        outputTokens: 4,
        cacheReadTokens: 2,
        cacheWriteTokens: 1,
        reasoningTokens: 3,
      }),
    ).toEqual({
      inputTokens: 13,
      outputTokens: 4,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      reasoningTokens: 3,
    });
    expect(cursorUsage({ input_tokens: 5, output_tokens: 1 })).toMatchObject({
      inputTokens: 5,
      outputTokens: 1,
    });
  });
});
