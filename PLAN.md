# Build plan: 2 days

> **Status (14 Dec):** Day 1 and Day 2 AM code is implemented and tested (`npm test`: 67 passing). Remaining before submission: create the bot and `.env`, live-test in a real group, deploy, record the walkthrough, send the questions below to Manoj.

Deadline: deliver by end of Day 2. Rule from the brief: **scope down, not up**. Every block ends with something that works end-to-end and gets committed.

## The core idea (decide once, then build)

**Code decides *when* and *who*. Claude decides *what* and *understands replies*.**

- A deterministic policy (plain TypeScript, unit-tested) picks which tasks need an update, from whom, through which channel, and whether the person's ping budget allows it. This is what keeps the bot from spamming, and it is testable without an LLM.
- Claude (via tool calls) turns free text into task changes ("Gaurav will do login by Fri" → create task, assign, set due date), writes the check-in and digest messages, and reads replies ("almost done, waiting on API keys" → status=blocked, reason).
- Every change is written to `task_events` with the message that caused it, so the agent can explain itself and undo mistakes.

## Definitions (the product choices)

- **Project** = one Telegram group. **Task** = title, assignee, status (todo / in_progress / blocked / done / cancelled), optional due date and priority. Nothing more: no subtasks, sprints, story points or dependencies.
- **Who it asks**: only the assignee about their own tasks. The lead (whoever added the bot, or `/lead`) only hears about escalations.
- **When it asks** (the check-in policy):
  - Task `in_progress` with no update for 24h (working hours only) → check in.
  - Due within 24h and not done → check in.
  - Overdue → check in, then escalate.
  - Blocked → follow up after 24h on whether it is unblocked.
- **How it avoids being annoying**:
  - One DM per person per check-in round that bundles *all* their stale tasks, never one ping per task.
  - At most 2 check-ins per person per day. Quiet hours (default 20:00–09:00 local) and weekends skipped.
  - Anyone who updated a task in the group in the last N hours counts as updated: the bot never asks for what it already heard.
  - Escalation ladder for no reply: DM → (after 4 working hours) DM nudge → (after 1 working day) a gentle group mention → flag in the lead's digest. It stops there; it never nags forever.
- **Status cadence**: one daily digest in the group at a fixed local time (default 10:00): done since yesterday, in progress, blocked, overdue, who hasn't replied. It is skipped if nothing changed. `/status` gives it on demand.
- **Recovering from being wrong, ignored or lied to**:
  - Wrong: when the agent changes something from an ambiguous message, it confirms in one line ("Got it: login page → Gaurav, due Fri. Reply 'undo' to revert."). `undo` reverts the last event.
  - Ignored: the escalation ladder above, then it gives up and surfaces the silence in the digest.
  - Lied to / contradicted: claims are recorded with who said them. If a task marked done gets reopened, or two people disagree, the agent asks the assignee in the group instead of picking a side. "Done" on a high-priority task asks for a link or proof.

## Consciously left out (put these in the README)

Web dashboard (forbidden), multi-project per group, subtasks/dependencies, calendar or GitHub integrations, voice messages, i18n, webhook deployment (long polling is enough for a demo), multi-instance scaling (SQLite + a single process).

---

## Day 0: now (1–2 h)

- [x] Scaffold the project (done: TS strict, grammY, SQLite schema, scheduler loop, tests passing).
- [ ] Create the bot in BotFather, **disable privacy mode**, put the token in `.env`. Run `npm run llm:ping` and `npm run dev`.
- [ ] Create a test group with 2 accounts (yours + a second phone/Telegram Desktop account). Add the bot and check that `projects` and `members` rows appear (`sqlite3 data/pm.db 'select * from members'`).
- [ ] **Send Manoj your questions on Telegram now** (see the end of this file). Don't wait for replies; build on your stated assumptions.
- [ ] First commit and push to a GitHub repo.

## Day 1 AM: task management through chat (≈4 h)

1. `src/tasks/repo.ts`: the task functions `createTask`, `assignTask`, `updateStatus`, `addNote`, `setDue`, `listTasks` and `undoLastEvent`. Each one writes a `task_events` row inside `tx()` and bumps `version` (`UPDATE … WHERE id=? AND version=?`; on 0 rows changed, re-read and retry once). Unit-test these.
2. `src/agent/tools.ts`: Claude tool definitions that wrap the repo (strict JSON schemas, zod validation of tool inputs). Tools: `create_task`, `update_task`, `list_tasks`, `find_member`, `undo_last_change`.
3. `src/agent/agent.ts`: a manual tool-use loop on the Messages API (`claude-opus-5-5`, `effort: "low"` for chat, `fallbacks: "default"`). Context per call is the frozen system prompt (cacheable), plus the project's open tasks, member list and the last ~20 chat_log lines, plus the new message. Cap the loop at ~6 iterations.
4. Wire `bot.ts`: route to the agent when the bot is @mentioned, replied to, or DM'd. Don't send every group message to the LLM; it's slow, costly and creepy. Optional cheap upgrade: a keyword prefilter ("done", "blocked", "will do", task ids) for passive updates.
5. Slash commands as a deterministic fallback when the LLM is down: `/tasks`, `/status`, `/done <id>`, `/help`.
6. Bot replies: short confirmation + "reply 'undo' to revert".

**Done when:** in the group, "@bot Gaurav will build the login page by Friday, high priority" creates an assigned task, `/tasks` shows it, and "@bot login is done" closes it.

## Day 1 PM: pulling updates (≈4 h)

1. `src/scheduler/policy.ts`: a **pure function** `decideCheckins(now, tasks, members, checkins, project) → CheckinPlan[]`. It implements the rules above: staleness, due soon, overdue, blocked follow-up, quiet hours, weekends, the daily cap, bundling per person, and skipping anyone recently active. **Test this heavily with vitest**; it is the best thing to show reviewers.
2. Use timezone math via `Intl.DateTimeFormat` with the project timezone. No new dependency.
3. Send: DM if `dm_chat_id` is known, else a group mention (`[name](tg://user?id=…)`). Claude writes the message text from the plan (with `effort: "low"`), and a template is the fallback if the call fails. Insert the `checkins` row *before* sending; on send failure mark it `cancelled`.
4. Handle replies: when someone answers a DM, or replies to the check-in message, attach the open check-in, run the agent to apply updates, and mark it `answered`.
5. Handle a 403 from Telegram (user blocked the bot): clear `dm_chat_id` and fall back to the group.

**Done when:** you backdate a task's `last_update_at` in SQLite and, within one tick, the assignee gets one bundled DM. Replying "blocked on API keys" updates the task.

## Day 2 AM: status + escalation + robustness (≈4 h)

1. Daily digest: once per project per day (guarded by `sent_digests` with `INSERT OR IGNORE`, so restarts never double-post). Use a deterministic data section + a 1–2 line Claude summary on top. `/status` runs it on demand.
2. Escalation: the scheduler expires unanswered check-ins and moves them up the ladder. Silence shows up in the digest ("No reply from Ravi on 2 tasks since Tue").
3. Wrong/lied-to handling: `undo`, a confirmation on ambiguous changes, a proof request on "done" for high-priority tasks, and a clarifying question in the group on conflicting claims.
4. Failure handling: Claude errors fall back to templates/commands (use the SDK's typed errors; it already retries 2×). Telegram 429 → install `@grammyjs/auto-retry`. Every handler is idempotent via `processed_updates`.
5. Small admin/debug surface for yourself only: `npm run inspect` prints tasks/check-ins/events from SQLite. That's allowed by the brief.

**Done when:** the full flow works across a simulated "day": set `SCHEDULER_TICK_SECONDS=5` and add a `FAKE_NOW` / time-offset env var so you can demo a day in minutes. Build that time hook early; it makes the demo possible.

## Day 2 PM: ship (≈4 h)

1. Seed script `npm run demo:seed` (a few tasks in different states) so reviewers can see behaviour immediately.
2. README: run steps, the implemented-vs-stubbed table, a design note (copy the "core idea", "when it asks" and "recovery" sections from here, tightened to about half a page), tradeoffs (SQLite/long polling/single process, LLM only on mention, Opus at low effort vs. a cheaper model), next week, and how you used AI tools (Claude Code for scaffolding and tests; you made the design calls).
3. Record a 3–5 min walkthrough: create task by chat → check-in DM → reply updates task → digest → undo → escalation after silence (with the time hook).
4. Deploy so they can add it to their group: a small VPS / Railway / Fly.io running `npm start` with a persistent volume for `data/`. Long polling needs no public URL.
5. Final pass: `npm run typecheck && npm test`, fresh clone + run from README instructions, then send the repo + bot username + video to Manoj on Telegram.

## Cut list if you fall behind (in this order)

1. Weekly summary → cut. 2. Proof requests / conflict detection → mention in "next". 3. Passive keyword prefilter → mention-only. 4. Group-mention escalation step → DM nudge + digest only.
**Never cut:** the tested check-in policy, the event log/undo, idempotent digest, README design note.

## What I'd build next (README material)

Per-person learned timing (when do they usually reply?), a weekly retro, GitHub/PR linking as proof of done, task dependencies with critical-path warnings, a webhook + Postgres deployment for multiple instances, and an eval set of real chat messages → expected task changes.

---

## Questions to send Manoj on Telegram (today)

Keep it to one message: short, numbered, each with your default so he only has to answer if he disagrees.

> Hi Manoj, starting the Telegram PM assignment. A few quick checks; I'll go with the default in brackets unless you say otherwise:
> 1. Team size / shape I should design for? [one group = one project, 3–10 people, one lead]
> 2. Who can create and assign tasks: anyone, or only the lead? [anyone; the agent confirms and the lead sees changes in the digest]
> 3. Cadence: is one daily status post plus private check-ins on stale or due tasks the right level, or do you picture a standup-style ask every morning? [event-driven check-ins, not a daily standup ping for everyone]
> 4. Should the bot read all group messages to catch updates passively, or only act when it's mentioned or replied to? [only when mentioned or replied to, plus DMs; it's less creepy and cheaper]
> 5. For the demo: will you add a hosted bot to your own group, or is a recorded walkthrough fine? [I'll host it and also record a video]
