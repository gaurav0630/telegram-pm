import { loadConfig } from "./config.js";
import { openDb } from "./db/db.js";
import { log, setLogLevel } from "./log.js";
import { createBot } from "./telegram/bot.js";
import { startScheduler } from "./scheduler/scheduler.js";

const config = loadConfig();
setLogLevel(config.LOG_LEVEL);

const db = openDb(config.DATABASE_PATH);
const bot = createBot(config.TELEGRAM_BOT_TOKEN, { db, defaultTimezone: config.DEFAULT_TIMEZONE });
const stopScheduler = startScheduler({ db, bot, tickSeconds: config.SCHEDULER_TICK_SECONDS });

const shutdown = async (signal: string) => {
  log.info("shutting down", { signal });
  stopScheduler();
  await bot.stop();
  db.close();
  process.exit(0);
};
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

await bot.start({
  allowed_updates: ["message", "edited_message", "my_chat_member", "callback_query"],
  onStart: (me) => log.info("bot started", { username: me.username }),
});
