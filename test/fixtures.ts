import { openDb, type Db } from "../src/db/db.js";
import type { Actor, Member, Project, Task } from "../src/domain.js";
import { ensureProject, linkDm, setLead, upsertMember } from "../src/projects.js";

export const TZ = "Asia/Kolkata";
export const CHAT = -1001;
export const LEAD = 1;
export const GAURAV = 2;
export const RAVI = 3;

/** Monday 14 Dec 2026, 10:30 IST. */
export const MON_1030 = new Date("2026-12-14T05:00:00.000Z");

export function hoursAfter(base: Date, h: number): Date {
  return new Date(base.getTime() + h * 3_600_000);
}
export function iso(base: Date, h = 0): string {
  return hoursAfter(base, h).toISOString();
}

export const lead: Actor = { userId: LEAD, isLead: true };
export const gaurav: Actor = { userId: GAURAV, isLead: false };
export const ravi: Actor = { userId: RAVI, isLead: false };

/** A project with a lead, Gaurav (DM linked) and Ravi (not linked). Members last seen 2 days ago. */
export function setup(): Db {
  const db = openDb(":memory:");
  const longAgo = iso(MON_1030, -48);
  ensureProject(db, CHAT, "Demo", TZ, longAgo);
  setLead(db, CHAT, LEAD);
  upsertMember(db, CHAT, { id: LEAD, first_name: "Lena", username: "lena" }, longAgo);
  upsertMember(db, CHAT, { id: GAURAV, first_name: "Gaurav", last_name: "Verma", username: "gaurav" }, longAgo);
  upsertMember(db, CHAT, { id: RAVI, first_name: "Ravi" }, longAgo);
  linkDm(db, CHAT, GAURAV, 5002);
  return db;
}

export function project(overrides: Partial<Project> = {}): Project {
  return {
    chat_id: CHAT,
    title: "Demo",
    timezone: TZ,
    digest_hour: 10,
    quiet_start: 20,
    quiet_end: 9,
    lead_user_id: LEAD,
    active: 1,
    created_at: iso(MON_1030, -100),
    ...overrides,
  };
}

let nextId = 1;
export function task(overrides: Partial<Task> = {}): Task {
  const at = iso(MON_1030, -1);
  return {
    id: nextId++,
    chat_id: CHAT,
    title: "Some task",
    description: null,
    assignee_id: GAURAV,
    assignee_username: null,
    status: "in_progress",
    priority: "normal",
    due_at: null,
    blocked_reason: null,
    created_by: LEAD,
    created_at: at,
    updated_at: at,
    last_update_at: at,
    version: 1,
    ...overrides,
  };
}

export function member(overrides: Partial<Member> = {}): Member {
  return {
    chat_id: CHAT,
    user_id: GAURAV,
    username: "gaurav",
    display_name: "Gaurav Verma",
    dm_chat_id: 5002,
    last_seen_at: iso(MON_1030, -48),
    ...overrides,
  };
}
