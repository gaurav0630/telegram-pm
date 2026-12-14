import { describe, expect, it } from "vitest";
import { openDb, tx } from "../src/db/db.js";

const T = "2026-12-14T05:00:00.000Z";

describe("database", () => {
  it("applies the schema and enforces task status values", () => {
    const db = openDb(":memory:");
    db.prepare("INSERT INTO projects (chat_id, title, timezone, created_at) VALUES (?, ?, ?, ?)").run(-100, "Demo", "Asia/Kolkata", T);
    db.prepare("INSERT INTO tasks (chat_id, title, created_at, updated_at, last_update_at) VALUES (?, ?, ?, ?, ?)").run(-100, "Ship login", T, T, T);
    const row = db.prepare("SELECT status, version FROM tasks").get() as { status: string; version: number };
    expect(row).toEqual({ status: "todo", version: 1 });
    expect(() => db.prepare("UPDATE tasks SET status = 'nonsense'").run()).toThrow();
  });

  it("rolls back a failed transaction", () => {
    const db = openDb(":memory:");
    db.prepare("INSERT INTO projects (chat_id, title, timezone, created_at) VALUES (?, ?, ?, ?)").run(-100, "Demo", "UTC", T);
    expect(() =>
      tx(db, () => {
        db.prepare("INSERT INTO tasks (chat_id, title, created_at, updated_at, last_update_at) VALUES (?, ?, ?, ?, ?)").run(-100, "A", T, T, T);
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(db.prepare("SELECT count(*) AS n FROM tasks").get()).toEqual({ n: 0 });
  });
});
