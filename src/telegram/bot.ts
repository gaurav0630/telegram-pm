// Telegram handlers. This layer decides WHEN the agent is invoked and turns
// results into replies; it holds no business rules of its own.
//
// The agent runs when a message is addressed to the bot (mention, reply, DM),
// and passively, silently unless something changed, when a message references
// a task id ("#12 done") or comes from someone with an open public check-in.
// Everything else is only logged (for context), never sent to the LLM.

import { autoRetry } from "@grammyjs/auto-retry";
import { Bot, type Context } from "grammy";
import { advanceClock, clockOffsetHours, now, nowIso } from "../clock.js";
import { tx, type Db } from "../db/db.js";
import type { Actor, Member, Project, Task } from "../domain.js";
import { runAgent } from "../agent/agent.js";
import { log } from "../log.js";
import { esc, HELP_TEXT, STATUS_LABEL, taskLine, UNDO_HINT, welcomeMessage } from "../messages.js";
import {
  ensureProject,
  getMember,
  getProject,
  linkDm,
  listMembers,
  projectsOfUser,
  setLead,
  setProjectActive,
  upsertMember,
} from "../projects.js";
import { answerOpenRound, openRoundFor } from "../scheduler/checkins.js";
import { gatherDigest, renderDigest } from "../scheduler/digest.js";
import { createTask, listTasks, RepoError, undoLastChange, updateTask } from "../tasks/repo.js";
import { telegramMessenger, type Messenger } from "./messenger.js";

export interface BotDeps {
  db: Db;
  defaultTimezone: string;
  adminIds: Set<number>;
  /** Set by index.ts once the scheduler exists (for /debug_tick). */
  hooks: { tickNow?: () => Promise<void> };
}

interface Scope {
  project: Project;
  member: Member;
  actor: Actor;
}

export function createBot(token: string, deps: BotDeps): { bot: Bot; messenger: Messenger } {
  const bot = new Bot(token);
  const { db } = deps;
  bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 30 })); // Telegram 429s / 5xx
  const messenger = telegramMessenger(bot.api, db);

  const reply = (ctx: Context, html: string) =>
    messenger.send(ctx.chat!.id, html, { replyTo: ctx.msg?.message_id });

  // Idempotency: Telegram can redeliver an update after a restart. Handle each once.
  bot.use(async (ctx, next) => {
    const res = db
      .prepare("INSERT OR IGNORE INTO processed_updates (update_id, processed_at) VALUES (?, ?)")
      .run(ctx.update.update_id, nowIso());
    if (res.changes === 0) return;
    await next();
  });

  // ---------- membership & onboarding ----------

  bot.on("my_chat_member", async (ctx) => {
    const chat = ctx.chat;
    if (chat.type !== "group" && chat.type !== "supergroup") return;
    const status = ctx.myChatMember.new_chat_member.status;
    const active = status === "member" || status === "administrator";
    const wasIn = ["member", "administrator", "creator", "restricted"].includes(ctx.myChatMember.old_chat_member.status);
    const project = ensureProject(db, chat.id, chat.title, deps.defaultTimezone, nowIso());
    setProjectActive(db, chat.id, active);
    log.info("project membership changed", { chatId: chat.id, status });
    if (!active || wasIn) return; // removed, or just promoted/demoted: no second welcome
    // Whoever added the bot is the lead until someone runs /lead.
    if (!ctx.from.is_bot) {
      upsertMember(db, chat.id, ctx.from, nowIso());
      if (!project.lead_user_id) setLead(db, chat.id, ctx.from.id);
    }
    await messenger.send(chat.id, welcomeMessage(ctx.me.username ?? "", chat.id));
  });

  // Groups that get upgraded to supergroups change chat id. Carry the project over.
  bot.on("message:migrate_to_chat_id", (ctx) => {
    migrateChat(db, ctx.chat.id, ctx.message.migrate_to_chat_id);
    log.info("chat migrated", { from: ctx.chat.id, to: ctx.message.migrate_to_chat_id });
  });

  bot.on("message:new_chat_members", (ctx) => {
    if (!isGroup(ctx)) return;
    ensureGroupProject(ctx);
    for (const u of ctx.message.new_chat_members) if (!u.is_bot) upsertMember(db, ctx.chat.id, u, nowIso());
  });

  // DM /start: the deep link from the group carries the group's chat id.
  bot.command("start", async (ctx) => {
    if (ctx.chat.type !== "private" || !ctx.from) return;
    const from = ctx.from;
    const payload = Number(ctx.match);
    let linked = 0;
    if (Number.isInteger(payload) && payload !== 0 && getProject(db, payload)) {
      // Verify with Telegram that they're really in that group before linking.
      const cm = await ctx.api.getChatMember(payload, from.id).catch(() => null);
      if (cm && !["left", "kicked"].includes(cm.status)) {
        upsertMember(db, payload, from, nowIso());
        linkDm(db, payload, from.id, ctx.chat.id);
        linked++;
      }
    } else {
      for (const m of projectsOfUser(db, from.id)) {
        linkDm(db, m.chat_id, from.id, ctx.chat.id);
        linked++;
      }
    }
    await reply(
      ctx,
      linked > 0
        ? "You're linked. I'll check in here privately about your tasks: short messages, working hours only. You can also just tell me updates here anytime."
        : "Hi! Add me to your team's group, then tap the link I post there, so I know which project you're on.",
    );
  });

  // ---------- commands (deterministic; they work when the LLM doesn't) ----------

  bot.command("help", (ctx) => reply(ctx, HELP_TEXT));

  bot.command("tasks", async (ctx) => {
    const s = scopeFor(ctx);
    if (!s) return noProject(ctx);
    await reply(ctx, renderTaskList(db, s.project));
  });

  bot.command("mine", async (ctx) => {
    const s = scopeFor(ctx);
    if (!s) return noProject(ctx);
    const tasks = listTasks(db, s.project.chat_id, { assigneeId: s.member.user_id });
    await reply(
      ctx,
      tasks.length
        ? ["<b>Your open tasks</b>", ...tasks.map((t) => `• ${taskLine(t, s.project.timezone, { showStatus: true })}`)].join("\n")
        : "You have no open tasks.",
    );
  });

  bot.command("status", async (ctx) => {
    const s = scopeFor(ctx);
    if (!s) return noProject(ctx);
    await reply(ctx, renderDigest(gatherDigest(db, s.project, now()), { onDemand: true }) ?? "Nothing to report.");
  });

  bot.command("new", async (ctx) => {
    const s = scopeFor(ctx);
    if (!s) return noProject(ctx);
    const title = ctx.match.trim();
    if (!title) return reply(ctx, "Usage: /new &lt;title&gt;");
    const t = createTask(db, { chatId: s.project.chat_id, title, assigneeId: s.member.user_id }, s.actor, nowIso(), src(ctx));
    await reply(ctx, `Created ${taskLine(t, s.project.timezone)}, assigned to you.${UNDO_HINT}`);
  });

  bot.command("done", async (ctx) => {
    const s = scopeFor(ctx);
    if (!s) return noProject(ctx);
    const [idStr, ...rest] = ctx.match.trim().split(/\s+/);
    const id = Number(idStr?.replace("#", ""));
    if (!Number.isInteger(id) || id <= 0) return reply(ctx, "Usage: /done &lt;id&gt; [link or proof]");
    await mutate(ctx, s, () =>
      updateTask(db, s.project.chat_id, id, { status: "done", evidence: rest.join(" ") || undefined }, s.actor, nowIso(), src(ctx)),
    );
  });

  bot.command("block", async (ctx) => {
    const s = scopeFor(ctx);
    if (!s) return noProject(ctx);
    const [idStr, ...rest] = ctx.match.trim().split(/\s+/);
    const id = Number(idStr?.replace("#", ""));
    if (!Number.isInteger(id) || id <= 0 || rest.length === 0) return reply(ctx, "Usage: /block &lt;id&gt; &lt;what it's waiting on&gt;");
    await mutate(ctx, s, () =>
      updateTask(db, s.project.chat_id, id, { status: "blocked", blockedReason: rest.join(" ") }, s.actor, nowIso(), src(ctx)),
    );
  });

  bot.command("undo", async (ctx) => {
    const s = scopeFor(ctx);
    if (!s) return noProject(ctx);
    await doUndo(ctx, s);
  });

  bot.command("lead", async (ctx) => {
    const s = scopeFor(ctx);
    if (!s) return noProject(ctx);
    const target = ctx.match.trim().replace(/^@/, "").toLowerCase();
    const current = s.project.lead_user_id;
    if (current && current !== s.member.user_id) {
      const lead = getMember(db, s.project.chat_id, current);
      return reply(ctx, `${esc(lead?.display_name ?? "Someone")} is the lead. They can hand over with /lead @username.`);
    }
    if (!target) {
      setLead(db, s.project.chat_id, s.member.user_id);
      return reply(ctx, "You're the project lead: you'll be able to close any task, and silences show up in the daily status.");
    }
    const next = listMembers(db, s.project.chat_id).find((m) => m.username === target);
    if (!next) return reply(ctx, `I haven't seen @${esc(target)} in this group yet.`);
    setLead(db, s.project.chat_id, next.user_id);
    await reply(ctx, `${esc(next.display_name)} is now the project lead.`);
  });

  // ---------- admin/debug (only for ADMIN_USER_IDS; for demos) ----------

  bot.command("debug_timewarp", async (ctx) => {
    if (!deps.adminIds.has(ctx.from?.id ?? 0)) return;
    const hours = Number(ctx.match.trim());
    if (!ctx.match.trim() || !Number.isFinite(hours)) {
      await reply(ctx, "Usage: /debug_timewarp &lt;hours&gt;");
      return;
    }
    advanceClock(hours);
    await reply(ctx, `Clock moved ${hours}h. Offset is now ${clockOffsetHours()}h; app time ${esc(now().toISOString())}.`);
    await deps.hooks.tickNow?.();
  });

  bot.command("debug_tick", async (ctx) => {
    if (!deps.adminIds.has(ctx.from?.id ?? 0)) return;
    await deps.hooks.tickNow?.();
    await reply(ctx, "Tick done.");
  });

  // ---------- free text ----------

  bot.on("message", async (ctx) => {
    const text = ctx.message.text ?? ctx.message.caption;
    if (!ctx.from || ctx.from.is_bot || !text) return;
    if (text.startsWith("/")) return; // unknown command: don't send it to the LLM

    if (isGroup(ctx)) {
      ensureGroupProject(ctx);
      upsertMember(db, ctx.chat.id, ctx.from, nowIso());
      db.prepare(
        `INSERT OR IGNORE INTO chat_log (chat_id, message_id, user_id, text, reply_to, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(ctx.chat.id, ctx.message.message_id, ctx.from.id, text, ctx.message.reply_to_message?.message_id ?? null, nowIso());

      const addressed = isAddressedToBot(ctx, text);
      const passive = !addressed && (/#\d+/.test(text) || hasOpenGroupRound(db, ctx.chat.id, ctx.from.id));
      if (!addressed && !passive) return;
      const s = scopeFor(ctx)!;
      return handleText(ctx, s, stripMention(text, ctx.me.username ?? ""), "group", passive);
    }

    if (ctx.chat.type === "private") {
      const s = scopeFor(ctx);
      if (!s) return noProject(ctx);
      return handleText(ctx, s, text, "dm", false);
    }
  });

  async function handleText(ctx: Context, s: Scope, text: string, channel: "group" | "dm", passive: boolean) {
    // "undo" is handled without the LLM: it must work even when the model doesn't.
    if (/^\s*(undo|revert)\s*[.!]?\s*$/i.test(text)) return doUndo(ctx, s);

    await ctx.replyWithChatAction("typing").catch(() => {});
    const replyTo = ctx.msg?.reply_to_message;
    try {
      const result = await runAgent({
        db,
        project: s.project,
        actor: s.actor,
        speaker: s.member,
        text,
        channel,
        now: now(),
        source: { chatId: ctx.chat!.id, messageId: ctx.msg!.message_id },
        replyToText: replyTo?.text ?? replyTo?.caption,
      });
      // A reply from someone with an open check-in counts as answering it.
      if (!passive || result.mutated) answerOpenRound(db, s.project.chat_id, s.member.user_id, nowIso());
      // Overheard and not about tasks: stay quiet. If it touched a task (even if the change was refused,
      // e.g. a proof request), reply so the person knows.
      if (passive && result.toolCalls === 0) return;
      await reply(ctx, esc(result.reply) + (result.mutated ? UNDO_HINT : ""));
    } catch (err) {
      log.error("agent failed", { error: String(err), chatId: s.project.chat_id });
      if (passive) return;
      await reply(
        ctx,
        "Sorry, I couldn't process that just now, so nothing changed. Commands still work: /done, /block, /new, /tasks (see /help).",
      );
    }
  }

  async function doUndo(ctx: Context, s: Scope) {
    try {
      const r = undoLastChange(db, s.project.chat_id, s.actor, nowIso(), src(ctx));
      await reply(
        ctx,
        r.reverted === "created"
          ? `Undone: removed #${r.task.id} ${esc(r.task.title)}.`
          : `Undone. ${taskLine(r.task, s.project.timezone, { showStatus: true })}`,
      );
    } catch (err) {
      if (err instanceof RepoError) return void (await reply(ctx, esc(err.message)));
      throw err;
    }
  }

  async function mutate(ctx: Context, s: Scope, fn: () => Task) {
    try {
      const t = fn();
      answerOpenRound(db, s.project.chat_id, s.member.user_id, nowIso());
      await reply(ctx, `Updated ${taskLine(t, s.project.timezone, { showStatus: true })}.${UNDO_HINT}`);
    } catch (err) {
      if (err instanceof RepoError) {
        const hint = err.code === "needs_evidence" ? " Add it after the id, e.g. /done 12 https://github.com/…/pull/3" : "";
        return void (await reply(ctx, esc(err.message) + hint));
      }
      throw err;
    }
  }

  function ensureGroupProject(ctx: Context) {
    const chat = ctx.chat!;
    const title = "title" in chat && chat.title ? chat.title : String(chat.id);
    // A message can arrive before my_chat_member (bot added while offline).
    if (!getProject(db, chat.id)) ensureProject(db, chat.id, title, deps.defaultTimezone, nowIso());
  }

  /** Resolve which project and member a message belongs to. In DMs: the user's most recently active project. */
  function scopeFor(ctx: Context): Scope | null {
    if (!ctx.from) return null;
    let project: Project | undefined;
    if (isGroup(ctx)) {
      ensureGroupProject(ctx);
      upsertMember(db, ctx.chat!.id, ctx.from, nowIso());
      project = getProject(db, ctx.chat!.id);
    } else {
      const memberships = projectsOfUser(db, ctx.from.id);
      // Prefer the project where we're waiting on this person's answer.
      const withRound = memberships.find((m) => openRoundFor(db, m.chat_id, ctx.from!.id));
      const chosen = withRound ?? memberships[0];
      project = chosen ? getProject(db, chosen.chat_id) : undefined;
    }
    if (!project) return null;
    const member = getMember(db, project.chat_id, ctx.from.id);
    if (!member) return null;
    return { project, member, actor: { userId: member.user_id, isLead: project.lead_user_id === member.user_id } };
  }

  async function noProject(ctx: Context) {
    await reply(ctx, "I don't know which project you're on yet. Say something in your team's group (where I've been added) first.");
  }

  bot.catch((err) => {
    log.error("telegram handler failed", { error: String(err.error), update: err.ctx.update.update_id });
  });

  return { bot, messenger };
}

// ---------- helpers ----------

function isGroup(ctx: Context): boolean {
  return ctx.chat?.type === "group" || ctx.chat?.type === "supergroup";
}

function src(ctx: Context) {
  return { chatId: ctx.chat?.id, messageId: ctx.msg?.message_id };
}

function isAddressedToBot(ctx: Context, text: string): boolean {
  const me = ctx.me;
  if (ctx.msg?.reply_to_message?.from?.id === me.id) return true;
  const entities = ctx.msg?.entities ?? ctx.msg?.caption_entities ?? [];
  for (const e of entities) {
    if (e.type === "mention" && text.slice(e.offset, e.offset + e.length).toLowerCase() === `@${(me.username ?? "").toLowerCase()}`) return true;
    if (e.type === "text_mention" && e.user.id === me.id) return true;
  }
  return false;
}

function stripMention(text: string, username: string): string {
  return text.replace(new RegExp(`@${username}\\b`, "ig"), "").trim() || text;
}

/** They were asked publicly (no DM link) and are now talking in the group: probably answering. */
function hasOpenGroupRound(db: Db, chatId: number, userId: number): boolean {
  return openRoundFor(db, chatId, userId)?.channel === "group";
}

function renderTaskList(db: Db, project: Project): string {
  const tasks = listTasks(db, project.chat_id);
  if (!tasks.length) return "No open tasks. Tell me what's next!";
  const names = new Map(listMembers(db, project.chat_id).map((m) => [m.user_id, esc(m.display_name)]));
  const out = [`<b>Open tasks — ${esc(project.title)}</b>`];
  for (const status of ["blocked", "in_progress", "todo"] as const) {
    const group = tasks.filter((t) => t.status === status);
    if (!group.length) continue;
    out.push("", `<b>${STATUS_LABEL[status]}</b>`);
    for (const t of group) {
      const who = t.assignee_id !== null ? (names.get(t.assignee_id) ?? "?") : t.assignee_username ? `@${esc(t.assignee_username)}` : "<i>unassigned</i>";
      out.push(`• ${taskLine(t, project.timezone, { assignee: who })}`);
    }
  }
  return out.join("\n");
}

const CHAT_TABLES = ["projects", "members", "tasks", "task_events", "checkin_rounds", "pings", "chat_log", "sent_digests"];

function migrateChat(db: Db, from: number, to: number): void {
  tx(db, () => {
    db.exec("PRAGMA defer_foreign_keys = ON");
    for (const t of CHAT_TABLES) db.prepare(`UPDATE ${t} SET chat_id = ? WHERE chat_id = ?`).run(to, from);
    db.prepare("UPDATE checkin_rounds SET sent_chat_id = ? WHERE sent_chat_id = ?").run(to, from);
  });
}

