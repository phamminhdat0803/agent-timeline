-- Agent Timeline — schema v1 (SPEC §3.1).
-- Mọi mốc thời gian lưu dạng ISO-8601 UTC có mili giây, vd 2026-12-11T08:15:30.123Z,
-- để so sánh chuỗi cũng là so sánh thời gian.

CREATE TABLE projects (
  id            INTEGER PRIMARY KEY,
  slug          TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  path          TEXT,
  description   TEXT,
  deadline      TEXT,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','done')),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE sessions (
  id                INTEGER PRIMARY KEY,
  project_id        INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent             TEXT NOT NULL,
  model             TEXT,
  branch            TEXT,
  goal              TEXT,
  summary           TEXT,
  external_id       TEXT,
  started_at        TEXT NOT NULL,
  last_activity_at  TEXT NOT NULL,
  ended_at          TEXT,
  commit_hash       TEXT
);
CREATE INDEX ix_sessions_project ON sessions(project_id, started_at DESC);
CREATE INDEX ix_sessions_open ON sessions(ended_at) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX ux_sessions_ext ON sessions(agent, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE events (
  id          INTEGER PRIMARY KEY,
  session_id  INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  project_id  INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  ts          TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('feature','fix','refactor','test','command','edit','note')),
  title       TEXT NOT NULL,
  detail      TEXT,
  source      TEXT NOT NULL DEFAULT 'mcp' CHECK (source IN ('mcp','hook','manual'))
);
CREATE INDEX ix_events_ts ON events(ts DESC);
CREATE INDEX ix_events_project ON events(project_id, ts DESC);
CREATE INDEX ix_events_session ON events(session_id);

CREATE TABLE event_files (
  id        INTEGER PRIMARY KEY,
  event_id  INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  path      TEXT NOT NULL,
  added     INTEGER NOT NULL DEFAULT 0,
  removed   INTEGER NOT NULL DEFAULT 0,
  diff      TEXT
);
CREATE INDEX ix_files_event ON event_files(event_id);
CREATE INDEX ix_files_path ON event_files(path);

CREATE TABLE milestones (
  id          INTEGER PRIMARY KEY,
  project_id  INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  due_date    TEXT,
  done        INTEGER NOT NULL DEFAULT 0,
  done_at     TEXT,
  sort        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX ix_milestones_project ON milestones(project_id);

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
