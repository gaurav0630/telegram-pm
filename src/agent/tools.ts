// The agent's hands: tool definitions for Claude plus their executor. Inputs are
// validated with zod; every failure goes back to the model as an error result
// it can react to ("ambiguous name", "needs evidence"...), never a crash.

import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { Db } from "../db/db.js";
import { PRIORITIES, TASK_STATUSES, type Actor, type Source, type Task, type TaskStatus } from "../domain.js";
import { findMember, listMembers, memberLabel } from "../projects.js";
import { createTask, listTasks, RepoError, undoLastChange, updateTask, type TaskPatch } from "../tasks/repo.js";
import { formatLocal, parseDue } from "../time.js";

export interface ToolContext {
  db: Db;
  chatId: number;
  timezone: string;
  actor: Actor;
  nowIso: string;
  source: Source;
}

export interface ToolOutcome {
  text: string;
  isError: boolean;
  mutated: boolean;
}

const assigneeDesc =
  'Who owns it: "@username", a name from the member list, "me" for the speaker, or "none" to unassign.';
const dueDesc =
  'Deadline in the project timezone: "YYYY-MM-DD" (means 18:00 that day) or "YYYY-MM-DDTHH:mm". Use "none" to clear.';

export const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: "create_task",
    description:
      "Create a task. Use when someone commits to, assigns or requests a concrete piece of work. Don't create duplicates of open tasks: update those instead.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short imperative title, e.g. 'Build login page'." },
        assignee: { type: "string", description: assigneeDesc },
        due: { type: "string", description: dueDesc },
        priority: { type: "string", enum: [...PRIORITIES] },
        status: { type: "string", enum: ["todo", "in_progress", "blocked"] },
        description: { type: "string" },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "update_task",
    description:
      "Change a task: status, owner, deadline, priority, title, or add a progress note. Any progress report without a status change is a note.",
    input_schema: {
      type: "object",
      properties: {
        task_id: { type: "integer" },
        status: { type: "string", enum: [...TASK_STATUSES] },
        assignee: { type: "string", description: assigneeDesc },
        due: { type: "string", description: dueDesc },
        priority: { type: "string", enum: [...PRIORITIES] },
        title: { type: "string" },
        blocked_reason: { type: "string", description: "What it is waiting on. Required when status is blocked." },
        note: { type: "string", description: "Progress note in the speaker's words, kept short." },
        evidence: { type: "string", description: "Link or one-line proof given with 'done'." },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_tasks",
    description: "List tasks beyond the open ones already in context, e.g. recently closed tasks.",
    input_schema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["open", "closed", "all"] },
        assignee: { type: "string", description: assigneeDesc },
      },
      required: ["scope"],
      additionalProperties: false,
    },
  },
  {
    name: "undo_last_change",
    description: "Revert the speaker's most recent task change (last hour). Use when they say undo / that's wrong / revert.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
];

const CreateInput = z.object({
  title: z.string().min(1).max(200),
  assignee: z.string().optional(),
  due: z.string().optional(),
  priority: z.enum(PRIORITIES).optional(),
  status: z.enum(["todo", "in_progress", "blocked"]).optional(),
  description: z.string().max(2000).optional(),
});
const UpdateInput = z.object({
  task_id: z.number().int().positive(),
  status: z.enum(TASK_STATUSES).optional(),
  assignee: z.string().optional(),
  due: z.string().optional(),
  priority: z.enum(PRIORITIES).optional(),
  title: z.string().max(200).optional(),
  blocked_reason: z.string().max(500).optional(),
  note: z.string().max(1000).optional(),
  evidence: z.string().max(500).optional(),
});
const ListInput = z.object({
  scope: z.enum(["open", "closed", "all"]),
  assignee: z.string().optional(),
});

type AssigneeResult = { assigneeId: number | null; assigneeUsername: string | null } | { error: string };

function resolveAssignee(ctx: ToolContext, raw: string): AssigneeResult {
  const q = raw.trim();
  if (/^(none|nobody|unassigned)$/i.test(q)) return { assigneeId: null, assigneeUsername: null };
  if (/^(me|myself|i)$/i.test(q)) {
    if (ctx.actor.userId === null) return { error: "No speaker to assign to." };
    return { assigneeId: ctx.actor.userId, assigneeUsername: null };
  }
  const members = listMembers(ctx.db, ctx.chatId);
  const match = findMember(members, q);
  switch (match.kind) {
    case "found":
      return { assigneeId: match.member.user_id, assigneeUsername: null };
    case "pending":
      return { assigneeId: null, assigneeUsername: match.username };
    case "ambiguous":
      return { error: `"${q}" could be ${match.candidates.map(memberLabel).join(" or ")}. Ask which one.` };
    case "unknown":
      return {
        error: `I don't know anyone called "${q}" in this group. Known: ${members.map(memberLabel).join(", ") || "nobody yet"}. Ask for their @username.`,
      };
  }
}

function resolveDue(ctx: ToolContext, raw: string): { dueAt: string | null } | { error: string } {
  if (/^(none|no deadline|clear)$/i.test(raw.trim())) return { dueAt: null };
  const d = parseDue(raw, ctx.timezone);
  if (!d) return { error: `Couldn't read the date "${raw}". Use YYYY-MM-DD or YYYY-MM-DDTHH:mm.` };
  return { dueAt: d.toISOString() };
}

export function describeTask(t: Task, tz: string): string {
  const parts = [`#${t.id} "${t.title}" [${t.status}]`];
  if (t.assignee_id !== null) parts.push(`owner user ${t.assignee_id}`);
  else if (t.assignee_username) parts.push(`owner @${t.assignee_username} (not seen in chat yet)`);
  else parts.push("unassigned");
  if (t.due_at) parts.push(`due ${formatLocal(new Date(t.due_at), tz)}`);
  if (t.priority !== "normal") parts.push(`${t.priority} priority`);
  if (t.blocked_reason) parts.push(`blocked on: ${t.blocked_reason}`);
  return parts.join(", ");
}

function ok(text: string, mutated: boolean): ToolOutcome {
  return { text, isError: false, mutated };
}
function fail(text: string): ToolOutcome {
  return { text, isError: true, mutated: false };
}

export function executeTool(name: string, rawInput: unknown, ctx: ToolContext): ToolOutcome {
  try {
    switch (name) {
      case "create_task": {
        const p = CreateInput.safeParse(rawInput);
        if (!p.success) return fail(`Invalid input: ${p.error.message}`);
        const i = p.data;
        let assignee: { assigneeId: number | null; assigneeUsername: string | null } = { assigneeId: null, assigneeUsername: null };
        if (i.assignee) {
          const r = resolveAssignee(ctx, i.assignee);
          if ("error" in r) return fail(r.error);
          assignee = r;
        }
        let dueAt: string | null = null;
        if (i.due) {
          const r = resolveDue(ctx, i.due);
          if ("error" in r) return fail(r.error);
          dueAt = r.dueAt;
        }
        const t = createTask(
          ctx.db,
          { chatId: ctx.chatId, title: i.title, description: i.description, ...assignee, dueAt, priority: i.priority, status: i.status },
          ctx.actor,
          ctx.nowIso,
          ctx.source,
        );
        return ok(`Created ${describeTask(t, ctx.timezone)}`, true);
      }
      case "update_task": {
        const p = UpdateInput.safeParse(rawInput);
        if (!p.success) return fail(`Invalid input: ${p.error.message}`);
        const i = p.data;
        const patch: TaskPatch = {
          status: i.status as TaskStatus | undefined,
          priority: i.priority,
          title: i.title,
          blockedReason: i.blocked_reason,
          note: i.note,
          evidence: i.evidence,
        };
        if (i.assignee !== undefined) {
          const r = resolveAssignee(ctx, i.assignee);
          if ("error" in r) return fail(r.error);
          patch.assigneeId = r.assigneeId;
          patch.assigneeUsername = r.assigneeUsername;
        }
        if (i.due !== undefined) {
          const r = resolveDue(ctx, i.due);
          if ("error" in r) return fail(r.error);
          patch.dueAt = r.dueAt;
        }
        if (i.status === "blocked" && !i.blocked_reason) {
          return fail("Say what it's blocked on (blocked_reason). If the speaker didn't say, ask them.");
        }
        const t = updateTask(ctx.db, ctx.chatId, i.task_id, patch, ctx.actor, ctx.nowIso, ctx.source);
        return ok(`Updated: ${describeTask(t, ctx.timezone)}`, true);
      }
      case "list_tasks": {
        const p = ListInput.safeParse(rawInput);
        if (!p.success) return fail(`Invalid input: ${p.error.message}`);
        const statuses: TaskStatus[] =
          p.data.scope === "open" ? ["todo", "in_progress", "blocked"] : p.data.scope === "closed" ? ["done", "cancelled"] : [...TASK_STATUSES];
        let assigneeId: number | undefined;
        if (p.data.assignee) {
          const r = resolveAssignee(ctx, p.data.assignee);
          if ("error" in r) return fail(r.error);
          if (r.assigneeId !== null) assigneeId = r.assigneeId;
        }
        const tasks = listTasks(ctx.db, ctx.chatId, { statuses, assigneeId }).slice(0, 30);
        return ok(tasks.length ? tasks.map((t) => describeTask(t, ctx.timezone)).join("\n") : "No matching tasks.", false);
      }
      case "undo_last_change": {
        const r = undoLastChange(ctx.db, ctx.chatId, ctx.actor, ctx.nowIso, ctx.source);
        return ok(
          r.reverted === "created"
            ? `Undone: #${r.task.id} was cancelled (it had just been created).`
            : `Undone: ${describeTask(r.task, ctx.timezone)}`,
          true,
        );
      }
      default:
        return fail(`Unknown tool ${name}`);
    }
  } catch (err) {
    if (err instanceof RepoError) return fail(`${err.code}: ${err.message}`);
    throw err;
  }
}
