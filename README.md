# Telegram PM

An agentic project manager that lives in a Telegram group. It turns chat into tasks, asks the right person for an update at the right time (privately, briefly, and not too often), and posts a short status every working morning, so nobody has to ask where things stand.

Telegram is the only interface. There's an operator-only `npm run inspect` for debugging; end users never see it.

## How to run

Requirements: Node.js 22.13+ (uses the built-in `node:sqlite`; no database server).

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy the token. Then `/setprivacy` → your bot → **Disable**, so the bot can notice "#12 done" in the group without being mentioned.
2. `cp .env.example .env` and set `TELEGRAM_BOT_TOKEN`. For the AI model, either Claude (`ant auth login` or set `ANTHROPIC_API_KEY`) or Grok (set `LLM_PROVIDER=grok` and `XAI_API_KEY` from console.x.ai; `GROK_MODEL` picks the model). Without a working key, everything except understanding free text still works: commands, undo, check-ins, escalation and the status post. Optionally put your own Telegram user id in `ADMIN_USER_IDS` to enable the demo time-travel commands.
3. Run it:
   ```bash
   npm install
   npm run llm:ping   # checks the AI model credentials (Claude or Grok)
   npm run dev        # bot (long polling) + scheduler
   ```
4. Add the bot to a group. It becomes the office: it posts a welcome, and whoever added it becomes the **lead**. Each member taps the link in the welcome and presses Start, so the bot can DM them. Telegram doesn't let bots message people first.

Useful while developing:

| Command | What it does |
|---|---|
| `npm test` / `npm run typecheck` | 67 tests (policy, repo, scheduler end-to-end with a fake Telegram, agent loop with a mocked model) |
| `npm run agent:try -- "Gaurav will do login by Fri" "gaurav: login is done"` | Run the agent against an in-memory project, no Telegram. Good for prompt work. |
| `npm run inspect [-- <chatId>]` | Dump projects, tasks, check-in rounds and the event log |
| `npm run demo:seed -- <chatId>` | Fill a real group with tasks in interesting states (stale, overdue, blocked, due soon, unknown owner) |

### A 5-minute demo

1. In the group: `@yourbot Gaurav will build the login page by Friday, high priority`. The bot creates #1, assigns it, and confirms in one line with "Reply undo to revert".
2. `@yourbot actually make it Thursday` → due date changes. `undo` → reverted.
3. `npm run demo:seed -- <chatId>`, then as an admin `/debug_tick`. Each owner gets **one** DM bundling all their tasks that need attention.
4. Reply to the DM in your own words, e.g. `login is done, the other one is still waiting on keys`. Login is high priority, so the bot asks for a link first; send one and it's closed.
5. `/debug_timewarp 4` → an unanswered DM gets a single nudge. `/debug_timewarp 20` → a gentle mention in the group. `/debug_timewarp 24` → it gives up, and the next status post lists who it's waiting on.
6. `/status` at any time; the same report posts automatically at 10:00 local on weekdays.

The bot never pings at night (20:00–09:00) or on weekends, so run the demo on a weekday during the day in the project's timezone, or time-warp into one.

## What's implemented vs. stubbed

**Implemented, end to end**
- Task lifecycle through natural language: create, assign (by name, @username or "me"), set and change deadlines ("Friday", "tomorrow EOD"), priority, progress notes, block with a reason, close, cancel. Commands do the same without the LLM: `/new /done /block /tasks /mine /status /undo /lead /help`.
- Proactive check-ins: a tested policy decides when, who and through which channel, followed by an escalation ladder (DM → DM nudge → group mention → reported in the status post → stop).
- Daily status post: done since last time, overdue, blocked, in progress, to do, who we're waiting on, who hasn't linked DMs. It's idempotent across restarts.
- Recovery: `undo` (works even when the LLM is down), an append-only event log with before/after values, permission rules for closing other people's tasks, a proof request before closing high-priority work, and a fallback to commands when the AI model is unreachable.
- Robustness: duplicate-update protection, Telegram 429 retries (`@grammyjs/auto-retry`), 403 handling (user blocked the bot → forget the DM and use the group), group→supergroup id migration, a shiftable app clock for demos and tests.

**Stubbed or left out on purpose**
- Per-project settings (timezone, digest hour, quiet hours) live in the DB with sensible defaults (`DEFAULT_TIMEZONE`, 10:00 digest, 20:00–09:00 quiet). There are no chat commands to change them yet.
- Weekly summary, recurring tasks, subtasks, dependencies, story points, sprints: not built. A small team's PM needs "who's doing what by when", not a tracker clone.
- Edited and deleted messages are ignored; voice notes and images are not understood.
- A person in several groups who DMs the bot is routed to the project where an answer is pending, otherwise their most recently active one. There's no explicit "which project?" picker.
- The AI model is pluggable: Claude (default) or Grok through xAI's OpenAI-compatible API (`src/agent/grok.ts`), same prompt and tools. The Claude path has had the most prompt tuning.
- The live demo deployment and the video walkthrough are not part of this repo.

## Design note

**The core split: code decides *when* and *who*; the model decides *what* and *what it means*.** The "don't be annoying" behaviour is the part users feel most, and it has to be predictable, so it's a pure function (`src/scheduler/policy.ts`) with tests for every rule. Claude is used where rules break down: reading "almost done, waiting on keys from Ravi" and turning it into `status=blocked, reason=…`, matching it to the right task, and resolving "Friday".

**When to ask.** A task needs an update when it's overdue, due within 24h, in progress with no word for 24h, blocked for 24h, or not started 48h after creation. Anything a person says about a task, anywhere, resets its clock, so the bot never asks for what it already heard.

**Who to ask.** Only the owner, and only about their own tasks. The lead is never pinged about other people's silence; it shows up in the morning status instead, where it's visible without being a call-out.

**How not to be spammy or ignored.** One message per person bundles all their tasks. There's at most one open check-in per person and at most two unsolicited messages per day. Nothing goes out at night or on weekends, nobody is interrupted while they're typing in the chat, and a task isn't asked about twice within 20h. Being ignored has a defined end: DM → one nudge after 4h → one gentle group mention the next day → give up and report it. Escalating to the group is a mild social nudge, not a punishment, and it stops there.

**What the agent knows.** Nothing lives only in model context. Each message rebuilds the context from SQLite: open tasks, members, the speaker's pending check-in, and the last 15 lines of group chat. Restarts, model swaps and failed calls lose nothing. The model never writes to the DB directly; it calls four validated tools, and every change lands in `task_events` with the message that caused it.

**Being wrong, ignored or lied to.**
- *Wrong:* every change is confirmed in one line that states exactly what changed, with `undo` one word away. Undo refuses rather than clobbering when someone else changed the task since. Ambiguous names make the bot ask instead of guessing.
- *Ignored:* the ladder above, then it gives up and makes the silence visible.
- *Lied to:* only the owner or the lead can close a task. When someone says "Gaurav finished it", that's recorded as a note and Gaurav is asked. High-priority work isn't closed on a bare "done"; the bot asks for a link or a sentence of proof. All claims are attributed in the log.

**Where the LLM runs (cost, latency, creepiness).** It runs on mentions, replies to the bot, DMs, and messages that reference a task id (`#12`) or come from someone who was just asked in public. Overheard messages that turn out not to be about tasks get no reply. Everything else is only logged as context. Check-in and status texts are templates, because they need to be short and consistent and a model adds nothing there.

## Key decisions and tradeoffs

| Decision | Why | Tradeoff |
|---|---|---|
| TypeScript, grammY, long polling | Fast to build, good types, no public URL needed | One process; webhooks would scale better |
| SQLite (`node:sqlite`), DB-driven scheduler tick | Zero ops, transactional, restart-safe: state is in rows, not timers | Single writer; Postgres for multi-instance |
| Manual tool loop on the Messages API (no agent framework) | ~100 readable lines, full control, state stays in our DB | We own retries and limits (6 steps per message) |
| Claude Opus 5.5 at `effort: low`, server-side refusal fallback; Grok as a switchable alternative | Strong reading of messy chat; low effort keeps replies at a few seconds; the provider is an env variable, not a rewrite | Pricier per call than a small model; calls are rare by design. Two providers means two wire formats to keep in sync |
| Stateless agent per message | Simple and robust; no hidden conversation state to corrupt | Long multi-turn negotiations rely on the 15-line chat window |
| Templates for proactive messages | Predictable, short, cheap, testable | Less varied wording |
| At-most-once update handling (`processed_updates`) | A redelivered update never double-applies a change | A crash mid-handler drops that one message; the user can resend |
| Permissions and the proof rule in code, not the prompt | Can't be talked around by prompt injection | Slightly more friction for honest users |

## What I'd build next (another week)

1. **Learned timing per person:** when they usually reply, so check-ins land then; also back off for people who always answer quickly.
2. **Settings in chat:** `/settings timezone Europe/Berlin`, digest time, and per-person quiet hours and vacation ("I'm off till Monday" pauses check-ins).
3. **Proof that verifies itself:** link GitHub so "done" with a PR URL checks the PR is merged.
4. **Dependencies and critical path:** "#7 waits on #3" → warn the owner of #3 when #7's deadline is at risk.
5. **An eval set** of real chat messages → expected tool calls, run on each prompt change (`agent:try` is the seed of it).
6. Webhooks, Postgres and a per-chat queue (grammY runner) for multi-instance deployment. A weekly retro post.

## How I used AI tools

I started with my own vision for the product: what the bot should do, who it should ask, and how it should avoid being annoying. I asked Claude to turn that into a detailed plan (`PLAN.md`), then reviewed it and changed it until it matched my vision. Once I was happy with the plan, I used Claude Code to build it, write the tests and debug it. Inside the bot, the AI model reads chat messages. It's built for Claude and can also run on Grok.

## Project layout

```
src/
  index.ts              entry: config, DB, bot, scheduler, shutdown
  clock.ts, time.ts     app clock (shiftable for demos) and timezone math
  domain.ts             row types
  projects.ts           projects and members, name/@username matching
  tasks/repo.ts         task mutations + event log, permissions, undo
  agent/                prompt + context (agent.ts), tools (tools.ts), Claude client (llm.ts), Grok client (grok.ts)
  scheduler/            policy.ts (pure rules), checkins.ts, digest.ts, scheduler.ts (tick)
  telegram/             bot.ts (routing, commands), messenger.ts (outbound)
  messages.ts           everything the bot says on its own
  scripts/              inspect, demo:seed, agent:try, llm:ping
test/                   vitest
```
