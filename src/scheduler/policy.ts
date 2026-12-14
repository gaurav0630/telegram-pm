// The check-in policy: WHEN to ask, WHO to ask, and through WHICH channel.
//
// This is deliberately a pure function of (now, state) -> plan. No LLM, no I/O.
// It's where "don't be annoying" lives, so it has to be predictable and tested.
//
// Rules, in one place:
//  - Only the assignee is asked, and only about their own open tasks.
//  - A task needs an update when it is overdue, due within 24h, in progress with
//    no word for 24h, blocked for 24h, or not started 48h after creation.
//  - One message per person per round, bundling all their tasks. At most one open
//    round per person; at most MAX_PINGS_PER_DAY unsolicited messages per person per day.
//  - Never during quiet hours or weekends (project-local time).
//  - Never ask about a task we asked about in the last TASK_COOLDOWN_HOURS.
//  - Skip people who are talking right now: they're likely about to update anyway.
//  - Unanswered rounds climb a ladder: DM -> DM nudge -> gentle group mention ->
//    give up and surface it in the digest. It never nags forever.

import type { CheckinItem, CheckinReason, CheckinRound, Member, Project, Task } from "../domain.js";
import { hoursBetween, inQuietHours, isWeekend, localParts } from "../time.js";

export interface PolicyConfig {
  staleHours: number;
  notStartedHours: number;
  dueSoonHours: number;
  blockedFollowupHours: number;
  taskCooldownHours: number;
  maxPingsPerDay: number;
  activeSkipMinutes: number;
  nudgeAfterHours: number;
  groupMentionAfterHours: number;
  expireAfterHours: number;
  maxTasksPerRound: number;
}

export const DEFAULT_POLICY: PolicyConfig = {
  staleHours: 24,
  notStartedHours: 48,
  dueSoonHours: 24,
  blockedFollowupHours: 24,
  taskCooldownHours: 20,
  maxPingsPerDay: 2,
  activeSkipMinutes: 15,
  nudgeAfterHours: 4,
  groupMentionAfterHours: 20,
  expireAfterHours: 24,
  maxTasksPerRound: 5,
};

export interface PolicyInput {
  now: Date;
  project: Pick<Project, "timezone" | "quiet_start" | "quiet_end">;
  tasks: Task[]; // open tasks of the project
  members: Member[];
  openRounds: (CheckinRound & { items: CheckinItem[] })[];
  /** task_id -> latest time we asked about it (any round, any status). */
  lastAskedAt: Map<number, string>;
  /** user_id -> unsolicited messages already sent today (project-local day). */
  pingsToday: Map<number, number>;
  config?: PolicyConfig;
}

export interface NewRoundPlan {
  userId: number;
  channel: "dm" | "group";
  items: { taskId: number; reason: CheckinReason }[];
}

export type EscalationPlan =
  | { roundId: number; userId: number; action: "nudge_dm" }
  | { roundId: number; userId: number; action: "group_mention" }
  | { roundId: number; userId: number; action: "expire" };

export interface TickPlan {
  newRounds: NewRoundPlan[];
  escalations: EscalationPlan[];
  /** Why nothing was sent, for logs and tests. */
  skipped: { userId: number; why: string }[];
}

/** Can we message people right now at all? */
export function isWorkingTime(now: Date, project: PolicyInput["project"]): boolean {
  const p = localParts(now, project.timezone);
  return !isWeekend(p.weekday) && !inQuietHours(p.hour, project.quiet_start, project.quiet_end);
}

/** Why (if at all) a task needs an update now. Most urgent reason wins. */
export function taskReason(task: Task, now: Date, cfg: PolicyConfig = DEFAULT_POLICY): CheckinReason | null {
  if (task.status === "done" || task.status === "cancelled") return null;
  const sinceUpdate = hoursBetween(task.last_update_at, now);
  if (task.due_at) {
    const untilDue = hoursBetween(now, task.due_at);
    // Overdue: ask again only if we haven't heard anything since it went overdue.
    if (untilDue < 0 && new Date(task.last_update_at) < new Date(task.due_at)) return "overdue";
    if (untilDue < 0 && sinceUpdate >= cfg.staleHours) return "overdue";
    // Due soon: worth one confirmation unless they spoke up in the last few hours.
    if (untilDue >= 0 && untilDue <= cfg.dueSoonHours && sinceUpdate >= 6) return "due_soon";
  }
  if (task.status === "blocked" && sinceUpdate >= cfg.blockedFollowupHours) return "blocked_followup";
  if (task.status === "in_progress" && sinceUpdate >= cfg.staleHours) return "stale";
  if (task.status === "todo" && sinceUpdate >= cfg.notStartedHours) return "not_started";
  return null;
}

const REASON_RANK: Record<CheckinReason, number> = {
  overdue: 0,
  due_soon: 1,
  blocked_followup: 2,
  stale: 3,
  not_started: 4,
};

export function planTick(input: PolicyInput): TickPlan {
  const cfg = input.config ?? DEFAULT_POLICY;
  const { now } = input;
  const plan: TickPlan = { newRounds: [], escalations: [], skipped: [] };
  if (!isWorkingTime(now, input.project)) return plan; // ladder and new asks both wait for working hours

  const members = new Map(input.members.map((m) => [m.user_id, m]));
  const pings = (u: number) => input.pingsToday.get(u) ?? 0;
  const recentlyActive = (u: number) => {
    const seen = members.get(u)?.last_seen_at;
    return !!seen && hoursBetween(seen, now) * 60 < cfg.activeSkipMinutes;
  };

  // 1) Escalate open rounds that went unanswered.
  const usersWithOpenRound = new Set<number>();
  for (const r of input.openRounds) {
    usersWithOpenRound.add(r.user_id);
    const waited = hoursBetween(r.asked_at, now);
    const member = members.get(r.user_id);
    // Every escalation step is itself a ping: it respects the budget and doesn't interrupt live conversation.
    const mayPing = pings(r.user_id) < cfg.maxPingsPerDay && !recentlyActive(r.user_id);
    if (r.attempt === 1 && waited >= cfg.nudgeAfterHours) {
      if (!mayPing) continue;
      if (r.channel === "dm" && member?.dm_chat_id) {
        plan.escalations.push({ roundId: r.id, userId: r.user_id, action: "nudge_dm" });
      } else if (waited >= cfg.groupMentionAfterHours) {
        // Already asked publicly (or DMs stopped working): one more public mention, then give up.
        plan.escalations.push({ roundId: r.id, userId: r.user_id, action: "group_mention" });
      }
    } else if (r.attempt === 2 && waited >= cfg.groupMentionAfterHours) {
      if (mayPing) plan.escalations.push({ roundId: r.id, userId: r.user_id, action: "group_mention" });
    } else if (r.attempt >= 3 && waited >= cfg.expireAfterHours) {
      plan.escalations.push({ roundId: r.id, userId: r.user_id, action: "expire" });
    }
  }

  // 2) Gather tasks that need an update, per assignee.
  const byUser = new Map<number, { taskId: number; reason: CheckinReason }[]>();
  for (const t of input.tasks) {
    if (t.assignee_id === null) continue;
    const reason = taskReason(t, now, cfg);
    if (!reason) continue;
    const last = input.lastAskedAt.get(t.id);
    if (last && hoursBetween(last, now) < cfg.taskCooldownHours) continue;
    const list = byUser.get(t.assignee_id) ?? [];
    list.push({ taskId: t.id, reason });
    byUser.set(t.assignee_id, list);
  }

  // 3) One bundled round per person, if their budget allows.
  for (const [userId, items] of byUser) {
    const member = members.get(userId);
    if (!member) {
      plan.skipped.push({ userId, why: "not a known member" });
      continue;
    }
    if (usersWithOpenRound.has(userId)) {
      plan.skipped.push({ userId, why: "already has an open check-in" });
      continue;
    }
    if (pings(userId) >= cfg.maxPingsPerDay) {
      plan.skipped.push({ userId, why: "daily ping budget used" });
      continue;
    }
    if (recentlyActive(userId)) {
      plan.skipped.push({ userId, why: "active in the chat right now" });
      continue;
    }
    items.sort((a, b) => REASON_RANK[a.reason] - REASON_RANK[b.reason]);
    plan.newRounds.push({
      userId,
      channel: member.dm_chat_id ? "dm" : "group",
      items: items.slice(0, cfg.maxTasksPerRound),
    });
  }
  return plan;
}

/** Should the daily digest go out now? Workdays only, at or after the configured local hour. */
export function digestDue(
  now: Date,
  project: Pick<Project, "timezone" | "digest_hour">,
  alreadySentToday: boolean,
): boolean {
  if (alreadySentToday) return false;
  const p = localParts(now, project.timezone);
  return !isWeekend(p.weekday) && p.hour >= project.digest_hour && p.hour < 20;
}
