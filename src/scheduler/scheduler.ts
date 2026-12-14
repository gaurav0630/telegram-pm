import { now as clockNow } from "../clock.js";
import type { Db } from "../db/db.js";
import type { Member, Project, Task } from "../domain.js";
import { log } from "../log.js";
import { checkinMessage, groupEscalationMessage, nudgeMessage } from "../messages.js";
import { activeProjects, clearDm, listMembers } from "../projects.js";
import { listTasks } from "../tasks/repo.js";
import { CannotDmError, type Messenger } from "../telegram/messenger.js";
import { localDateKey } from "../time.js";
import {
  advanceRound,
  closeRound,
  closeSatisfiedRounds,
  createRound,
  lastAskedAt,
  markRoundSent,
  openRounds,
  pingsToday,
  recordPing,
} from "./checkins.js";
import { gatherDigest, renderDigest } from "./digest.js";
import { digestDue, planTick, type PolicyConfig } from "./policy.js";

export interface SchedulerDeps {
  db: Db;
  messenger: Messenger;
  tickSeconds: number;
  policy?: PolicyConfig;
  now?: () => Date;
}

/**
 * The agent's heartbeat. State lives in the database, not in timers, so a
 * restart loses nothing: each tick re-reads what is due and acts once.
 */
export function startScheduler(deps: SchedulerDeps): { stop: () => void; tickNow: () => Promise<void> } {
  let running: Promise<void> | null = null;
  const tick = async () => {
    if (running) return running; // never overlap ticks
    running = (async () => {
      try {
        await runTick(deps, (deps.now ?? clockNow)());
      } catch (err) {
        log.error("scheduler tick failed", { error: String(err) });
      } finally {
        running = null;
      }
    })();
    return running;
  };
  const handle = setInterval(() => void tick(), deps.tickSeconds * 1000);
  void tick();
  return { stop: () => clearInterval(handle), tickNow: tick };
}

export async function runTick(deps: SchedulerDeps, now: Date): Promise<void> {
  for (const project of activeProjects(deps.db)) {
    try {
      await tickProject(deps, project, now);
    } catch (err) {
      // One broken project must not stop the others.
      log.error("project tick failed", { chatId: project.chat_id, error: String(err) });
    }
  }
  pruneProcessedUpdates(deps.db, now);
}

async function tickProject(deps: SchedulerDeps, project: Project, now: Date): Promise<void> {
  const { db } = deps;
  const iso = now.toISOString();
  closeSatisfiedRounds(db, project.chat_id, iso);

  const tasks = listTasks(db, project.chat_id);
  const members = listMembers(db, project.chat_id);
  const rounds = openRounds(db, project.chat_id);
  const plan = planTick({
    now,
    project,
    tasks,
    members,
    openRounds: rounds,
    lastAskedAt: lastAskedAt(db, project.chat_id),
    pingsToday: pingsToday(db, project.chat_id, now, project.timezone),
    config: deps.policy,
  });
  if (plan.newRounds.length || plan.escalations.length) {
    log.info("tick plan", { chatId: project.chat_id, newRounds: plan.newRounds.length, escalations: plan.escalations.length });
  }
  for (const s of plan.skipped) log.debug("check-in skipped", { chatId: project.chat_id, ...s });

  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const memberById = new Map(members.map((m) => [m.user_id, m]));

  for (const esc of plan.escalations) {
    const round = rounds.find((r) => r.id === esc.roundId);
    const member = memberById.get(esc.userId);
    if (!round || !member) continue;
    const roundTasks = round.items.map((i) => taskById.get(i.task_id)).filter((t): t is Task => !!t);
    if (esc.action === "expire" || roundTasks.length === 0) {
      closeRound(db, round.id, roundTasks.length ? "expired" : "cancelled", iso);
      log.info("check-in expired", { chatId: project.chat_id, userId: member.user_id });
      continue;
    }
    if (esc.action === "nudge_dm" && member.dm_chat_id) {
      const ok = await sendToMember(deps, project, member, nudgeMessage(member, roundTasks), "nudge", iso);
      if (ok) advanceRound(db, round.id, 2, "dm", iso, ok);
      else advanceRound(db, round.id, 2, "group", iso); // DM failed: next step goes public
    } else {
      const id = await safeSend(deps, project.chat_id, groupEscalationMessage(member, roundTasks));
      if (id !== null) {
        recordPing(db, project.chat_id, member.user_id, "group_mention", iso);
        advanceRound(db, round.id, 3, "group", iso, { chatId: project.chat_id, messageId: id });
      }
    }
  }

  for (const r of plan.newRounds) {
    const member = memberById.get(r.userId)!;
    const items = r.items.map((i) => ({ task: taskById.get(i.taskId)!, reason: i.reason }));
    const roundId = createRound(db, project.chat_id, r.userId, r.channel, r.items, iso);
    let sent: { chatId: number; messageId: number } | null = null;
    if (r.channel === "dm") {
      sent = await sendToMember(deps, project, member, checkinMessage(member, items, project.timezone, "dm"), "ask", iso);
    }
    if (!sent) {
      // No DM channel (never started the bot, or blocked it): ask in the group instead.
      const id = await safeSend(deps, project.chat_id, checkinMessage(member, items, project.timezone, "group"));
      if (id !== null) {
        recordPing(db, project.chat_id, member.user_id, "ask", iso);
        sent = { chatId: project.chat_id, messageId: id };
        if (r.channel === "dm") advanceRound(db, roundId, 1, "group", iso);
      }
    }
    if (sent) markRoundSent(db, roundId, sent.chatId, sent.messageId);
    else closeRound(db, roundId, "cancelled", iso); // nothing went out; try again next tick
  }

  await maybePostDigest(deps, project, now);
}

/** DM a member. Returns where it went, or null if they can't be DM'd. */
async function sendToMember(
  deps: SchedulerDeps,
  project: Project,
  member: Member,
  html: string,
  kind: string,
  iso: string,
): Promise<{ chatId: number; messageId: number } | null> {
  if (!member.dm_chat_id) return null;
  try {
    const id = await deps.messenger.send(member.dm_chat_id, html);
    recordPing(deps.db, project.chat_id, member.user_id, kind, iso);
    return { chatId: member.dm_chat_id, messageId: id };
  } catch (err) {
    if (err instanceof CannotDmError) {
      log.warn("user blocked DMs; falling back to group", { userId: member.user_id });
      clearDm(deps.db, member.user_id);
      return null;
    }
    log.error("DM failed", { userId: member.user_id, error: String(err) });
    return null;
  }
}

async function safeSend(deps: SchedulerDeps, chatId: number, html: string): Promise<number | null> {
  try {
    return await deps.messenger.send(chatId, html);
  } catch (err) {
    log.error("send failed", { chatId, error: String(err) });
    return null;
  }
}

async function maybePostDigest(deps: SchedulerDeps, project: Project, now: Date): Promise<void> {
  const { db } = deps;
  const period = localDateKey(now, project.timezone);
  const sent = db
    .prepare("SELECT 1 FROM sent_digests WHERE chat_id = ? AND kind = 'daily' AND period = ?")
    .get(project.chat_id, period);
  if (!digestDue(now, project, !!sent)) return;

  const html = renderDigest(gatherDigest(db, project, now));
  // Claim the period first (INSERT OR IGNORE): even two processes can't both post.
  const claim = db
    .prepare("INSERT OR IGNORE INTO sent_digests (chat_id, kind, period, sent_at) VALUES (?, 'daily', ?, ?)")
    .run(project.chat_id, period, now.toISOString());
  if (claim.changes === 0 || html === null) return;
  const id = await safeSend(deps, project.chat_id, html);
  if (id === null) {
    // Release the claim so the next tick retries.
    db.prepare("DELETE FROM sent_digests WHERE chat_id = ? AND kind = 'daily' AND period = ?").run(project.chat_id, period);
  } else {
    log.info("digest posted", { chatId: project.chat_id, period });
  }
}

function pruneProcessedUpdates(db: Db, now: Date): void {
  const cutoff = new Date(now.getTime() - 7 * 24 * 3_600_000).toISOString();
  db.prepare("DELETE FROM processed_updates WHERE processed_at < ?").run(cutoff);
}
