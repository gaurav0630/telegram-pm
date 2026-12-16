import { setClockOffsetHours } from "./clock.js";
import { loadConfig } from "./config.js";
import { openDb } from "./db/db.js";
import { log, setLogLevel } from "./log.js";
import { createBot, type BotDeps } from "./telegram/bot.js";
import { startScheduler } from "./scheduler/scheduler.js";

const config = loadConfig();
setLogLevel(config.LOG_LEVEL);
setClockOffsetHours(config.TIME_OFFSET_HOURS);

const db = openDb(config.DATABASE_PATH);
const hooks: BotDeps["hooks"] = {};
const { bot, messenger } = createBot(config.TELEGRAM_BOT_TOKEN, {
  db,
  defaultTimezone: config.DEFAULT_TIMEZONE,
  adminIds: config.ADMIN_USER_IDS,
  hooks,
});
const scheduler = startScheduler({ db, messenger, tickSeconds: config.SCHEDULER_TICK_SECONDS });
hooks.tickNow = scheduler.tickNow;

await bot.api.setMyCommands([
  { command: "tasks", description: "Open tasks" },
  { command: "status", description: "Status report now" },
  { command: "mine", description: "Your tasks" },
  { command: "new", description: "Create a task for yourself" },
  { command: "done", description: "Mark a task done: /done <id> [link]" },
  { command: "block", description: "Mark a task blocked: /block <id> <reason>" },
  { command: "undo", description: "Revert your last change" },
  { command: "help", description: "How I work" },
]);

const shutdown = async (signal: string) => {
  log.info("shutting down", { signal });
  scheduler.stop();
  await bot.stop();
  db.close();
  process.exit(0);
};
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

await bot.start({
  allowed_updates: ["message", "my_chat_member"],
  onStart: (me) => log.info("bot started", { username: me.username, provider: process.env.LLM_PROVIDER === "grok" ? "grok" : "claude", model: process.env.LLM_PROVIDER === "grok" ? (process.env.GROK_MODEL ?? "grok-4") : config.ANTHROPIC_MODEL }),
});
