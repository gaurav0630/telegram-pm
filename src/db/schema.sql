-- All timestamps are ISO-8601 UTC strings written by the app (src/clock.ts), never
-- SQLite's datetime('now'): the app clock can be shifted for demos and tests.

-- One Telegram group = one project.
CREATE TABLE IF NOT EXISTS projects (
  chat_id       INTEGER PRIMARY KEY,
  title         TEXT NOT NULL,
  timezone      TEXT NOT NULL,
  digest_hour   INTEGER NOT NULL DEFAULT 10,         -- local hour for the daily status post
  quiet_start   INTEGER NOT NULL DEFAULT 20,         -- local hour: no pings from here...
  quiet_end     INTEGER NOT NULL DEFAULT 9,          -- ...until here
  lead_user_id  INTEGER,                             -- whoever added the bot, or /lead
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL
);

-- People the agent knows about, per project. The Bot API cannot list group
-- members, so a person appears here once they speak, join, or /start the bot.
-- dm_chat_id stays NULL until the user opens a DM with the bot: bots cannot DM first.
CREATE TABLE IF NOT EXISTS members (
  chat_id        INTEGER NOT NULL REFERENCES projects(chat_id),
  user_id        INTEGER NOT NULL,
  username       TEXT,                               -- lowercase, without @
  display_name   TEXT NOT NULL,
  dm_chat_id     INTEGER,
  last_seen_at   TEXT,
  PRIMARY KEY (chat_id, user_id)
);
CREATE INDEX IF NOT EXISTS members_by_username ON members (chat_id, username);

CREATE TABLE IF NOT EXISTS tasks (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id            INTEGER NOT NULL REFERENCES projects(chat_id),
  title              TEXT NOT NULL,
  description        TEXT,
  assignee_id        INTEGER,
  assignee_username  TEXT,                           -- set when assigned to an @user we haven't seen yet
  status             TEXT NOT NULL DEFAULT 'todo'
                     CHECK (status IN ('todo', 'in_progress', 'blocked', 'done', 'cancelled')),
  priority           TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
  due_at             TEXT,
  blocked_reason     TEXT,
  created_by         INTEGER,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  last_update_at     TEXT NOT NULL,                  -- last time a human said anything about this task
  version            INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS tasks_by_chat_status ON tasks (chat_id, status);

-- Append-only history: every change, who made it, and which message caused it.
-- payload = {"before": {...}, "after": {...}, "note"?, "evidence"?, "version": n}
CREATE TABLE IF NOT EXISTS task_events (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id            INTEGER NOT NULL REFERENCES tasks(id),
  chat_id            INTEGER NOT NULL,
  actor_id           INTEGER,                        -- NULL = the agent / system
  kind               TEXT NOT NULL CHECK (kind IN ('created', 'updated', 'note', 'undo')),
  payload            TEXT NOT NULL DEFAULT '{}',
  source_chat_id     INTEGER,
  source_message_id  INTEGER,
  undone_at          TEXT,
  created_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS task_events_by_task ON task_events (task_id, id);
CREATE INDEX IF NOT EXISTS task_events_by_actor ON task_events (chat_id, actor_id, id);

-- One check-in round = one message to one person, bundling all their tasks that
-- need an update. It climbs the escalation ladder (attempt 1..3) until answered.
CREATE TABLE IF NOT EXISTS checkin_rounds (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id          INTEGER NOT NULL REFERENCES projects(chat_id),
  user_id          INTEGER NOT NULL,
  channel          TEXT NOT NULL CHECK (channel IN ('dm', 'group')),
  attempt          INTEGER NOT NULL DEFAULT 1,       -- 1 = ask, 2 = DM nudge, 3 = group mention
  status           TEXT NOT NULL DEFAULT 'open'
                   CHECK (status IN ('open', 'answered', 'expired', 'cancelled')),
  asked_at         TEXT NOT NULL,                    -- time of the latest attempt
  first_asked_at   TEXT NOT NULL,
  closed_at        TEXT,
  sent_chat_id     INTEGER,
  sent_message_id  INTEGER
);
CREATE INDEX IF NOT EXISTS rounds_open ON checkin_rounds (chat_id, status, user_id);

CREATE TABLE IF NOT EXISTS checkin_items (
  round_id  INTEGER NOT NULL REFERENCES checkin_rounds(id),
  task_id   INTEGER NOT NULL REFERENCES tasks(id),
  reason    TEXT NOT NULL CHECK (reason IN ('stale', 'not_started', 'due_soon', 'overdue', 'blocked_followup')),
  PRIMARY KEY (round_id, task_id)
);

-- Every unsolicited message the agent sends to a person: the anti-spam budget.
CREATE TABLE IF NOT EXISTS pings (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id   INTEGER NOT NULL,
  user_id   INTEGER NOT NULL,
  kind      TEXT NOT NULL,                           -- ask | nudge | group_mention
  sent_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS pings_by_user ON pings (chat_id, user_id, sent_at);

-- Recent conversation, so the agent has context when it is mentioned or replied to.
CREATE TABLE IF NOT EXISTS chat_log (
  chat_id     INTEGER NOT NULL,
  message_id  INTEGER NOT NULL,
  user_id     INTEGER,                               -- NULL = the bot
  text        TEXT NOT NULL,
  reply_to    INTEGER,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);

-- Telegram may deliver an update twice (restart, retry). Process each once.
CREATE TABLE IF NOT EXISTS processed_updates (
  update_id    INTEGER PRIMARY KEY,
  processed_at TEXT NOT NULL
);

-- Scheduled posts already claimed, so a restart or overlapping tick never double-posts.
CREATE TABLE IF NOT EXISTS sent_digests (
  chat_id   INTEGER NOT NULL,
  kind      TEXT NOT NULL,                           -- daily
  period    TEXT NOT NULL,                           -- local date, e.g. 2026-12-14
  sent_at   TEXT NOT NULL,
  PRIMARY KEY (chat_id, kind, period)
);
