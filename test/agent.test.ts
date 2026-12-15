// The agent loop with Claude mocked: checks the plumbing (tool calls executed,
// results fed back, final text returned), not the model's judgment.
import { beforeEach, describe, expect, it, vi } from "vitest";

const create = vi.fn();
let failWith: Error | null = null;
vi.mock("../src/agent/llm.js", () => ({
  anthropic: {
    beta: {
      messages: {
        create: async (...args: unknown[]) => {
          if (failWith) throw failWith;
          return create(...args);
        },
      },
    },
  },
  MODEL: "test-model",
  textOf: (m: { content: { type: string; text?: string }[] }) =>
    m.content.filter((b) => b.type === "text").map((b) => b.text).join(""),
}));

const { buildContext, runAgent } = await import("../src/agent/agent.js");
const { getMember, getProject } = await import("../src/projects.js");
const { getTask } = await import("../src/tasks/repo.js");
const { createRound } = await import("../src/scheduler/checkins.js");
const { GAURAV, CHAT, iso, MON_1030, setup } = await import("./fixtures.js");

function input(db: ReturnType<typeof setup>, text: string) {
  return {
    db,
    project: getProject(db, CHAT)!,
    actor: { userId: GAURAV, isLead: false },
    speaker: getMember(db, CHAT, GAURAV)!,
    text,
    channel: "group" as const,
    now: MON_1030,
    source: { chatId: CHAT, messageId: 42 },
  };
}

beforeEach(() => {
  create.mockReset();
  failWith = null;
});

describe("agent loop", () => {
  it("executes tool calls, returns results to Claude, and replies with its final text", async () => {
    const db = setup();
    create
      .mockResolvedValueOnce({
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "t1", name: "create_task", input: { title: "Build login", assignee: "me", due: "2026-12-18" } }],
      })
      .mockResolvedValueOnce({ stop_reason: "end_turn", content: [{ type: "text", text: "Created #1 Build login for you, due Fri." }] });

    const res = await runAgent(input(db, "I'll build the login page by Friday"));
    expect(res).toEqual({ reply: "Created #1 Build login for you, due Fri.", mutated: true, steps: 2, toolCalls: 1 });
    expect(getTask(db, CHAT, 1)).toMatchObject({ assignee_id: GAURAV, title: "Build login" });

    const second = create.mock.calls[1]![0];
    expect(second.messages).toHaveLength(3);
    expect(second.messages[2].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "t1", is_error: false });
    expect(second.output_config).toEqual({ effort: "low" });
  });

  it("feeds tool errors back so the model can ask a question", async () => {
    const db = setup();
    create
      .mockResolvedValueOnce({
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "t1", name: "create_task", input: { title: "X", assignee: "Zed" } }],
      })
      .mockResolvedValueOnce({ stop_reason: "end_turn", content: [{ type: "text", text: "Who is Zed? What's their @username?" }] });
    const res = await runAgent(input(db, "Zed will do X"));
    expect(res.mutated).toBe(false);
    expect(create.mock.calls[1]![0].messages[2].content[0].is_error).toBe(true);
  });

  it("stops after the step limit instead of looping forever", async () => {
    const db = setup();
    create.mockResolvedValue({
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "t", name: "list_tasks", input: { scope: "open" } }],
    });
    const res = await runAgent(input(db, "loop"));
    expect(res.steps).toBe(6);
    expect(create).toHaveBeenCalledTimes(6);
  });

  it("propagates API failures so the bot can fall back to commands", async () => {
    const db = setup();
    failWith = new Error("overloaded");
    await expect(runAgent(input(db, "hi"))).rejects.toThrow("overloaded");
  });
});

describe("agent context", () => {
  it("includes local time, members, open tasks and the speaker's open check-in", async () => {
    const db = setup();
    create
      .mockResolvedValueOnce({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "a", name: "create_task", input: { title: "Login", assignee: "gaurav" } }] })
      .mockResolvedValueOnce({ stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] });
    await runAgent(input(db, "x"));
    createRound(db, CHAT, GAURAV, "dm", [{ taskId: 1, reason: "stale" }], iso(MON_1030));
    const text = buildContext(input(db, "y"));
    expect(text).toContain("Now: Mon 14 Dec, 10:30 (Asia/Kolkata). Today's date: 2026-12-14.");
    expect(text).toContain("Gaurav Verma (@gaurav) (user 2)");
    expect(text).toContain('#1 "Login" [todo]');
    expect(text).toContain("open check-in");
  });
});
