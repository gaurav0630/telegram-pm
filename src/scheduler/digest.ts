// The daily status post. Data is gathered from the DB, then rendered by a pure
// function so it can be tested. It answers, in order: what got done, what's on
// fire (overdue, blocked), what's moving, and who we're still waiting on.

import type { Db } from "../db/db.js";
import type { Member, Project, Task } from "../domain.js";
import { esc, taskLine } from "../messages.js";
import { listMembers } from "../projects.js";
import { listTasks } from "../tasks/repo.js";
import { formatLocal, hoursBetween } from "../time.js";
import { expiredSince, openRounds } from "./checkins.js";

export interface DigestData {
  project: Project;
  now: Date;
  since: string;
  open: Task[];
  doneSince: Task[];
  members: Member[];
  /** People who didn't answer a check-in after the whole ladder, or who we're still waiting on for > 1 day. */
  waitingOn: { userId: number; taskIds: number[]; sinceIso: string }[];
}

export function gatherDigest(db: Db, project: Project, now: Date, sinceIso?: string): DigestData {
  const last = db
    .prepare("SELECT MAX(sent_at) AS at FROM sent_digests WHERE chat_id = ? AND kind = 'daily'")
    .get(project.chat_id) as { at: string | null };
  const since = sinceIso ?? last.at ?? new Date(now.getTime() - 24 * 3_600_000).toISOString();

  const doneIds = db
    .prepare(
      `SELECT DISTINCT e.task_id AS id FROM task_events e
       WHERE e.chat_id = ? AND e.kind = 'updated' AND e.undone_at IS NULL AND e.created_at >= ?
         AND json_extract(e.payload, '$.after.status') = 'done'`,
    )
    .all(project.chat_id, since) as { id: number }[];
  const doneSince = listTasks(db, project.chat_id, { statuses: ["done"] }).filter((t) =>
    doneIds.some((d) => d.id === t.id),
  );

  const waitingOn = new Map<number, { userId: number; taskIds: number[]; sinceIso: string }>();
  for (const e of expiredSince(db, project.chat_id, since)) {
    waitingOn.set(e.user_id, { userId: e.user_id, taskIds: e.task_ids, sinceIso: e.first_asked_at });
  }
  for (const r of openRounds(db, project.chat_id)) {
    if (hoursBetween(r.first_asked_at, now) >= 24 && !waitingOn.has(r.user_id)) {
      waitingOn.set(r.user_id, { userId: r.user_id, taskIds: r.items.map((i) => i.task_id), sinceIso: r.first_asked_at });
    }
  }

  return {
    project,
    now,
    since,
    open: listTasks(db, project.chat_id),
    doneSince,
    members: listMembers(db, project.chat_id),
    waitingOn: [...waitingOn.values()],
  };
}

/** Render the digest as Telegram HTML. Returns null when there's nothing worth posting. */
export function renderDigest(d: DigestData, opts: { onDemand?: boolean } = {}): string | null {
  const tz = d.project.timezone;
  const byId = new Map(d.members.map((m) => [m.user_id, m]));
  const who = (t: Task) => {
    if (t.assignee_id !== null) {
      const m = byId.get(t.assignee_id);
      return m ? esc(m.display_name) : "someone";
    }
    if (t.assignee_username) return `@${esc(t.assignee_username)} <i>(hasn't joined the chat yet)</i>`;
    return "<i>unassigned</i>";
  };
  const nowMs = d.now.getTime();
  const overdue = d.open.filter((t) => t.due_at && new Date(t.due_at).getTime() < nowMs);
  const blocked = d.open.filter((t) => t.status === "blocked" && !overdue.includes(t));
  const inProgress = d.open.filter((t) => t.status === "in_progress" && !overdue.includes(t));
  const todo = d.open.filter((t) => t.status === "todo" && !overdue.includes(t));

  if (!opts.onDemand && d.open.length === 0 && d.doneSince.length === 0) return null; // empty project: stay quiet

  const out: string[] = [`📋 <b>Status — ${esc(d.project.title)}</b> · ${formatLocal(d.now, tz, false)}`];
  const section = (title: string, tasks: Task[], showStatus = false) => {
    if (!tasks.length) return;
    out.push("", title, ...tasks.map((t) => `• ${taskLine(t, tz, { assignee: who(t), showStatus })}`));
  };
  section(`✅ <b>Done</b> since ${formatLocal(new Date(d.since), tz)}`, d.doneSince);
  section("⏰ <b>Overdue</b>", overdue, true);
  section("⛔ <b>Blocked</b>", blocked);
  section("🚧 <b>In progress</b>", inProgress);
  if (todo.length > 0) {
    if (todo.length <= 5) section("📝 <b>To do</b>", todo);
    else out.push("", `📝 <b>To do:</b> ${todo.length} tasks (/tasks to list them)`);
  }
  if (d.open.length === 0 && d.doneSince.length === 0) out.push("", "No open tasks. Tell me what's next!");

  if (d.waitingOn.length) {
    out.push("", "📭 <b>Waiting on</b>");
    for (const w of d.waitingOn) {
      const m = byId.get(w.userId);
      const name = m ? esc(m.display_name) : `user ${w.userId}`;
      out.push(`• ${name}: no reply on ${w.taskIds.map((i) => `#${i}`).join(", ")} since ${formatLocal(new Date(w.sinceIso), tz)}`);
    }
  }

  const assignees = new Set(d.open.map((t) => t.assignee_id).filter((x): x is number => x !== null));
  const unlinked = d.members.filter((m) => !m.dm_chat_id && assignees.has(m.user_id));
  if (unlinked.length) {
    out.push(
      "",
      // Plain names, not mentions: a daily reminder shouldn't notify anyone.
      `<i>${unlinked.map((m) => esc(m.display_name)).join(", ")}: open a private chat with me and press Start, so check-ins don't have to happen here.</i>`,
    );
  }
  return out.join("\n");
}
