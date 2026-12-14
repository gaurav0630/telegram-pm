// Outbound messages behind a tiny interface, so the scheduler can be tested
// with a fake and every bot message is logged into chat_log (the agent needs
// to see its own questions to understand replies to them).

import { GrammyError, type Api } from "grammy";
import { nowIso } from "../clock.js";
import type { Db } from "../db/db.js";

export interface Messenger {
  /** Send Telegram-HTML text. Returns the message id. Throws CannotDmError on 403. */
  send(chatId: number, html: string, opts?: { replyTo?: number }): Promise<number>;
}

/** The user blocked the bot or never started it. */
export class CannotDmError extends Error {
  constructor(public readonly chatId: number) {
    super(`cannot message chat ${chatId}`);
    this.name = "CannotDmError";
  }
}

export function telegramMessenger(api: Api, db: Db): Messenger {
  return {
    async send(chatId, html, opts) {
      try {
        const msg = await api.sendMessage(chatId, html, {
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          ...(opts?.replyTo ? { reply_parameters: { message_id: opts.replyTo, allow_sending_without_reply: true } } : {}),
        });
        logBotMessage(db, chatId, msg.message_id, html, opts?.replyTo);
        return msg.message_id;
      } catch (err) {
        if (err instanceof GrammyError && err.error_code === 403) throw new CannotDmError(chatId);
        throw err;
      }
    },
  };
}

export function logBotMessage(db: Db, chatId: number, messageId: number, html: string, replyTo?: number): void {
  const text = html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  db.prepare(
    `INSERT OR IGNORE INTO chat_log (chat_id, message_id, user_id, text, reply_to, created_at) VALUES (?, ?, NULL, ?, ?, ?)`,
  ).run(chatId, messageId, text, replyTo ?? null, nowIso());
}
