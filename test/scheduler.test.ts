// End-to-end over the scheduler with a fake Telegram: real DB, real policy, real templates.
import { describe, expect, it } from "vitest";
import { getProject } from "../src/projects.js";
import { gatherDigest, renderDigest } from "../src/scheduler/digest.js";
import { runTick, type SchedulerDeps } from "../src/scheduler/scheduler.js";
import { createTask, updateTask } from "../src/tasks/repo.js";
import { CannotDmError, type Messenger } from "../src/telegram/messenger.js";
import { GAURAV, gaurav, CHAT, hoursAfter, iso, lead, MON_1030, RAVI, setup } from "./fixtures.js";

class FakeTelegram implements Messenger {
  sent: { chatId: number; html: string }[] = [];
  blocked = new Set<number>();
  failGroup = false;
  private id = 100;
  async send(chatId: number, html: string): Promise<number> {
    if (this.blocked.has(chatId)) throw new CannotDmError(chatId);
    if (this.failGroup && chatId === CHAT) throw new Error("network down");
    this.sent.push({ chatId, html });
    return this.id++;
  }
  to(chatId: number) {
    return this.sent.filter((s) => s.chatId === chatId);
  }
}

function deps(db: ReturnType<typeof setup>, tg: FakeTelegram): SchedulerDeps {
  return { db, messenger: tg, tickSeconds: 60 };
}

/** Tasks created 30h before Monday 10:30 and never updated: stale. Digest marked sent so it doesn't interfere. */
function staleWorld() {
  const db = setup();
  const before = iso(MON_1030, -30);
  const a = createTask(db, { chatId: CHAT, title: "Login page", assigneeId: GAURAV, status: "in_progress" }, lead, before);
  const b = createTask(db, { chatId: CHAT, title: "API docs", assigneeId: GAURAV, status: "in_progress" }, lead, before);
  db.prepare("INSERT INTO sent_digests (chat_id, kind, period, sent_at) VALUES (?, 'daily', '2026-12-14', ?)").run(CHAT, before);
  return { db, a, b };
}

describe("scheduler tick", () => {
  it("sends one bundled DM per person, and doesn't repeat on the next tick", async () => {
    const { db, a, b } = staleWorld();
    const tg = new FakeTelegram();
    await runTick(deps(db, tg), MON_1030);
    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0]!.chatId).toBe(5002);
    expect(tg.sent[0]!.html).toContain(`#${a.id}`);
    expect(tg.sent[0]!.html).toContain(`#${b.id}`);

    await runTick(deps(db, tg), hoursAfter(MON_1030, 0.5));
    expect(tg.sent).toHaveLength(1);
  });

  it("an update on every task closes the round; no nudge follows", async () => {
    const { db, a, b } = staleWorld();
    const tg = new FakeTelegram();
    await runTick(deps(db, tg), MON_1030);
    updateTask(db, CHAT, a.id, { status: "done" }, gaurav, iso(MON_1030, 1));
    updateTask(db, CHAT, b.id, { note: "halfway" }, gaurav, iso(MON_1030, 1));
    await runTick(deps(db, tg), hoursAfter(MON_1030, 5));
    expect(tg.sent).toHaveLength(1);
    const r = db.prepare("SELECT status FROM checkin_rounds").get() as { status: string };
    expect(r.status).toBe("answered");
  });

  it("climbs the ladder when ignored: nudge, group mention, then gives up and reports it", async () => {
    const { db } = staleWorld();
    const tg = new FakeTelegram();
    await runTick(deps(db, tg), MON_1030); // Mon 10:30 ask
    await runTick(deps(db, tg), hoursAfter(MON_1030, 4)); // Mon 14:30 nudge
    expect(tg.to(5002)).toHaveLength(2);
    expect(tg.to(5002)[1]!.html).toContain("nudge");
    await runTick(deps(db, tg), hoursAfter(MON_1030, 24)); // Tue 10:30 group mention
    expect(tg.to(CHAT).some((m) => m.html.includes("haven't been able to get an update"))).toBe(true);
    await runTick(deps(db, tg), hoursAfter(MON_1030, 48)); // Wed 10:30 expire
    const r = db.prepare("SELECT status FROM checkin_rounds").get() as { status: string };
    expect(r.status).toBe("expired");
    // Wednesday's digest names the silence.
    const digest = tg.to(CHAT).at(-1)!.html;
    expect(digest).toContain("Waiting on");
    expect(digest).toContain("Gaurav Verma");
  });

  it("falls back to the group when the person blocked the bot, and forgets the DM", async () => {
    const { db } = staleWorld();
    const tg = new FakeTelegram();
    tg.blocked.add(5002);
    await runTick(deps(db, tg), MON_1030);
    expect(tg.to(CHAT)).toHaveLength(1);
    expect(tg.to(CHAT)[0]!.html).toContain("tg://user?id=2");
    const m = db.prepare("SELECT dm_chat_id FROM members WHERE user_id = ?").get(GAURAV) as { dm_chat_id: number | null };
    expect(m.dm_chat_id).toBeNull();
  });

  it("a failed send cancels the round so the next tick can retry", async () => {
    const db = setup();
    createTask(db, { chatId: CHAT, title: "X", assigneeId: RAVI, status: "in_progress" }, lead, iso(MON_1030, -30));
    db.prepare("INSERT INTO sent_digests (chat_id, kind, period, sent_at) VALUES (?, 'daily', '2026-12-14', ?)").run(CHAT, iso(MON_1030, -30));
    const tg = new FakeTelegram();
    tg.failGroup = true;
    await runTick(deps(db, tg), MON_1030);
    expect((db.prepare("SELECT status FROM checkin_rounds").get() as { status: string }).status).toBe("cancelled");
    tg.failGroup = false;
    await runTick(deps(db, tg), hoursAfter(MON_1030, 0.1));
    expect(tg.to(CHAT)).toHaveLength(1);
  });
});

describe("daily digest", () => {
  it("posts exactly once per day, even across repeated ticks (restart-safe)", async () => {
    const db = setup();
    createTask(db, { chatId: CHAT, title: "Login page", assigneeId: GAURAV }, lead, iso(MON_1030, -1));
    const tg = new FakeTelegram();
    for (let i = 0; i < 3; i++) await runTick(deps(db, tg), hoursAfter(MON_1030, i * 0.2));
    expect(tg.to(CHAT).filter((m) => m.html.includes("Status"))).toHaveLength(1);
    await runTick(deps(db, tg), hoursAfter(MON_1030, 24));
    expect(tg.to(CHAT).filter((m) => m.html.includes("Status"))).toHaveLength(2);
  });

  it("retries the digest if posting failed", async () => {
    const db = setup();
    createTask(db, { chatId: CHAT, title: "A" }, lead, iso(MON_1030, -1));
    const tg = new FakeTelegram();
    tg.failGroup = true;
    await runTick(deps(db, tg), MON_1030);
    tg.failGroup = false;
    await runTick(deps(db, tg), hoursAfter(MON_1030, 0.1));
    expect(tg.to(CHAT).filter((m) => m.html.includes("Status"))).toHaveLength(1);
  });

  it("stays quiet for a project with nothing in it", async () => {
    const db = setup();
    const tg = new FakeTelegram();
    await runTick(deps(db, tg), MON_1030);
    expect(tg.sent).toEqual([]);
  });

  it("renders done/overdue/blocked/in-progress and pending owners, escaping HTML", () => {
    const db = setup();
    const p = getProject(db, CHAT)!;
    const d = createTask(db, { chatId: CHAT, title: "Ship <beta>", assigneeId: GAURAV }, lead, iso(MON_1030, -20));
    updateTask(db, CHAT, d.id, { status: "done" }, gaurav, iso(MON_1030, -2));
    createTask(db, { chatId: CHAT, title: "Late one", assigneeId: GAURAV, dueAt: iso(MON_1030, -3) }, lead, iso(MON_1030, -20));
    const b = createTask(db, { chatId: CHAT, title: "Payments", assigneeId: RAVI }, lead, iso(MON_1030, -20));
    updateTask(db, CHAT, b.id, { status: "blocked", blockedReason: "API keys" }, lead, iso(MON_1030, -2));
    createTask(db, { chatId: CHAT, title: "Design", assigneeUsername: "meera", status: "in_progress" }, lead, iso(MON_1030, -2));

    const html = renderDigest(gatherDigest(db, p, MON_1030))!;
    expect(html).toContain("Ship &lt;beta&gt;");
    expect(html).toMatch(/Done[\s\S]*Ship/);
    expect(html).toMatch(/Overdue[\s\S]*Late one/);
    expect(html).toMatch(/Blocked[\s\S]*Payments[\s\S]*API keys/);
    expect(html).toMatch(/In progress[\s\S]*Design — @meera/);
    // Ravi has open work but no DM link: nudge him to link, without a notifying mention.
    expect(html).toContain("Ravi: open a private chat");
    expect(html).not.toContain("tg://user");
  });
});
