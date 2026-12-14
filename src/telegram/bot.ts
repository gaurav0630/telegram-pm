import { Bot, type Context } from "grammy";
import type { Db } from "../db/db.js";
import { log } from "../log.js";

export interface BotDeps {
  db: Db;
  defaultTimezone: string;
}

export function createBot(token: string, deps: BotDeps): Bot {
  const bot = new Bot(token);
  const { db } = deps;

  // Idempotency: skip updates already handled (Telegram can redeliver after a restart).
  bot.use(async (ctx, next) => {
    const res = db
      .prepare("INSERT OR IGNORE INTO processed_updates (update_id) VALUES (?)")
      .run(ctx.update.update_id);
    if (res.changes === 0) return;
    await next();
  });

  // Bot added to / removed from a group -> register the project.
  bot.on("my_chat_member", async (ctx) => {
    const chat = ctx.chat;
    if (chat.type !== "group" && chat.type !== "supergroup") return;
    const status = ctx.myChatMember.new_chat_member.status;
    const active = status === "member" || status === "administrator" ? 1 : 0;
    db.prepare(
      `INSERT INTO projects (chat_id, title, timezone, active) VALUES (?, ?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET title = excluded.title, active = excluded.active`,
    ).run(chat.id, chat.title, deps.defaultTimezone, active);
    log.info("project membership changed", { chatId: chat.id, status });
    if (active) {
      const me = ctx.me.username;
      await ctx.reply(
        `Hi, I'm the project manager for this group.\n\n` +
          `Tell me about tasks in plain language, e.g. "@${me} Asha will ship the login page by Friday".\n` +
          `So I can ask you for updates privately, please open https://t.me/${me}?start=${chat.id} and tap Start.`,
      );
    }
  });

  // DM /start with a deep-link payload = the group chat id -> link the user's DM.
  bot.command("start", async (ctx) => {
    if (ctx.chat.type !== "private" || !ctx.from) return;
    const payload = Number(ctx.match);
    const updated = Number.isFinite(payload) && payload !== 0
      ? db.prepare("UPDATE members SET dm_chat_id = ? WHERE user_id = ? AND chat_id = ?")
          .run(ctx.chat.id, ctx.from.id, payload).changes
      : db.prepare("UPDATE members SET dm_chat_id = ? WHERE user_id = ?")
          .run(ctx.chat.id, ctx.from.id).changes;
    await ctx.reply(
      updated > 0
        ? "You're linked. I'll check in here privately about your tasks, and keep it short."
        : "Hi! Say something in your project group first so I know you're on the team, then tap Start again.",
    );
  });

  // Every group message: remember the speaker and the text.
  bot.on("message", async (ctx, next) => {
    if (isGroup(ctx) && ctx.from && !ctx.from.is_bot) {
      upsertMember(db, ctx);
      const text = ctx.message.text ?? ctx.message.caption;
      if (text) {
        db.prepare(
          `INSERT OR IGNORE INTO chat_log (chat_id, message_id, user_id, text, reply_to)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(ctx.chat.id, ctx.message.message_id, ctx.from.id, text,
              ctx.message.reply_to_message?.message_id ?? null);
      }
    }
    await next();
  });

  // TODO(Day 1): route mentions, replies to the bot, and DMs to the agent (src/agent/agent.ts).

  bot.catch((err) => {
    log.error("telegram handler failed", { error: String(err.error), update: err.ctx.update.update_id });
  });

  return bot;
}

function isGroup(ctx: Context): boolean {
  return ctx.chat?.type === "group" || ctx.chat?.type === "supergroup";
}

function upsertMember(db: Db, ctx: Context): void {
  const from = ctx.from!;
  const chat = ctx.chat!;
  const chatId = chat.id;
  const title = "title" in chat && chat.title ? chat.title : String(chatId);
  // A message can arrive before my_chat_member (bot was added earlier): make sure the project exists.
  db.prepare(
    `INSERT OR IGNORE INTO projects (chat_id, title, timezone) VALUES (?, ?, 'Asia/Kolkata')`,
  ).run(chatId, title);
  db.prepare(
    `INSERT INTO members (chat_id, user_id, username, display_name, last_seen_at)
     VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(chat_id, user_id) DO UPDATE SET
       username = excluded.username, display_name = excluded.display_name, last_seen_at = excluded.last_seen_at`,
  ).run(chatId, from.id, from.username ?? null, [from.first_name, from.last_name].filter(Boolean).join(" "));
}
