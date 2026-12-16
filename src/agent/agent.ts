// The agent: understands a message and turns it into task changes via tools.
//
// It is stateless per message. What it "knows" is rebuilt from the database
// every time: open tasks, members, the speaker's open check-in, and the last
// few chat lines. Nothing important lives only in model context, so a restart,
// a model swap, or a failed call loses nothing.

import type Anthropic from "@anthropic-ai/sdk";
import type { Db } from "../db/db.js";
import type { Actor, Member, Project } from "../domain.js";
import { log } from "../log.js";
import { listMembers, memberLabel } from "../projects.js";
import { openRoundFor } from "../scheduler/checkins.js";
import { listTasks } from "../tasks/repo.js";
import { formatLocal, localDateKey } from "../time.js";
import { runGrokLoop } from "./grok.js";
import { anthropic, MODEL, textOf } from "./llm.js";

/** "claude" (default) or "grok" (xAI, OpenAI-compatible API). Read per call, after .env is loaded. */
export const llmProvider = (): "claude" | "grok" => (process.env.LLM_PROVIDER === "grok" ? "grok" : "claude");
import { describeTask, executeTool, TOOLS, type ToolContext } from "./tools.js";

const MAX_STEPS = 6;

export const SYSTEM_PROMPT = `You are the project manager for a small team. You live in their Telegram group and in private chats with members. You keep the task list accurate and help people say where their work stands, in as few words as possible.

On each message, you get the current project state and what was said. Decide what, if anything, changes, and apply it with tools.

How to act:
- Change tasks only with tools, and never claim a change a tool didn't confirm.
- Act on what was actually said. If the owner, the task or the date is genuinely unclear, ask one short question instead of guessing. Don't ask about things you can reasonably infer.
- Map everyday language: "on it / started" -> in_progress; "stuck / waiting on X" -> blocked with that reason; "done / shipped / merged" -> done; "drop it / not needed" -> cancelled. Progress without a status change ("halfway", "PR up") -> a note.
- Owners: "@username", a known member's name, or "me" for the speaker. If someone assigns work to an @username the bot hasn't seen, that's fine: it attaches when they show up.
- Dates: resolve "Friday", "tomorrow", "EOD", "next week" against the current local date given below. A date with no time means end of the working day.
- Match updates to existing open tasks by meaning, not exact title. Don't create a duplicate of an open task.
- A tool error is information: "not_authorized" means record what was said as a note and say you'll confirm with the owner. "needs_evidence" means ask for a link or one line of proof, and don't mark it done yet. An ambiguous name means ask which person.
- If the speaker is answering a check-in, handle every task they addressed in one go.
- Off-topic chat: answer briefly and naturally, without changing anything.

How to reply:
- 1 to 3 short lines of plain text: no markdown, headings or bullet lists unless you're listing several tasks.
- Refer to tasks as #id. Confirm exactly what changed (owner, date, status) so mistakes are easy to spot.
- Don't recite the whole board unless asked. Don't add pleasantries or offers of further help.`;

export interface AgentInput {
  db: Db;
  project: Project;
  actor: Actor;
  speaker: Member;
  text: string;
  channel: "group" | "dm";
  now: Date;
  source: { chatId: number; messageId: number };
  replyToText?: string;
}

export interface AgentResult {
  reply: string;
  mutated: boolean;
  steps: number;
  /** Tool calls attempted. Zero means the model decided the message wasn't about tasks. */
  toolCalls: number;
}

export function buildContext(input: AgentInput): string {
  const { db, project, now } = input;
  const tz = project.timezone;
  const members = listMembers(db, project.chat_id);
  const tasks = listTasks(db, project.chat_id);
  const nameOf = new Map(members.map((m) => [m.user_id, memberLabel(m)]));
  const taskLines = tasks.map((t) => {
    const owner = t.assignee_id !== null ? ` -> ${nameOf.get(t.assignee_id) ?? `user ${t.assignee_id}`}` : "";
    return `- ${describeTask(t, tz)}${owner}`;
  });
  const round = openRoundFor(db, project.chat_id, input.speaker.user_id);
  const history = db
    .prepare(
      `SELECT c.user_id, c.text, c.created_at, m.display_name FROM chat_log c
       LEFT JOIN members m ON m.chat_id = ? AND m.user_id = c.user_id
       WHERE c.chat_id = ? AND c.message_id != ? ORDER BY c.created_at DESC LIMIT 15`,
    )
    .all(project.chat_id, input.source.chatId, input.source.messageId) as {
    user_id: number | null;
    text: string;
    created_at: string;
    display_name: string | null;
  }[];

  const lines = [
    `Now: ${formatLocal(now, tz)} (${tz}). Today's date: ${localDateKey(now, tz)}.`,
    `Project: ${project.title}. Lead: ${project.lead_user_id ? (nameOf.get(project.lead_user_id) ?? "unknown") : "none"}.`,
    `Speaker: ${memberLabel(input.speaker)} (user ${input.speaker.user_id})${input.actor.isLead ? ", the project lead" : ""}. Channel: ${input.channel === "dm" ? "private chat" : "the group"}.`,
    "",
    "Members:",
    ...(members.length ? members.map((m) => `- ${memberLabel(m)} (user ${m.user_id})`) : ["- (none known yet)"]),
    "",
    "Open tasks:",
    ...(taskLines.length ? taskLines : ["- (none)"]),
  ];
  if (round) {
    lines.push(
      "",
      `The speaker has an open check-in (asked ${formatLocal(new Date(round.first_asked_at), tz)}) about: ${round.items
        .map((i) => `#${i.task_id} (${i.reason.replace("_", " ")})`)
        .join(", ")}.`,
    );
  }
  if (input.channel === "group" && history.length) {
    lines.push("", "Recent group chat (oldest first):");
    for (const h of history.reverse()) {
      const who = h.user_id === null ? "you (bot)" : (h.display_name ?? `user ${h.user_id}`);
      lines.push(`[${formatLocal(new Date(h.created_at), tz)}] ${who}: ${h.text.slice(0, 300)}`);
    }
  }
  if (input.replyToText) lines.push("", `The message replies to: "${input.replyToText.slice(0, 500)}"`);
  return lines.join("\n");
}

/** Run the tool loop for one incoming message. Throws if Claude is unreachable; the caller falls back. */
export async function runAgent(input: AgentInput): Promise<AgentResult> {
  const toolCtx: ToolContext = {
    db: input.db,
    chatId: input.project.chat_id,
    timezone: input.project.timezone,
    actor: input.actor,
    nowIso: input.now.toISOString(),
    source: input.source,
  };
  const userContent = `<context>\n${buildContext(input)}\n</context>\n\n<message from="${memberLabel(input.speaker)}">\n${input.text}\n</message>`;
  if (llmProvider() === "grok") return runGrokLoop(SYSTEM_PROMPT, userContent, toolCtx, MAX_STEPS);

  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: userContent }];

  let mutated = false;
  let toolCalls = 0;
  let lastText = "";
  for (let step = 1; step <= MAX_STEPS; step++) {
    const response = await anthropic.beta.messages.create({
      model: MODEL,
      max_tokens: 4000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default", // a policy refusal is retried on a fallback model server-side
      output_config: { effort: "low" }, // chat-sized decisions; keeps latency down
      system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
      tools: TOOLS,
      messages,
    });
    lastText = textOf(response).trim() || lastText;

    if (response.stop_reason === "refusal") {
      return { reply: "I can't help with that one.", mutated, steps: step, toolCalls };
    }
    if (response.stop_reason !== "tool_use") {
      return { reply: lastText || (mutated ? "Done." : "Noted."), mutated, steps: step, toolCalls };
    }

    // Append the whole assistant turn (thinking blocks included) and answer every tool call in one user turn.
    messages.push({ role: "assistant", content: response.content });
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const block of response.content) {
      if (block.type !== "tool_use") continue;
      toolCalls++;
      const out = executeTool(block.name, block.input, toolCtx);
      mutated ||= out.mutated;
      log.info("agent tool", { tool: block.name, input: block.input, ok: !out.isError, result: out.text });
      results.push({ type: "tool_result", tool_use_id: block.id, content: out.text, is_error: out.isError });
    }
    messages.push({ role: "user", content: results });
  }
  log.warn("agent hit step limit", { chatId: input.project.chat_id });
  return { reply: lastText || "I made some changes but couldn't finish; check /tasks.", mutated, steps: MAX_STEPS, toolCalls };
}
