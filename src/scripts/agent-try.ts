// Try the agent without Telegram, against a throwaway in-memory project.
// Developer tool for checking prompt/tool behaviour against the real Claude API.
//   npm run agent:try -- "Gaurav will build the login page by Friday, high priority"
//   npm run agent:try -- "login is done" "#1 is blocked on design"   (messages run in sequence)
import { runAgent } from "../agent/agent.js";
import { openDb } from "../db/db.js";
import { ensureProject, getMember, getProject, linkDm, setLead, upsertMember } from "../projects.js";
import { listTasks } from "../tasks/repo.js";

try {
  process.loadEnvFile();
} catch {
  /* optional */
}

const messages = process.argv.slice(2);
if (!messages.length) {
  console.error('Usage: npm run agent:try -- "message" ["next message" ...]');
  process.exit(1);
}

const db = openDb(":memory:");
const CHAT = -1;
const t = new Date().toISOString();
ensureProject(db, CHAT, "Playground", process.env.DEFAULT_TIMEZONE ?? "Asia/Kolkata", t);
upsertMember(db, CHAT, { id: 1, first_name: "Lena", username: "lena" }, t);
upsertMember(db, CHAT, { id: 2, first_name: "Gaurav", last_name: "Verma", username: "gaurav" }, t);
upsertMember(db, CHAT, { id: 3, first_name: "Ravi" }, t);
setLead(db, CHAT, 1);
linkDm(db, CHAT, 2, 2);

// Speaker: Lena (lead) unless the message starts with "gaurav:" or "ravi:".
let msgId = 1;
for (const raw of messages) {
  const m = /^(lena|gaurav|ravi):\s*(.*)$/i.exec(raw);
  const speakerId = m ? { lena: 1, gaurav: 2, ravi: 3 }[m[1]!.toLowerCase() as "lena" | "gaurav" | "ravi"] : 1;
  const text = m ? m[2]! : raw;
  const project = getProject(db, CHAT)!;
  const speaker = getMember(db, CHAT, speakerId)!;
  const started = Date.now();
  const res = await runAgent({
    db,
    project,
    actor: { userId: speakerId, isLead: speakerId === project.lead_user_id },
    speaker,
    text,
    channel: "group",
    now: new Date(),
    source: { chatId: CHAT, messageId: msgId++ },
  });
  console.log(`\n${speaker.display_name}: ${text}\nbot (${res.steps} steps, ${Date.now() - started}ms): ${res.reply}`);
}
console.log("\nTasks now:");
console.table(listTasks(db, CHAT, { statuses: ["todo", "in_progress", "blocked", "done", "cancelled"] }).map((x) => ({
  id: x.id,
  title: x.title,
  status: x.status,
  assignee: x.assignee_id ?? x.assignee_username,
  due: x.due_at,
  priority: x.priority,
})));
