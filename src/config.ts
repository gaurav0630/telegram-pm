import { z } from "zod";

// Load .env if present (Node >= 21 built-in, no dotenv dependency).
try {
  process.loadEnvFile();
} catch {
  /* no .env file: rely on the real environment */
}

const Env = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(1, "TELEGRAM_BOT_TOKEN is required"),
  ANTHROPIC_MODEL: z.string().default("claude-opus-5-5"),
  DATABASE_PATH: z.string().default("./data/pm.db"),
  DEFAULT_TIMEZONE: z
    .string()
    .default("Asia/Kolkata")
    .refine((tz) => {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    }, "not a valid IANA timezone"),
  SCHEDULER_TICK_SECONDS: z.coerce.number().int().positive().default(60),
  /** Comma-separated Telegram user ids allowed to use /debug_* commands (demo time travel). */
  ADMIN_USER_IDS: z
    .string()
    .default("")
    .transform((s) => new Set(s.split(",").map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0))),
  /** Start with the app clock shifted by this many hours (demo/testing). */
  TIME_OFFSET_HOURS: z.coerce.number().default(0),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}
