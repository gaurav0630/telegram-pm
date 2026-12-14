// Task storage. Every mutation runs in one transaction that also appends a
// task_events row (before/after + which message caused it). That log is what
// lets the agent explain itself, show "done since yesterday", and undo.

import { tx, type Db } from "../db/db.js";
import {
  OPEN_STATUSES,
  type Actor,
  type Priority,
  type Source,
  type Task,
  type TaskStatus,
} from "../domain.js";

export type RepoErrorCode =
  | "not_found"
  | "not_authorized"
  | "needs_evidence"
  | "invalid"
  | "conflict"
  | "nothing_to_undo";

export class RepoError extends Error {
  constructor(public readonly code: RepoErrorCode, message: string) {
    super(message);
    this.name = "RepoError";
  }
}

export interface NewTask {
  chatId: number;
  title: string;
  description?: string | null;
  assigneeId?: number | null;
  assigneeUsername?: string | null;
  dueAt?: string | null;
  priority?: Priority;
  status?: TaskStatus;
}

export interface TaskPatch {
  title?: string;
  description?: string | null;
  status?: TaskStatus;
  assigneeId?: number | null;
  assigneeUsername?: string | null;
  dueAt?: string | null;
  priority?: Priority;
  blockedReason?: string | null;
  note?: string;
  /** Link or short proof accompanying "done" (required for high priority). */
  evidence?: string;
}

/** Fields we snapshot in events and can restore on undo. */
const TRACKED = [
  "title",
  "description",
  "status",
  "assignee_id",
  "assignee_username",
  "due_at",
  "priority",
  "blocked_reason",
] as const;
type Tracked = (typeof TRACKED)[number];
type Snapshot = Partial<Pick<Task, Tracked>>;

export const UNDO_WINDOW_MINUTES = 60;

// ---------- reads ----------

export function getTask(db: Db, chatId: number, id: number): Task | undefined {
  return db.prepare("SELECT * FROM tasks WHERE chat_id = ? AND id = ?").get(chatId, id) as Task | undefined;
}

export function listTasks(
  db: Db,
  chatId: number,
  filter: { statuses?: readonly TaskStatus[]; assigneeId?: number } = {},
): Task[] {
  const statuses = filter.statuses ?? OPEN_STATUSES;
  const marks = statuses.map(() => "?").join(",");
  const params: (number | string)[] = [chatId, ...statuses];
  let sql = `SELECT * FROM tasks WHERE chat_id = ? AND status IN (${marks})`;
  if (filter.assigneeId !== undefined) {
    sql += " AND assignee_id = ?";
    params.push(filter.assigneeId);
  }
  sql += " ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, due_at IS NULL, due_at, id";
  return db.prepare(sql).all(...params) as unknown as Task[];
}

// ---------- permission rules (pure, unit-tested) ----------

/**
 * Who may do what. The point is to not be "lied to" cheaply: anyone can report
 * progress, but closing someone else's task needs the assignee or the lead.
 */
export function checkPermission(task: Task, patch: TaskPatch, actor: Actor): RepoError | null {
  if (actor.userId === null || actor.isLead) return null;
  const isAssignee = task.assignee_id !== null && task.assignee_id === actor.userId;
  const unassigned = task.assignee_id === null && task.assignee_username === null;
  const isCreator = task.created_by === actor.userId;

  if (patch.status === "done" && !(isAssignee || unassigned)) {
    return new RepoError(
      "not_authorized",
      "Only the assignee or the lead can mark this task done. Record what was said as a note and ask the assignee to confirm.",
    );
  }
  if (patch.status === "cancelled" && !(isAssignee || isCreator || unassigned)) {
    return new RepoError("not_authorized", "Only the assignee, the creator or the lead can cancel this task.");
  }
  return null;
}

/** High-priority work isn't closed on a bare "done": ask for a link or a sentence of proof. */
export function needsEvidence(task: Task, patch: TaskPatch, actor: Actor): boolean {
  return (
    patch.status === "done" &&
    task.status !== "done" &&
    task.priority === "high" &&
    !actor.isLead &&
    actor.userId !== null &&
    !(patch.evidence && patch.evidence.trim().length > 0)
  );
}

// ---------- writes ----------

export function createTask(db: Db, input: NewTask, actor: Actor, nowIso: string, source: Source = {}): Task {
  const title = input.title.trim();
  if (!title) throw new RepoError("invalid", "A task needs a title.");
  return tx(db, () => {
    const res = db
      .prepare(
        `INSERT INTO tasks (chat_id, title, description, assignee_id, assignee_username, status, priority,
                            due_at, created_by, created_at, updated_at, last_update_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.chatId,
        title.slice(0, 200),
        input.description ?? null,
        input.assigneeId ?? null,
        input.assigneeId ? null : (input.assigneeUsername ?? null),
        input.status ?? "todo",
        input.priority ?? "normal",
        input.dueAt ?? null,
        actor.userId,
        nowIso,
        nowIso,
        nowIso,
      );
    const task = getTask(db, input.chatId, Number(res.lastInsertRowid))!;
    insertEvent(db, task, actor, "created", { before: {}, after: snapshot(task), version: task.version }, nowIso, source);
    return task;
  });
}

export function updateTask(
  db: Db,
  chatId: number,
  taskId: number,
  patch: TaskPatch,
  actor: Actor,
  nowIso: string,
  source: Source = {},
): Task {
  return tx(db, () => {
    const task = getTask(db, chatId, taskId);
    if (!task) throw new RepoError("not_found", `There is no task #${taskId} in this project.`);

    const denied = checkPermission(task, patch, actor);
    if (denied) throw denied;
    if (needsEvidence(task, patch, actor)) {
      throw new RepoError(
        "needs_evidence",
        `#${task.id} is high priority. Ask for a link (PR, doc, demo) or one line on how it was verified, then pass it as evidence.`,
      );
    }

    const next: Snapshot = {};
    if (patch.title !== undefined && patch.title.trim()) next.title = patch.title.trim().slice(0, 200);
    if (patch.description !== undefined) next.description = patch.description;
    if (patch.priority !== undefined) next.priority = patch.priority;
    if (patch.dueAt !== undefined) next.due_at = patch.dueAt;
    if (patch.assigneeId !== undefined || patch.assigneeUsername !== undefined) {
      next.assignee_id = patch.assigneeId ?? null;
      next.assignee_username = patch.assigneeId ? null : (patch.assigneeUsername ?? null);
    }
    if (patch.status !== undefined) {
      next.status = patch.status;
      if (patch.status !== "blocked") next.blocked_reason = null;
    }
    if (patch.blockedReason !== undefined && (patch.status ?? task.status) === "blocked") {
      next.blocked_reason = patch.blockedReason;
    }

    // Keep only fields that actually change.
    const before: Snapshot = {};
    const after: Snapshot = {};
    for (const key of TRACKED) {
      if (key in next && next[key] !== task[key]) {
        (before as Record<string, unknown>)[key] = task[key];
        (after as Record<string, unknown>)[key] = next[key];
      }
    }
    const note = patch.note?.trim() || undefined;
    const evidence = patch.evidence?.trim() || undefined;
    if (Object.keys(after).length === 0 && !note && !evidence) return task;

    const sets = Object.keys(after).map((k) => `${k} = ?`);
    const values = Object.values(after) as (string | number | null)[];
    // Any human statement about the task counts as a status update: it resets the check-in clock.
    if (actor.userId !== null) {
      sets.push("last_update_at = ?");
      values.push(nowIso);
    }
    sets.push("updated_at = ?", "version = version + 1");
    values.push(nowIso);
    db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ? AND version = ?`).run(
      ...values,
      task.id,
      task.version,
    );
    const updated = getTask(db, chatId, taskId)!;
    const kind = Object.keys(after).length === 0 ? "note" : "updated";
    insertEvent(db, updated, actor, kind, { before, after, note, evidence, version: updated.version }, nowIso, source);
    return updated;
  });
}

/**
 * Revert the actor's most recent change in this project (within the undo window).
 * Refuses if someone else has changed the task since, rather than clobbering them.
 */
export function undoLastChange(db: Db, chatId: number, actor: Actor, nowIso: string, source: Source = {}): {
  task: Task;
  reverted: "created" | "updated";
} {
  return tx(db, () => {
    const cutoff = new Date(new Date(nowIso).getTime() - UNDO_WINDOW_MINUTES * 60_000).toISOString();
    const ev = db
      .prepare(
        `SELECT * FROM task_events
         WHERE chat_id = ? AND actor_id IS ? AND kind IN ('created', 'updated') AND undone_at IS NULL AND created_at >= ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(chatId, actor.userId, cutoff) as
      | { id: number; task_id: number; kind: "created" | "updated"; payload: string }
      | undefined;
    if (!ev) throw new RepoError("nothing_to_undo", `Nothing of yours to undo from the last ${UNDO_WINDOW_MINUTES} minutes.`);

    const payload = JSON.parse(ev.payload) as { before: Snapshot; version: number };
    const task = getTask(db, chatId, ev.task_id)!;
    if (task.version !== payload.version) {
      throw new RepoError("conflict", `#${task.id} was changed again after that, so I won't blindly revert it.`);
    }
    const restore: Snapshot = ev.kind === "created" ? { status: "cancelled" } : payload.before;
    const keys = Object.keys(restore) as Tracked[];
    db.prepare(
      `UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ?, version = version + 1 WHERE id = ?`,
    ).run(...keys.map((k) => restore[k] as string | number | null), nowIso, task.id);
    db.prepare("UPDATE task_events SET undone_at = ? WHERE id = ?").run(nowIso, ev.id);
    const reverted = getTask(db, chatId, task.id)!;
    const after: Snapshot = {};
    for (const k of keys) (after as Record<string, unknown>)[k] = reverted[k];
    insertEvent(db, reverted, actor, "undo", { undid: ev.id, after, version: reverted.version }, nowIso, source);
    return { task: reverted, reverted: ev.kind };
  });
}

/** When an @username we were waiting for finally shows up, attach their pending tasks. */
export function resolvePendingAssignee(db: Db, chatId: number, username: string, userId: number): number {
  return Number(
    db
      .prepare(
        `UPDATE tasks SET assignee_id = ?, assignee_username = NULL, version = version + 1
         WHERE chat_id = ? AND assignee_id IS NULL AND assignee_username = ?`,
      )
      .run(userId, chatId, username.toLowerCase()).changes,
  );
}

// ---------- helpers ----------

function snapshot(task: Task): Snapshot {
  const s: Snapshot = {};
  for (const k of TRACKED) (s as Record<string, unknown>)[k] = task[k];
  return s;
}

function insertEvent(
  db: Db,
  task: Task,
  actor: Actor,
  kind: "created" | "updated" | "note" | "undo",
  payload: object,
  nowIso: string,
  source: Source,
): void {
  db.prepare(
    `INSERT INTO task_events (task_id, chat_id, actor_id, kind, payload, source_chat_id, source_message_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    task.id,
    task.chat_id,
    actor.userId,
    kind,
    JSON.stringify(payload),
    source.chatId ?? null,
    source.messageId ?? null,
    nowIso,
  );
}
