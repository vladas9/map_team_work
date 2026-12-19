-- claude-team coordinator schema (SQLite inside the Coordinator Durable Object).
-- Executed on every DO start; every statement must be idempotent.

CREATE TABLE IF NOT EXISTS machines (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL UNIQUE,
  token_hash   TEXT NOT NULL UNIQUE,
  paused       INTEGER NOT NULL DEFAULT 0,
  last_seen    INTEGER NOT NULL DEFAULT 0,
  current_task TEXT,
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS roles (
  role   TEXT PRIMARY KEY,           -- 'lead' | 'worker'
  model  TEXT NOT NULL,
  effort TEXT NOT NULL
);
INSERT OR IGNORE INTO roles (role, model, effort) VALUES ('lead', 'fable', 'medium');
INSERT OR IGNORE INTO roles (role, model, effort) VALUES ('worker', 'opus', 'medium');

CREATE TABLE IF NOT EXISTS overrides (
  scope_type TEXT NOT NULL,          -- 'machine' | 'thread'
  scope_id   TEXT NOT NULL,          -- machine name (or id) | thread id
  model      TEXT NOT NULL,
  effort     TEXT NOT NULL,
  PRIMARY KEY (scope_type, scope_id)
);

CREATE TABLE IF NOT EXISTS lead_lease (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  machine_id TEXT,
  expires_at INTEGER NOT NULL DEFAULT 0,
  epoch      INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO lead_lease (id, machine_id, expires_at, epoch) VALUES (1, NULL, 0, 0);

CREATE TABLE IF NOT EXISTS threads (
  id                   TEXT PRIMARY KEY,
  title                TEXT NOT NULL,
  goal                 TEXT NOT NULL DEFAULT '',
  owner_machine        TEXT,         -- machine name
  pending_owner        TEXT,         -- transfer target, applied when the summary arrives
  session_generation   INTEGER NOT NULL DEFAULT 1,
  rotate_requested     INTEGER NOT NULL DEFAULT 0,
  tasks_since_rotation INTEGER NOT NULL DEFAULT 0,
  summary              TEXT NOT NULL DEFAULT '',
  status               TEXT NOT NULL DEFAULT 'active',
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id           TEXT PRIMARY KEY,
  thread_id    TEXT NOT NULL,
  title        TEXT NOT NULL,
  spec         TEXT NOT NULL DEFAULT '',
  acceptance   TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'pending',
  assignee     TEXT,                 -- machine name
  depends_on   TEXT NOT NULL DEFAULT '[]',
  attempts     INTEGER NOT NULL DEFAULT 0,
  result       TEXT,
  branch       TEXT,
  files        TEXT NOT NULL DEFAULT '[]',
  questions    TEXT NOT NULL DEFAULT '[]',
  review_notes TEXT,
  reported     INTEGER NOT NULL DEFAULT 0,
  claimed_at   INTEGER,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks (status, created_at);
CREATE INDEX IF NOT EXISTS tasks_thread ON tasks (thread_id);

CREATE TABLE IF NOT EXISTS messages (
  id         TEXT PRIMARY KEY,
  to_addr    TEXT NOT NULL,          -- machine name | 'lead' | 'operator'
  from_addr  TEXT NOT NULL,          -- machine name | 'operator' | 'system'
  body       TEXT NOT NULL,
  task_id    TEXT,
  created_at INTEGER NOT NULL,
  read_at    INTEGER
);
CREATE INDEX IF NOT EXISTS messages_to ON messages (to_addr, read_at);
CREATE INDEX IF NOT EXISTS messages_from ON messages (from_addr, created_at);

CREATE TABLE IF NOT EXISTS memory (
  id         TEXT PRIMARY KEY,
  scope      TEXT NOT NULL,          -- 'global' | 'thread' | 'machine'
  scope_id   TEXT NOT NULL DEFAULT '',
  key        TEXT NOT NULL,
  content    TEXT NOT NULL,
  tags       TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (scope, scope_id, key)
);

CREATE TABLE IF NOT EXISTS decisions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  epoch      INTEGER NOT NULL,
  text       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS state (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  plan_md    TEXT NOT NULL DEFAULT '',
  summary_md TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO state (id) VALUES (1);

CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ts      INTEGER NOT NULL,
  actor   TEXT NOT NULL,
  type    TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS events_type ON events (type, actor, ts);
