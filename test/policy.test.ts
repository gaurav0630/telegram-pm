// The check-in policy is where "don't be annoying" lives, so it gets the most tests.
import { describe, expect, it } from "vitest";
import type { CheckinItem, CheckinRound } from "../src/domain.js";
import { DEFAULT_POLICY, digestDue, planTick, taskReason, type PolicyInput } from "../src/scheduler/policy.js";
import { GAURAV, CHAT, hoursAfter, iso, LEAD, member, MON_1030, project, RAVI, task } from "./fixtures.js";

function input(overrides: Partial<PolicyInput> = {}): PolicyInput {
  return {
    now: MON_1030,
    project: project(),
    tasks: [],
    members: [member(), member({ user_id: RAVI, username: null, display_name: "Ravi", dm_chat_id: null }), member({ user_id: LEAD, username: "lena", display_name: "Lena" })],
    openRounds: [],
    lastAskedAt: new Map(),
    pingsToday: new Map(),
    ...overrides,
  };
}

function round(overrides: Partial<CheckinRound> = {}, items: Partial<CheckinItem>[] = [{}]): CheckinRound & { items: CheckinItem[] } {
  const r: CheckinRound = {
    id: 1,
    chat_id: CHAT,
    user_id: GAURAV,
    channel: "dm",
    attempt: 1,
    status: "open",
    asked_at: iso(MON_1030, -5),
    first_asked_at: iso(MON_1030, -5),
    closed_at: null,
    sent_chat_id: 5002,
    sent_message_id: 10,
    ...overrides,
  };
  return { ...r, items: items.map((i) => ({ round_id: r.id, task_id: 1, reason: "stale" as const, ...i })) };
}

describe("taskReason: which tasks need an update", () => {
  it("in-progress task with no word for 24h is stale; 23h is not", () => {
    expect(taskReason(task({ last_update_at: iso(MON_1030, -24) }), MON_1030)).toBe("stale");
    expect(taskReason(task({ last_update_at: iso(MON_1030, -23) }), MON_1030)).toBeNull();
  });

  it("todo not started after 48h", () => {
    expect(taskReason(task({ status: "todo", last_update_at: iso(MON_1030, -30) }), MON_1030)).toBeNull();
    expect(taskReason(task({ status: "todo", last_update_at: iso(MON_1030, -49) }), MON_1030)).toBe("not_started");
  });

  it("blocked task gets a follow-up after 24h", () => {
    expect(taskReason(task({ status: "blocked", last_update_at: iso(MON_1030, -25) }), MON_1030)).toBe("blocked_followup");
  });

  it("due within 24h, unless they spoke up in the last 6h", () => {
    expect(taskReason(task({ due_at: iso(MON_1030, 8), last_update_at: iso(MON_1030, -7) }), MON_1030)).toBe("due_soon");
    expect(taskReason(task({ due_at: iso(MON_1030, 8), last_update_at: iso(MON_1030, -2) }), MON_1030)).toBeNull();
  });

  it("overdue wins over everything, until they've said something after the deadline", () => {
    expect(taskReason(task({ status: "blocked", due_at: iso(MON_1030, -1), last_update_at: iso(MON_1030, -30) }), MON_1030)).toBe("overdue");
    expect(taskReason(task({ due_at: iso(MON_1030, -5), last_update_at: iso(MON_1030, -2) }), MON_1030)).toBeNull();
  });

  it("closed tasks never need updates", () => {
    expect(taskReason(task({ status: "done", due_at: iso(MON_1030, -50) }), MON_1030)).toBeNull();
  });
});

describe("planTick: new check-ins", () => {
  const stale = (o = {}) => task({ last_update_at: iso(MON_1030, -30), ...o });

  it("bundles all of a person's tasks into one DM, most urgent first", () => {
    const a = stale();
    const b = stale({ due_at: iso(MON_1030, -2) });
    const c = stale({ status: "blocked" });
    const plan = planTick(input({ tasks: [a, b, c] }));
    expect(plan.newRounds).toEqual([
      {
        userId: GAURAV,
        channel: "dm",
        items: [
          { taskId: b.id, reason: "overdue" },
          { taskId: c.id, reason: "blocked_followup" },
          { taskId: a.id, reason: "stale" },
        ],
      },
    ]);
  });

  it("asks people without a DM link in the group", () => {
    const plan = planTick(input({ tasks: [stale({ assignee_id: RAVI })] }));
    expect(plan.newRounds[0]).toMatchObject({ userId: RAVI, channel: "group" });
  });

  it("never asks about unassigned tasks or tasks of unknown people", () => {
    const plan = planTick(input({ tasks: [stale({ assignee_id: null }), stale({ assignee_id: 999 })] }));
    expect(plan.newRounds).toEqual([]);
    expect(plan.skipped).toEqual([{ userId: 999, why: "not a known member" }]);
  });

  it("stays silent during quiet hours and on weekends", () => {
    const tasks = [stale()];
    expect(planTick(input({ tasks, now: new Date("2026-12-14T15:00:00Z") })).newRounds).toEqual([]); // 20:30 IST
    expect(planTick(input({ tasks, now: new Date("2026-12-14T03:00:00Z") })).newRounds).toEqual([]); // 08:30 IST
    expect(planTick(input({ tasks, now: new Date("2026-12-19T05:00:00Z") })).newRounds).toEqual([]); // Saturday
    expect(planTick(input({ tasks, now: new Date("2026-12-14T03:31:00Z") })).newRounds).toHaveLength(1); // 09:01 IST
  });

  it("respects the per-project quiet hours", () => {
    const plan = planTick(input({ tasks: [stale()], project: project({ quiet_start: 10, quiet_end: 11 }) }));
    expect(plan.newRounds).toEqual([]);
  });

  it("doesn't re-ask about a task within the cooldown", () => {
    const t = stale();
    expect(planTick(input({ tasks: [t], lastAskedAt: new Map([[t.id, iso(MON_1030, -10)]]) })).newRounds).toEqual([]);
    expect(planTick(input({ tasks: [t], lastAskedAt: new Map([[t.id, iso(MON_1030, -21)]]) })).newRounds).toHaveLength(1);
  });

  it("enforces the daily ping budget", () => {
    const plan = planTick(input({ tasks: [stale()], pingsToday: new Map([[GAURAV, DEFAULT_POLICY.maxPingsPerDay]]) }));
    expect(plan.newRounds).toEqual([]);
    expect(plan.skipped[0]?.why).toBe("daily ping budget used");
  });

  it("one open round per person: no new ask while waiting on an answer", () => {
    const plan = planTick(input({ tasks: [stale()], openRounds: [round({ asked_at: iso(MON_1030, -1) })] }));
    expect(plan.newRounds).toEqual([]);
    expect(plan.skipped[0]?.why).toBe("already has an open check-in");
  });

  it("doesn't interrupt someone who's talking in the chat right now", () => {
    const members = [member({ last_seen_at: iso(MON_1030, -0.1) })];
    expect(planTick(input({ tasks: [stale()], members })).newRounds).toEqual([]);
  });

  it("caps the number of tasks in one message", () => {
    const tasks = Array.from({ length: 8 }, () => stale());
    expect(planTick(input({ tasks })).newRounds[0]!.items).toHaveLength(DEFAULT_POLICY.maxTasksPerRound);
  });
});

describe("planTick: escalation ladder", () => {
  it("DM nudge after 4h without reply", () => {
    expect(planTick(input({ openRounds: [round({ asked_at: iso(MON_1030, -3) })] })).escalations).toEqual([]);
    expect(planTick(input({ openRounds: [round({ asked_at: iso(MON_1030, -4) })] })).escalations).toEqual([
      { roundId: 1, userId: GAURAV, action: "nudge_dm" },
    ]);
  });

  it("no nudge if the daily budget is spent", () => {
    const plan = planTick(input({ openRounds: [round()], pingsToday: new Map([[GAURAV, 2]]) }));
    expect(plan.escalations).toEqual([]);
  });

  it("gentle group mention ~a day after the nudge", () => {
    const plan = planTick(input({ openRounds: [round({ attempt: 2, asked_at: iso(MON_1030, -20) })] }));
    expect(plan.escalations).toEqual([{ roundId: 1, userId: GAURAV, action: "group_mention" }]);
  });

  it("the group mention also counts against the daily budget", () => {
    const plan = planTick(input({ openRounds: [round({ attempt: 2, asked_at: iso(MON_1030, -20) })], pingsToday: new Map([[GAURAV, 2]]) }));
    expect(plan.escalations).toEqual([]);
  });

  it("gives up after the group mention goes unanswered (surfaced in the digest)", () => {
    const plan = planTick(input({ openRounds: [round({ attempt: 3, asked_at: iso(MON_1030, -24) })] }));
    expect(plan.escalations).toEqual([{ roundId: 1, userId: GAURAV, action: "expire" }]);
  });

  it("asked in the group already: skip the DM nudge, mention once more later", () => {
    const early = planTick(input({ openRounds: [round({ channel: "group", asked_at: iso(MON_1030, -5) })] }));
    expect(early.escalations).toEqual([]);
    const later = planTick(input({ openRounds: [round({ channel: "group", asked_at: iso(MON_1030, -20) })] }));
    expect(later.escalations).toEqual([{ roundId: 1, userId: GAURAV, action: "group_mention" }]);
  });

  it("the ladder pauses outside working hours", () => {
    const plan = planTick(input({ now: hoursAfter(MON_1030, 11), openRounds: [round({ asked_at: iso(MON_1030, -5) })] }));
    expect(plan.escalations).toEqual([]);
  });
});

describe("digestDue", () => {
  const p = project({ digest_hour: 10 });
  it("posts on workdays at or after the configured hour, once", () => {
    expect(digestDue(MON_1030, p, false)).toBe(true);
    expect(digestDue(MON_1030, p, true)).toBe(false);
    expect(digestDue(new Date("2026-12-14T04:00:00Z"), p, false)).toBe(false); // 09:30
    expect(digestDue(new Date("2026-12-19T05:00:00Z"), p, false)).toBe(false); // Saturday
    expect(digestDue(new Date("2026-12-14T15:00:00Z"), p, false)).toBe(false); // 20:30: too late, skip the day
  });
});
