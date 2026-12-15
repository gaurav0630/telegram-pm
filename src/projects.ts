// Projects (one per group) and the people in them.

import type { Db } from "./db/db.js";
import type { Member, Project } from "./domain.js";
import { resolvePendingAssignee } from "./tasks/repo.js";

export function ensureProject(db: Db, chatId: number, title: string, timezone: string, nowIso: string): Project {
  db.prepare(
    `INSERT INTO projects (chat_id, title, timezone, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET title = excluded.title`,
  ).run(chatId, title, timezone, nowIso);
  return getProject(db, chatId)!;
}

export function getProject(db: Db, chatId: number): Project | undefined {
  return db.prepare("SELECT * FROM projects WHERE chat_id = ?").get(chatId) as Project | undefined;
}

export function activeProjects(db: Db): Project[] {
  return db.prepare("SELECT * FROM projects WHERE active = 1").all() as unknown as Project[];
}

export function setProjectActive(db: Db, chatId: number, active: boolean): void {
  db.prepare("UPDATE projects SET active = ? WHERE chat_id = ?").run(active ? 1 : 0, chatId);
}

export function setLead(db: Db, chatId: number, userId: number): void {
  db.prepare("UPDATE projects SET lead_user_id = ? WHERE chat_id = ?").run(userId, chatId);
}

export interface TgUser {
  id: number;
  username?: string;
  first_name: string;
  last_name?: string;
}

export function displayName(u: TgUser): string {
  return [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username || String(u.id);
}

/** Record that a person is in the project; attach any tasks that were waiting for their @username. */
export function upsertMember(db: Db, chatId: number, user: TgUser, nowIso: string): Member {
  const username = user.username?.toLowerCase() ?? null;
  db.prepare(
    `INSERT INTO members (chat_id, user_id, username, display_name, last_seen_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(chat_id, user_id) DO UPDATE SET
       username = excluded.username, display_name = excluded.display_name, last_seen_at = excluded.last_seen_at`,
  ).run(chatId, user.id, username, displayName(user), nowIso);
  if (username) resolvePendingAssignee(db, chatId, username, user.id);
  return getMember(db, chatId, user.id)!;
}

export function getMember(db: Db, chatId: number, userId: number): Member | undefined {
  return db.prepare("SELECT * FROM members WHERE chat_id = ? AND user_id = ?").get(chatId, userId) as
    | Member
    | undefined;
}

export function listMembers(db: Db, chatId: number): Member[] {
  return db.prepare("SELECT * FROM members WHERE chat_id = ? ORDER BY display_name").all(chatId) as unknown as Member[];
}

export function linkDm(db: Db, chatId: number, userId: number, dmChatId: number): void {
  db.prepare("UPDATE members SET dm_chat_id = ? WHERE chat_id = ? AND user_id = ?").run(dmChatId, chatId, userId);
}

/** The user blocked the bot (Telegram 403): stop trying DMs everywhere. */
export function clearDm(db: Db, userId: number): void {
  db.prepare("UPDATE members SET dm_chat_id = NULL WHERE user_id = ?").run(userId);
}

/** Projects a user belongs to, most recently active first. Used to route their DMs. */
export function projectsOfUser(db: Db, userId: number): Member[] {
  return db
    .prepare(
      `SELECT m.* FROM members m JOIN projects p ON p.chat_id = m.chat_id
       WHERE m.user_id = ? AND p.active = 1 ORDER BY m.last_seen_at DESC`,
    )
    .all(userId) as unknown as Member[];
}

export type MemberMatch =
  | { kind: "found"; member: Member }
  | { kind: "pending"; username: string }
  | { kind: "ambiguous"; candidates: Member[] }
  | { kind: "unknown" };

/**
 * Resolve "Gaurav", "@gaurav_k", "gaurav verma" to a member. An @username we haven't seen
 * is accepted as pending (the Bot API can't look people up), a bare unknown
 * name is not: the agent should ask rather than guess.
 */
export function findMember(members: Member[], query: string): MemberMatch {
  const q = query.trim().toLowerCase();
  if (!q) return { kind: "unknown" };
  if (q.startsWith("@")) {
    const u = q.slice(1);
    const m = members.find((x) => x.username === u);
    return m ? { kind: "found", member: m } : /^[a-z0-9_]{4,32}$/.test(u) ? { kind: "pending", username: u } : { kind: "unknown" };
  }
  const byUsername = members.find((x) => x.username === q);
  if (byUsername) return { kind: "found", member: byUsername };
  const exact = members.filter((x) => x.display_name.toLowerCase() === q);
  if (exact.length === 1) return { kind: "found", member: exact[0]! };
  const partial = members.filter((x) =>
    x.display_name.toLowerCase().split(/\s+/).some((part) => part === q || part.startsWith(q)),
  );
  if (partial.length === 1) return { kind: "found", member: partial[0]! };
  if (partial.length > 1) return { kind: "ambiguous", candidates: partial };
  return { kind: "unknown" };
}

export function memberLabel(m: Pick<Member, "display_name" | "username">): string {
  return m.username ? `${m.display_name} (@${m.username})` : m.display_name;
}
