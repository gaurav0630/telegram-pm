-- One Telegram group = one project.
CREATE TABLE IF NOT EXISTS projects (
  chat_id      INTEGER PRIMARY KEY,
  title        TEXT NOT NULL,
  timezone     TEXT NOT NULL,
  digest_hour  INTEGER NOT NULL DEFAULT 10,          -- local hour for the daily status post
  active       INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- People the agent knows about, per project. dm_chat_id stays NULL until the
-- user opens a DM with the bot (/start): Telegram bots cannot DM someone first.
CREATE TABLE IF NOT EXISTS members (
  chat_id        INTEGER NOT NULL REFERENCES projects(chat_id),
  user_id        INTEGER NOT NULL,
  username       TEXT,
  display_name   TEXT NOT NULL,
  role           TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('lead', 'member')),
  dm_chat_id     INTEGER,
  quiet_start    INTEGER,                            -- local hour, e.g. 20
  quiet_end      INTEGER,                            -- local hour, e.g. 9
  last_seen_at   TEXT,
  PRIMARY KEY (chat_id, user_id)
);

CREATE TABLE IF NOT EXISTS tasks (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id         INTEGER NOT NULL REFERENCES projects(chat_id),
  title           TEXT NOT NULL,
  description     TEXT,
  assignee_id     INTEGER,
  status          TEXT NOT NULL DEFAULT 'todo'
                  CHECK (status IN ('todo', 'in_progress', 'blocked', 'done', 'cancelled')),
  priority        TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
  due_at          TEXT,                              -- ISO-8601 UTC
  blocked_reason  TEXT,
  created_by      INTEGER,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  last_update_at  TEXT,                              -- last time a human gave a real status update
  version         INTEGER NOT NULL DEFAULT 1         -- optimistic locking
);
CREATE INDEX IF NOT EXISTS tasks_by_chat_status ON tasks (chat_id, status);
CREATE INDEX IF NOT EXISTS tasks_by_assignee ON tasks (assignee_id, status);

-- Append-only history: every change, who made it, and which message caused it.
-- This is what lets the agent explain itself and undo mistakes.
CREATE TABLE IF NOT EXISTS task_events (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id            INTEGER NOT NULL REFERENCES tasks(id),
  actor_id           INTEGER,                        -- NULL = the agent itself
  kind               TEXT NOT NULL,                  -- created | assigned | status | note | due | reopened ...
  payload            TEXT NOT NULL DEFAULT '{}',     -- JSON
  source_chat_id     INTEGER,
  source_message_id  INTEGER,
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS task_events_by_task ON task_events (task_id, created_at);

-- Every time the agent asks someone for an update. Drives the escalation ladder
-- and the per-person ping budget (anti-spam).
CREATE TABLE IF NOT EXISTS checkins (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id      INTEGER NOT NULL,
  task_id      INTEGER REFERENCES tasks(id),
  user_id      INTEGER NOT NULL,
  reason       TEXT NOT NULL,                        -- stale | due_soon | overdue | blocked_followup
  channel      TEXT NOT NULL CHECK (channel IN ('dm', 'group')),
  attempt      INTEGER NOT NULL DEFAULT 1,           -- escalation step
  status       TEXT NOT NULL DEFAULT 'open'
               CHECK (status IN ('open', 'answered', 'expired', 'escalated', 'cancelled')),
  asked_at     TEXT NOT NULL DEFAULT (datetime('now')),
  answered_at  TEXT,
  sent_message_id INTEGER
);
CREATE INDEX IF NOT EXISTS checkins_open ON checkins (status, user_id);

-- Recent conversation, so the agent has context when it is mentioned or replied to.
CREATE TABLE IF NOT EXISTS chat_log (
  chat_id     INTEGER NOT NULL,
  message_id  INTEGER NOT NULL,
  user_id     INTEGER,                               -- NULL = the bot
  text        TEXT NOT NULL,
  reply_to    INTEGER,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (chat_id, message_id)
);

-- Telegram may deliver an update twice (restart, retry). Process each once.
CREATE TABLE IF NOT EXISTS processed_updates (
  update_id    INTEGER PRIMARY KEY,
  processed_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Scheduled posts already sent (daily digest etc.), so a restart never double-posts.
CREATE TABLE IF NOT EXISTS sent_digests (
  chat_id   INTEGER NOT NULL,
  kind      TEXT NOT NULL,                           -- daily | weekly
  period    TEXT NOT NULL,                           -- e.g. 2026-12-12 or 2026-W50
  sent_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (chat_id, kind, period)
);
