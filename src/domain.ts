// Row types shared by the repo, policy, digest and agent. They mirror schema.sql.

export const TASK_STATUSES = ["todo", "in_progress", "blocked", "done", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const OPEN_STATUSES: readonly TaskStatus[] = ["todo", "in_progress", "blocked"];

export const PRIORITIES = ["low", "normal", "high"] as const;
export type Priority = (typeof PRIORITIES)[number];

export interface Project {
  chat_id: number;
  title: string;
  timezone: string;
  digest_hour: number;
  quiet_start: number;
  quiet_end: number;
  lead_user_id: number | null;
  active: number;
  created_at: string;
}

export interface Member {
  chat_id: number;
  user_id: number;
  username: string | null;
  display_name: string;
  dm_chat_id: number | null;
  last_seen_at: string | null;
}

export interface Task {
  id: number;
  chat_id: number;
  title: string;
  description: string | null;
  assignee_id: number | null;
  assignee_username: string | null;
  status: TaskStatus;
  priority: Priority;
  due_at: string | null;
  blocked_reason: string | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  last_update_at: string;
  version: number;
}

export type CheckinReason = "stale" | "not_started" | "due_soon" | "overdue" | "blocked_followup";

export interface CheckinRound {
  id: number;
  chat_id: number;
  user_id: number;
  channel: "dm" | "group";
  attempt: number;
  status: "open" | "answered" | "expired" | "cancelled";
  asked_at: string;
  first_asked_at: string;
  closed_at: string | null;
  sent_chat_id: number | null;
  sent_message_id: number | null;
}

export interface CheckinItem {
  round_id: number;
  task_id: number;
  reason: CheckinReason;
}

/** Who is making a change. userId null = the agent itself / the scheduler. */
export interface Actor {
  userId: number | null;
  isLead: boolean;
}

/** Which Telegram message caused a change (for the audit trail). */
export interface Source {
  chatId?: number;
  messageId?: number;
}
