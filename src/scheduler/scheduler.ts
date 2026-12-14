import type { Bot } from "grammy";
import type { Db } from "../db/db.js";
import { log } from "../log.js";

export interface SchedulerDeps {
  db: Db;
  bot: Bot;
  tickSeconds: number;
}

/**
 * The agent's heartbeat. State lives in the database, not in timers, so a
 * restart loses nothing: each tick re-reads what is due and acts once.
 */
export function startScheduler(deps: SchedulerDeps): () => void {
  let running = false;
  const tick = async () => {
    if (running) return; // never overlap ticks
    running = true;
    try {
      await runTick(deps, new Date());
    } catch (err) {
      log.error("scheduler tick failed", { error: String(err) });
    } finally {
      running = false;
    }
  };
  const handle = setInterval(tick, deps.tickSeconds * 1000);
  void tick();
  return () => clearInterval(handle);
}

export async function runTick(_deps: SchedulerDeps, now: Date): Promise<void> {
  log.debug("tick", { now: now.toISOString() });
  // TODO(Day 1 PM): decide check-ins (src/scheduler/policy.ts) and send them.
  // TODO(Day 2 AM): expire/escalate unanswered check-ins.
  // TODO(Day 1 PM): post the daily digest once per project per day (sent_digests).
}
