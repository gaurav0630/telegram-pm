// The agent's tools, exercised exactly as Claude would call them (no LLM needed).
import { describe, expect, it } from "vitest";
import { executeTool, type ToolContext } from "../src/agent/tools.js";
import { findMember, listMembers, upsertMember } from "../src/projects.js";
import { getTask } from "../src/tasks/repo.js";
import { gaurav, GAURAV, CHAT, iso, lead, MON_1030, ravi, RAVI, setup, TZ } from "./fixtures.js";

function ctx(db: ReturnType<typeof setup>, actor = lead): ToolContext {
  return { db, chatId: CHAT, timezone: TZ, actor, nowIso: iso(MON_1030), source: { chatId: CHAT, messageId: 1 } };
}

describe("agent tools", () => {
  it("create_task resolves names, @usernames and dates", () => {
    const db = setup();
    const out = executeTool("create_task", { title: "Build login", assignee: "gaurav", due: "2026-12-18", priority: "high" }, ctx(db));
    expect(out).toMatchObject({ isError: false, mutated: true });
    expect(getTask(db, CHAT, 1)).toMatchObject({ assignee_id: GAURAV, due_at: "2026-12-18T12:30:00.000Z", priority: "high" });
  });

  it('"me" means the speaker', () => {
    const db = setup();
    executeTool("create_task", { title: "X", assignee: "me" }, ctx(db, ravi));
    expect(getTask(db, CHAT, 1)!.assignee_id).toBe(RAVI);
  });

  it("an unseen @username is accepted as pending; an unknown bare name is an error to ask about", () => {
    const db = setup();
    expect(executeTool("create_task", { title: "X", assignee: "@meera_d" }, ctx(db)).isError).toBe(false);
    expect(getTask(db, CHAT, 1)).toMatchObject({ assignee_id: null, assignee_username: "meera_d" });
    const out = executeTool("create_task", { title: "Y", assignee: "Zed" }, ctx(db));
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/don't know anyone called "Zed"/);
  });

  it("ambiguous names come back as a question, not a guess", () => {
    const db = setup();
    upsertMember(db, CHAT, { id: 20, first_name: "Gaurav", last_name: "M" }, iso(MON_1030));
    const out = executeTool("create_task", { title: "X", assignee: "gaurav m" }, ctx(db));
    expect(out.isError).toBe(false); // exact display-name match wins
    const out2 = executeTool("create_task", { title: "Y", assignee: "Gau" }, ctx(db));
    expect(out2).toMatchObject({ isError: true });
    expect(out2.text).toMatch(/could be/);
  });

  it("update_task: blocked needs a reason; not_authorized and needs_evidence come back as errors", () => {
    const db = setup();
    executeTool("create_task", { title: "X", assignee: "gaurav", priority: "high" }, ctx(db));
    expect(executeTool("update_task", { task_id: 1, status: "blocked" }, ctx(db, gaurav)).text).toMatch(/blocked_reason/);
    expect(executeTool("update_task", { task_id: 1, status: "done" }, ctx(db, ravi)).text).toMatch(/^not_authorized/);
    expect(executeTool("update_task", { task_id: 1, status: "done" }, ctx(db, gaurav)).text).toMatch(/^needs_evidence/);
    const ok = executeTool("update_task", { task_id: 1, status: "done", evidence: "PR #3 merged" }, ctx(db, gaurav));
    expect(ok).toMatchObject({ isError: false, mutated: true });
  });

  it("rejects malformed input instead of crashing", () => {
    const db = setup();
    expect(executeTool("update_task", { task_id: "one" }, ctx(db)).isError).toBe(true);
    expect(executeTool("create_task", { title: "X", due: "next friday" }, ctx(db)).text).toMatch(/Couldn't read the date/);
    expect(executeTool("nope", {}, ctx(db)).isError).toBe(true);
  });

  it("list_tasks and undo_last_change", () => {
    const db = setup();
    executeTool("create_task", { title: "Alpha" }, ctx(db));
    expect(executeTool("list_tasks", { scope: "open" }, ctx(db)).text).toContain("Alpha");
    expect(executeTool("undo_last_change", {}, ctx(db)).text).toMatch(/cancelled/);
    expect(executeTool("list_tasks", { scope: "open" }, ctx(db)).text).toBe("No matching tasks.");
  });
});

describe("findMember", () => {
  it("matches username, full name, and first-name prefix", () => {
    const db = setup();
    const members = listMembers(db, CHAT);
    expect(findMember(members, "@gaurav")).toMatchObject({ kind: "found" });
    expect(findMember(members, "gaurav verma")).toMatchObject({ kind: "found" });
    expect(findMember(members, "rav")).toMatchObject({ kind: "found" });
    expect(findMember(members, "@GAURAV")).toMatchObject({ kind: "found" });
    expect(findMember(members, "@x")).toEqual({ kind: "unknown" }); // too short to be a Telegram username
  });
});
