// Everything the bot says on its own initiative. Check-ins are templates, not
// LLM output, on purpose: they must be short, predictable and cheap. The LLM is
// used where understanding is needed (reading replies), not for boilerplate.

import type { CheckinReason, Member, Task } from "./domain.js";
import { formatLocal } from "./time.js";

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A clickable mention that works even for users without a @username. */
export function mention(m: Pick<Member, "user_id" | "display_name">): string {
  return `<a href="tg://user?id=${m.user_id}">${esc(m.display_name)}</a>`;
}

export function taskLine(t: Task, tz: string, opts: { assignee?: string; showStatus?: boolean } = {}): string {
  const bits = [`<b>#${t.id}</b> ${esc(t.title)}`];
  if (opts.assignee) bits.push(`— ${opts.assignee}`);
  const meta: string[] = [];
  if (opts.showStatus) meta.push(STATUS_LABEL[t.status]);
  if (t.priority === "high") meta.push("high priority");
  if (t.due_at) meta.push(`due ${formatLocal(new Date(t.due_at), tz)}`);
  if (t.status === "blocked" && t.blocked_reason) meta.push(`blocked: ${esc(t.blocked_reason)}`);
  if (meta.length) bits.push(`<i>(${meta.join(", ")})</i>`);
  return bits.join(" ");
}

export const STATUS_LABEL: Record<Task["status"], string> = {
  todo: "to do",
  in_progress: "in progress",
  blocked: "blocked",
  done: "done",
  cancelled: "cancelled",
};

const REASON_ASK: Record<CheckinReason, string> = {
  overdue: "was due {due}. Done, nearly there, or does the date need to move?",
  due_soon: "is due {due}. Still on track?",
  blocked_followup: "has been blocked for a while ({blocked}). Still stuck, or can I help unblock it?",
  stale: "— how's it going?",
  not_started: "hasn't been started yet. Still yours, and when do you expect to pick it up?",
};

function askLine(t: Task, reason: CheckinReason, tz: string): string {
  const text = REASON_ASK[reason]
    .replace("{due}", t.due_at ? formatLocal(new Date(t.due_at), tz) : "")
    .replace("{blocked}", esc(t.blocked_reason ?? "no reason given"));
  return `• <b>#${t.id}</b> ${esc(t.title)} ${text}`;
}

/** First ask. One message, all their tasks, a clear way to answer. */
export function checkinMessage(
  member: Member,
  items: { task: Task; reason: CheckinReason }[],
  tz: string,
  channel: "dm" | "group",
): string {
  const hello = channel === "dm" ? `Hi ${esc(firstName(member))}, quick check-in:` : `${mention(member)}, quick check-in:`;
  const lines = items.map((i) => askLine(i.task, i.reason, tz));
  const how =
    channel === "dm"
      ? "Just reply here in your own words, e.g. “#12 done, #14 blocked on API keys”."
      : "Reply to this message in your own words, e.g. “#12 done, #14 blocked on API keys”.";
  return [hello, ...lines, "", `<i>${how}</i>`].join("\n");
}

export function nudgeMessage(member: Member, tasks: Task[]): string {
  const ids = tasks.map((t) => `#${t.id}`).join(", ");
  return `Hi ${esc(firstName(member))}, just a nudge on ${ids}. A one-line reply is plenty, even “no change”.`;
}

export function groupEscalationMessage(member: Member, tasks: Task[]): string {
  const ids = tasks.map((t) => `#${t.id}`).join(", ");
  return `${mention(member)}, I haven't been able to get an update on ${ids}. Could you reply here with a quick status when you get a moment?`;
}

function firstName(m: Member): string {
  return m.display_name.split(/\s+/)[0] ?? m.display_name;
}

export function welcomeMessage(botUsername: string, chatId: number): string {
  return [
    "Hi! I'm the project manager for this group. Here's how I work:",
    "",
    `• <b>Tell me about work in plain language.</b> Mention me or reply to me, e.g. “@${esc(botUsername)} Gaurav will ship the login page by Friday, high priority”.`,
    "• <b>I check in privately</b> with whoever owns a task when it goes quiet, is due soon or is overdue. One short message, never more than twice a day, never at night or on weekends.",
    "• <b>I post a short status here every working morning</b>, and anyone can ask with /status.",
    "",
    `So I can message you privately, tap <a href="https://t.me/${esc(botUsername)}?start=${chatId}">this link</a> and press Start. /help lists commands.`,
  ].join("\n");
}

export const HELP_TEXT = [
  "<b>Talk to me normally</b> (mention me or reply to me): create, assign, update or close tasks.",
  "",
  "<b>Commands</b> (they work even if the AI is down):",
  "/tasks — open tasks",
  "/status — status report now",
  "/mine — your tasks",
  "/new &lt;title&gt; — create a task for yourself",
  "/done &lt;id&gt; [link] — mark a task done",
  "/block &lt;id&gt; &lt;reason&gt; — mark a task blocked",
  "/undo — revert your last change",
  "/lead — become the project lead (only if there is none)",
].join("\n");

export const UNDO_HINT = "\n<i>Reply “undo” to revert.</i>";
