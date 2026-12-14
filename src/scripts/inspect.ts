// Admin/debug view of the database. End users never see this; it's for the operator.
//   npm run inspect            all projects
//   npm run inspect -- <chatId> one project, with recent events and check-ins
import { loadConfig } from "../config.js";
import { openDb } from "../db/db.js";

const config = loadConfig({ TELEGRAM_BOT_TOKEN: "unused", ...process.env });
const db = openDb(config.DATABASE_PATH);
const chatArg = process.argv[2] ? Number(process.argv[2]) : undefined;

const projects = db
  .prepare(`SELECT * FROM projects ${chatArg ? "WHERE chat_id = ?" : ""}`)
  .all(...(chatArg ? [chatArg] : []));
console.log("\n== projects");
console.table(projects);

for (const p of projects as { chat_id: number }[]) {
  console.log(`\n== members of ${p.chat_id}`);
  console.table(db.prepare("SELECT user_id, username, display_name, dm_chat_id, last_seen_at FROM members WHERE chat_id = ?").all(p.chat_id));
  console.log(`\n== tasks of ${p.chat_id}`);
  console.table(
    db
      .prepare("SELECT id, title, status, priority, assignee_id, assignee_username, due_at, last_update_at, version FROM tasks WHERE chat_id = ? ORDER BY id")
      .all(p.chat_id),
  );
  console.log(`\n== check-in rounds of ${p.chat_id} (latest 20)`);
  console.table(
    db
      .prepare(
        `SELECT r.id, r.user_id, r.channel, r.attempt, r.status, r.first_asked_at, r.asked_at, group_concat(i.task_id || ':' || i.reason) AS items
         FROM checkin_rounds r LEFT JOIN checkin_items i ON i.round_id = r.id
         WHERE r.chat_id = ? GROUP BY r.id ORDER BY r.id DESC LIMIT 20`,
      )
      .all(p.chat_id),
  );
  console.log(`\n== task events of ${p.chat_id} (latest 20)`);
  console.table(
    db
      .prepare("SELECT id, task_id, actor_id, kind, payload, undone_at, created_at FROM task_events WHERE chat_id = ? ORDER BY id DESC LIMIT 20")
      .all(p.chat_id),
  );
}
db.close();
