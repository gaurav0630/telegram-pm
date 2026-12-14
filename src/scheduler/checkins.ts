// Storage for check-in rounds and the ping budget.

import { tx, type Db } from "../db/db.js";
import type { CheckinItem, CheckinReason, CheckinRound } from "../domain.js";
import { localDateKey, zonedToUtc } from "../time.js";

export type RoundWithItems = CheckinRound & { items: CheckinItem[] };

export function openRounds(db: Db, chatId: number): RoundWithItems[] {
  const rounds = db
    .prepare("SELECT * FROM checkin_rounds WHERE chat_id = ? AND status = 'open' ORDER BY id")
    .all(chatId) as unknown as CheckinRound[];
  return rounds.map((r) => ({ ...r, items: roundItems(db, r.id) }));
}

export function openRoundFor(db: Db, chatId: number, userId: number): RoundWithItems | undefined {
  const r = db
    .prepare("SELECT * FROM checkin_rounds WHERE chat_id = ? AND user_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1")
    .get(chatId, userId) as CheckinRound | undefined;
  return r ? { ...r, items: roundItems(db, r.id) } : undefined;
}

export function roundByMessage(db: Db, sentChatId: number, messageId: number): CheckinRound | undefined {
  return db
    .prepare("SELECT * FROM checkin_rounds WHERE sent_chat_id = ? AND sent_message_id = ?")
    .get(sentChatId, messageId) as CheckinRound | undefined;
}

function roundItems(db: Db, roundId: number): CheckinItem[] {
  return db.prepare("SELECT * FROM checkin_items WHERE round_id = ?").all(roundId) as unknown as CheckinItem[];
}

/** Latest time we asked about each task (for the per-task cooldown). */
export function lastAskedAt(db: Db, chatId: number): Map<number, string> {
  const rows = db
    .prepare(
      `SELECT i.task_id AS task_id, MAX(r.asked_at) AS at FROM checkin_items i
       JOIN checkin_rounds r ON r.id = i.round_id
       WHERE r.chat_id = ? AND r.status != 'cancelled' GROUP BY i.task_id`,
    )
    .all(chatId) as { task_id: number; at: string }[];
  return new Map(rows.map((r) => [r.task_id, r.at]));
}

/** Unsolicited messages per user since local midnight. */
export function pingsToday(db: Db, chatId: number, now: Date, tz: string): Map<number, number> {
  const [y, m, d] = localDateKey(now, tz).split("-").map(Number) as [number, number, number];
  const midnight = zonedToUtc(y, m, d, 0, 0, tz).toISOString();
  const rows = db
    .prepare("SELECT user_id, COUNT(*) AS n FROM pings WHERE chat_id = ? AND sent_at >= ? GROUP BY user_id")
    .all(chatId, midnight) as { user_id: number; n: number }[];
  return new Map(rows.map((r) => [r.user_id, r.n]));
}

export function recordPing(db: Db, chatId: number, userId: number, kind: string, nowIso: string): void {
  db.prepare("INSERT INTO pings (chat_id, user_id, kind, sent_at) VALUES (?, ?, ?, ?)").run(chatId, userId, kind, nowIso);
}

/** Create the round before sending, so a crash mid-send can't produce a duplicate ask. */
export function createRound(
  db: Db,
  chatId: number,
  userId: number,
  channel: "dm" | "group",
  items: { taskId: number; reason: CheckinReason }[],
  nowIso: string,
): number {
  return tx(db, () => {
    const res = db
      .prepare(
        `INSERT INTO checkin_rounds (chat_id, user_id, channel, asked_at, first_asked_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(chatId, userId, channel, nowIso, nowIso);
    const id = Number(res.lastInsertRowid);
    const ins = db.prepare("INSERT INTO checkin_items (round_id, task_id, reason) VALUES (?, ?, ?)");
    for (const i of items) ins.run(id, i.taskId, i.reason);
    return id;
  });
}

export function markRoundSent(db: Db, roundId: number, sentChatId: number, messageId: number): void {
  db.prepare("UPDATE checkin_rounds SET sent_chat_id = ?, sent_message_id = ? WHERE id = ?").run(
    sentChatId,
    messageId,
    roundId,
  );
}

export function advanceRound(
  db: Db,
  roundId: number,
  attempt: number,
  channel: "dm" | "group",
  nowIso: string,
  sent?: { chatId: number; messageId: number },
): void {
  db.prepare(
    `UPDATE checkin_rounds SET attempt = ?, channel = ?, asked_at = ?,
       sent_chat_id = COALESCE(?, sent_chat_id), sent_message_id = COALESCE(?, sent_message_id)
     WHERE id = ? AND status = 'open'`,
  ).run(attempt, channel, nowIso, sent?.chatId ?? null, sent?.messageId ?? null, roundId);
}

export function closeRound(db: Db, roundId: number, status: "answered" | "expired" | "cancelled", nowIso: string): void {
  db.prepare("UPDATE checkin_rounds SET status = ?, closed_at = ? WHERE id = ? AND status = 'open'").run(
    status,
    nowIso,
    roundId,
  );
}

/** The person replied (DM, reply to the ask, or mention): close their open round. */
export function answerOpenRound(db: Db, chatId: number, userId: number, nowIso: string): number | null {
  const r = openRoundFor(db, chatId, userId);
  if (!r) return null;
  closeRound(db, r.id, "answered", nowIso);
  return r.id;
}

/**
 * A round is also satisfied if every task in it got an update after we asked
 * (e.g. the person posted in the group without replying), or got closed.
 */
export function closeSatisfiedRounds(db: Db, chatId: number, nowIso: string): number {
  const rows = db
    .prepare(
      `SELECT r.id FROM checkin_rounds r
       WHERE r.chat_id = ? AND r.status = 'open' AND NOT EXISTS (
         SELECT 1 FROM checkin_items i JOIN tasks t ON t.id = i.task_id
         WHERE i.round_id = r.id AND t.status IN ('todo', 'in_progress', 'blocked')
           AND t.last_update_at <= r.first_asked_at
       )`,
    )
    .all(chatId) as { id: number }[];
  for (const r of rows) closeRound(db, r.id, "answered", nowIso);
  return rows.length;
}

/** Rounds that ran out the ladder since `sinceIso`: who has gone quiet, on what. */
export function expiredSince(db: Db, chatId: number, sinceIso: string): { user_id: number; task_ids: number[]; first_asked_at: string }[] {
  const rows = db
    .prepare(
      `SELECT r.user_id, r.first_asked_at, group_concat(i.task_id) AS ids FROM checkin_rounds r
       JOIN checkin_items i ON i.round_id = r.id
       WHERE r.chat_id = ? AND r.status = 'expired' AND r.closed_at >= ?
       GROUP BY r.id`,
    )
    .all(chatId, sinceIso) as { user_id: number; first_asked_at: string; ids: string }[];
  return rows.map((r) => ({ user_id: r.user_id, first_asked_at: r.first_asked_at, task_ids: r.ids.split(",").map(Number) }));
}
