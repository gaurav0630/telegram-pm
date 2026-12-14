import { describe, expect, it } from "vitest";
import { openDb, tx } from "../src/db/db.js";

describe("database", () => {
  it("applies the schema and enforces task status values", () => {
    const db = openDb(":memory:");
    db.prepare("INSERT INTO projects (chat_id, title, timezone) VALUES (?, ?, ?)").run(-100, "Demo", "Asia/Kolkata");
    db.prepare("INSERT INTO tasks (chat_id, title) VALUES (?, ?)").run(-100, "Ship login");
    const row = db.prepare("SELECT status, version FROM tasks").get() as { status: string; version: number };
    expect(row).toEqual({ status: "todo", version: 1 });
    expect(() => db.prepare("UPDATE tasks SET status = 'nonsense'").run()).toThrow();
  });

  it("rolls back a failed transaction", () => {
    const db = openDb(":memory:");
    db.prepare("INSERT INTO projects (chat_id, title, timezone) VALUES (?, ?, ?)").run(-100, "Demo", "UTC");
    expect(() =>
      tx(db, () => {
        db.prepare("INSERT INTO tasks (chat_id, title) VALUES (?, ?)").run(-100, "A");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(db.prepare("SELECT count(*) AS n FROM tasks").get()).toEqual({ n: 0 });
  });
});
