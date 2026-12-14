// Seed a real group with tasks in interesting states, so the next scheduler tick
// has something to do (stale, overdue, blocked, due soon, pending assignee).
//   npm run demo:seed -- <groupChatId>
// The group must already exist (add the bot, and have members say something first).
import { loadConfig } from "../config.js";
import { openDb } from "../db/db.js";
import { getProject, listMembers } from "../projects.js";
import { createTask, updateTask } from "../tasks/repo.js";

const config = loadConfig({ TELEGRAM_BOT_TOKEN: "unused", ...process.env });
const db = openDb(config.DATABASE_PATH);
const chatId = Number(process.argv[2]);
const project = Number.isInteger(chatId) ? getProject(db, chatId) : undefined;
if (!project) {
  console.error("Usage: npm run demo:seed -- <groupChatId>   (see `npm run inspect` for ids)");
  process.exit(1);
}
const members = listMembers(db, chatId);
if (members.length === 0) {
  console.error("No members known yet: say something in the group first.");
  process.exit(1);
}

const h = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const who = (i: number) => members[i % members.length]!.user_id;
const system = { userId: project.lead_user_id, isLead: true };

const login = createTask(db, { chatId, title: "Build login page", assigneeId: who(0), priority: "high", dueAt: h(30), status: "in_progress" }, system, h(-30));
const api = createTask(db, { chatId, title: "Payments API integration", assigneeId: who(1), status: "in_progress" }, system, h(-50));
updateTask(db, chatId, api.id, { status: "blocked", blockedReason: "waiting on sandbox API keys" }, system, h(-28));
createTask(db, { chatId, title: "Write onboarding emails", assigneeId: who(0), dueAt: h(-3) }, system, h(-72));
createTask(db, { chatId, title: "Landing page copy", assigneeId: who(1), dueAt: h(10), status: "in_progress" }, system, h(-12));
createTask(db, { chatId, title: "Set up error monitoring", assigneeId: who(2) }, system, h(-60));
const done = createTask(db, { chatId, title: "Pick a database", assigneeId: who(0) }, system, h(-40));
updateTask(db, chatId, done.id, { status: "done" }, system, h(-5));
createTask(db, { chatId, title: "Design review", assigneeUsername: "new_designer" }, system, h(-2));

console.log(`Seeded ${project.title} (${chatId}) with 7 tasks for ${members.map((m) => m.display_name).join(", ")}. Login is #${login.id}.`);
db.close();
