import { describe, expect, it } from "vitest";
import { upsertMember } from "../src/projects.js";
import { createTask, getTask, listTasks, undoLastChange, updateTask } from "../src/tasks/repo.js";
import { gaurav, GAURAV, CHAT, iso, lead, MON_1030, ravi, setup } from "./fixtures.js";

const T0 = iso(MON_1030);
const T1 = iso(MON_1030, 0.1);
const T2 = iso(MON_1030, 0.2);

function events(db: ReturnType<typeof setup>, taskId: number) {
  return db.prepare("SELECT kind, actor_id, payload, source_message_id FROM task_events WHERE task_id = ? ORDER BY id").all(taskId) as {
    kind: string;
    actor_id: number | null;
    payload: string;
    source_message_id: number | null;
  }[];
}

describe("task repo", () => {
  it("creates a task and logs who did it and from which message", () => {
    const db = setup();
    const t = createTask(db, { chatId: CHAT, title: "  Build login  ", assigneeId: GAURAV, priority: "high" }, lead, T0, {
      chatId: CHAT,
      messageId: 77,
    });
    expect(t).toMatchObject({ title: "Build login", assignee_id: GAURAV, status: "todo", priority: "high", version: 1 });
    const ev = events(db, t.id);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ kind: "created", actor_id: 1, source_message_id: 77 });
  });

  it("records only changed fields and bumps version + last_update_at", () => {
    const db = setup();
    const t = createTask(db, { chatId: CHAT, title: "A", assigneeId: GAURAV }, lead, T0);
    const u = updateTask(db, CHAT, t.id, { status: "in_progress", priority: "normal" }, gaurav, T1);
    expect(u).toMatchObject({ status: "in_progress", version: 2, last_update_at: T1 });
    const payload = JSON.parse(events(db, t.id)[1]!.payload);
    expect(payload.before).toEqual({ status: "todo" });
    expect(payload.after).toEqual({ status: "in_progress" });
  });

  it("a progress note counts as an update even without field changes", () => {
    const db = setup();
    const t = createTask(db, { chatId: CHAT, title: "A", assigneeId: GAURAV }, lead, T0);
    const u = updateTask(db, CHAT, t.id, { note: "halfway, PR up" }, gaurav, T1);
    expect(u.last_update_at).toBe(T1);
    expect(events(db, t.id)[1]!.kind).toBe("note");
  });

  it("only the assignee or lead can close someone's task (claims become notes)", () => {
    const db = setup();
    const t = createTask(db, { chatId: CHAT, title: "A", assigneeId: GAURAV }, lead, T0);
    expect(() => updateTask(db, CHAT, t.id, { status: "done" }, ravi, T1)).toThrow(/assignee or the lead/);
    expect(updateTask(db, CHAT, t.id, { status: "done" }, gaurav, T1).status).toBe("done");
  });

  it("anyone can close an unassigned task", () => {
    const db = setup();
    const t = createTask(db, { chatId: CHAT, title: "A" }, lead, T0);
    expect(updateTask(db, CHAT, t.id, { status: "done" }, ravi, T1).status).toBe("done");
  });

  it("high-priority done needs evidence, except from the lead", () => {
    const db = setup();
    const t = createTask(db, { chatId: CHAT, title: "A", assigneeId: GAURAV, priority: "high" }, lead, T0);
    expect(() => updateTask(db, CHAT, t.id, { status: "done" }, gaurav, T1)).toThrowError(
      expect.objectContaining({ code: "needs_evidence" }),
    );
    expect(updateTask(db, CHAT, t.id, { status: "done", evidence: "https://github.com/x/pull/3" }, gaurav, T1).status).toBe("done");
    const t2 = createTask(db, { chatId: CHAT, title: "B", assigneeId: GAURAV, priority: "high" }, lead, T0);
    expect(updateTask(db, CHAT, t2.id, { status: "done" }, lead, T1).status).toBe("done");
  });

  it("clears blocked_reason when unblocked", () => {
    const db = setup();
    const t = createTask(db, { chatId: CHAT, title: "A", assigneeId: GAURAV }, lead, T0);
    updateTask(db, CHAT, t.id, { status: "blocked", blockedReason: "API keys" }, gaurav, T1);
    expect(getTask(db, CHAT, t.id)!.blocked_reason).toBe("API keys");
    expect(updateTask(db, CHAT, t.id, { status: "in_progress" }, gaurav, T2).blocked_reason).toBeNull();
  });

  it("refuses tasks from another project", () => {
    const db = setup();
    const t = createTask(db, { chatId: CHAT, title: "A" }, lead, T0);
    expect(() => updateTask(db, -999, t.id, { status: "done" }, lead, T1)).toThrowError(expect.objectContaining({ code: "not_found" }));
  });

  describe("undo", () => {
    it("reverts the actor's last update", () => {
      const db = setup();
      const t = createTask(db, { chatId: CHAT, title: "A", assigneeId: GAURAV }, lead, T0);
      updateTask(db, CHAT, t.id, { status: "blocked", blockedReason: "keys" }, gaurav, T1);
      const r = undoLastChange(db, CHAT, gaurav, T2);
      expect(r.task).toMatchObject({ status: "todo", blocked_reason: null });
    });

    it("undoing a creation cancels the task", () => {
      const db = setup();
      const t = createTask(db, { chatId: CHAT, title: "Oops" }, gaurav, T0);
      undoLastChange(db, CHAT, gaurav, T1);
      expect(getTask(db, CHAT, t.id)!.status).toBe("cancelled");
    });

    it("won't clobber a later change by someone else", () => {
      const db = setup();
      const t = createTask(db, { chatId: CHAT, title: "A", assigneeId: GAURAV }, lead, T0);
      updateTask(db, CHAT, t.id, { dueAt: iso(MON_1030, 48) }, gaurav, T1);
      updateTask(db, CHAT, t.id, { priority: "high" }, lead, T2);
      expect(() => undoLastChange(db, CHAT, gaurav, T2)).toThrowError(expect.objectContaining({ code: "conflict" }));
    });

    it("only undoes within the window, and never twice", () => {
      const db = setup();
      createTask(db, { chatId: CHAT, title: "A" }, gaurav, T0);
      expect(() => undoLastChange(db, CHAT, gaurav, iso(MON_1030, 2))).toThrowError(expect.objectContaining({ code: "nothing_to_undo" }));
      undoLastChange(db, CHAT, gaurav, T1);
      expect(() => undoLastChange(db, CHAT, gaurav, T1)).toThrowError(expect.objectContaining({ code: "nothing_to_undo" }));
    });
  });

  it("attaches tasks assigned to an unseen @username when that person shows up", () => {
    const db = setup();
    const t = createTask(db, { chatId: CHAT, title: "A", assigneeUsername: "meera" }, lead, T0);
    expect(t.assignee_id).toBeNull();
    upsertMember(db, CHAT, { id: 9, first_name: "Meera", username: "Meera" }, T1);
    expect(getTask(db, CHAT, t.id)).toMatchObject({ assignee_id: 9, assignee_username: null });
  });

  it("lists open tasks by priority then due date", () => {
    const db = setup();
    createTask(db, { chatId: CHAT, title: "low", priority: "low" }, lead, T0);
    createTask(db, { chatId: CHAT, title: "late", dueAt: iso(MON_1030, 50) }, lead, T0);
    createTask(db, { chatId: CHAT, title: "soon", dueAt: iso(MON_1030, 5) }, lead, T0);
    createTask(db, { chatId: CHAT, title: "high", priority: "high" }, lead, T0);
    expect(listTasks(db, CHAT).map((t) => t.title)).toEqual(["high", "soon", "late", "low"]);
  });
});
